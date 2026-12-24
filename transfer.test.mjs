import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTransfer, destinations, parseItems } from "./transfer.mjs";

async function setup(
  t,
  { mode = "receive", items = [{ label: "Example token" }], expires = Date.now() + 60000 } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-test-"));
  const events = [];
  const flow = createTransfer({
    dir,
    mode,
    items,
    expires,
    recipient: "Test Recipient",
    onSave: (label, mode) => events.push(label),
    onEnd: (reason) => events.push(reason),
  });
  const { server, snapshot } = flow;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  flow.activate(origin);
  const { url, slots } = snapshot();
  const post = (path, body, extra = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...extra },
      body: JSON.stringify(body),
    });
  const unlock = (pin) => post("unlock", { pin });
  const send = (ticket, body) => post("send", body, { "X-Upload": ticket });
  return { snapshot, url, slots, origin, post, unlock, send, events, dir };
}

// Exercise the browser's Web Crypto primitives against the real HTTP handler.
async function pack(key, text) {
  const encode = (bytes) => Buffer.from(bytes).toString("base64");
  const { subtle } = crypto;
  const pub = await subtle.importKey(
    "jwk",
    key,
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  const aes = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: "AES-GCM", iv },
    aes,
    new TextEncoder().encode(text),
  );
  const wrap = await subtle.encrypt(
    { name: "RSA-OAEP" },
    pub,
    await subtle.exportKey("raw", aes),
  );
  return { iv: encode(iv), ct: encode(ct), wrap: encode(wrap) };
}

test("a label cannot specify a path or collide with another file", () => {
  assert.deepEqual(destinations(["Example Service Key"]), [
    "example-service-key",
  ]);
  for (const invalid of [
    [],
    ["../token"],
    ["a/b"],
    [".env"],
    ["Token", "token!"],
    ["A B", "a-b"],
    [""],
    ["foo\nbar"],
  ]) {
    assert.throws(() => destinations(invalid));
  }
});

test("the public page withholds labels and rejects wrong origins, guesses and unsigned uploads", async (t) => {
  const {
    url,
    origin,
    slots: [slot],
    post,
    unlock,
    send,
    dir,
    events,
    snapshot,
  } = await setup(t);
  assert.equal((await fetch(origin)).status, 404);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("cache-control"), /no-store/);
  assert.match(
    page.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  const html = await page.text();
  assert(!html.includes(slot.label));
  assert(!html.includes("Test Recipient"));
  assert(!html.includes("CSPNONCE"));
  assert.equal(
    (await post("unlock", { pin: slot.pin }, { Origin: "https://example.org" }))
      .status,
    403,
  );
  assert.equal((await send("unknown", {})).status, 403);
  for (let i = 0; i < 5; i++)
    assert.equal((await unlock("0000")).status, i === 4 ? 429 : 403);
  assert.equal((await unlock(slot.pin)).status, 410);
  assert.deepEqual(events, ["locked"]);
  assert.equal(snapshot().locked, true);
  assert.deepEqual(readdirSync(dir), []);
});

test("two PINs route independently, one winner for concurrent submissions, one notification per save", async (t) => {
  const labels = ["First key", "Second key"];
  const {
    slots: [a, b],
    url,
    unlock,
    send,
    events,
    snapshot,
  } = await setup(t, { items: labels.map((label) => ({ label })) });
  assert.match(a.pin, /^\d{4}$/);
  assert.notEqual(a.pin, b.pin);
  const first = await (await unlock(a.pin)).json();
  assert.equal(first.label, labels[0]);
  assert.equal(first.recipient, "Test Recipient");
  assert.equal(first.file, undefined);
  const sample = " demo-λ-123 ";
  const body = await pack(first.key, sample);
  const results = await Promise.all([
    send(first.ticket, { ...body, file: b.file }),
    send(first.ticket, body),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 410]);
  assert.equal((await results.find((r) => r.status === 201).json()).more, true);
  assert.deepEqual(events, [labels[0]]);
  assert.equal(snapshot().slots[0].pin, undefined);
  assert.equal((await unlock(a.pin)).status, 403);
  assert.equal(readFileSync(a.file, "utf8"), sample);
  assert.equal(statSync(a.file).mode & 0o777, 0o600);
  const second = await (await unlock(b.pin)).json();
  assert.equal(second.label, labels[1]);
  assert.notEqual(first.ticket, second.ticket);
  const res = await send(second.ticket, await pack(second.key, "second-dummy"));
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { saved: true, more: false });
  assert.equal(readFileSync(b.file, "utf8"), "second-dummy");
  assert.deepEqual(events, [...labels, "done"]);
  assert.equal((await fetch(url)).status, 410);
});

test("invalid or empty payloads cannot consume a PIN and existing files cannot be overwritten", async (t) => {
  const {
    slots: [slot],
    unlock,
    send,
    dir,
    events,
  } = await setup(t);
  const { key, ticket } = await (await unlock(slot.pin)).json();
  const body = await pack(key, "dummy");
  assert.equal((await send(ticket, { ...body, ct: "bad" })).status, 400);
  assert.equal((await send(ticket, await pack(key, "   "))).status, 400);
  assert.equal(
    (await send(ticket, await pack(key, "a".repeat(16385)))).status,
    400,
  );
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(slot.file, "existing");
  assert.equal((await send(ticket, body)).status, 500);
  assert.equal(readFileSync(slot.file, "utf8"), "existing");
  assert.deepEqual(readdirSync(dir), ["example-token"]);
  assert.deepEqual(events, ["error"]);
});

test("an expired transfer rejects all requests", async (t) => {
  const { url, slots, unlock } = await setup(t, { items: [{ label: "Example" }], expires: Date.now() - 1 });
  assert.equal((await fetch(url)).status, 410);
  assert.equal((await unlock(slots[0].pin)).status, 410);
});

test("parseItems enforces mode shapes", () => {
  assert.deepEqual(parseItems("send", ["A key=/tmp/a"]), [{ label: "A key", path: "/tmp/a" }]);
  assert.deepEqual(parseItems("receive", ["A", "B"]), [{ label: "A" }, { label: "B" }]);
  for (const [m, a] of [
    ["bogus", ["A"]], ["receive", []], ["receive", ["1","2","3","4","5","6"]],
    ["receive-file", ["A", "B"]], ["send-file", ["A=/x", "B=/y"]],
    ["send", ["A"]], ["send", ["A="]], ["send", ["../x=/y"]],
  ]) assert.throws(() => parseItems(m, a));
});

test("PIN length follows direction", async (t) => {
  const { slots } = await setup(t, { mode: "send", items: [{ label: "S", data: Buffer.from("x"), name: "s" }] });
  assert.match(slots[0].pin, /^\d{6}$/);
});
