import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { linkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_MAX, SECRET_MAX, createTransfer, destinations, loadSource, outboxName, parseItems, sanitiseExt, shredFile } from "./transfer.mjs";

async function setup(
  t,
  { mode = "receive", items = [{ label: "Example token" }], expires = Date.now() + 60000, onDelivered } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-test-"));
  const events = [],
    saved = [];
  const flow = createTransfer({
    dir,
    mode,
    items,
    expires,
    recipient: "Test Recipient",
    ...(onDelivered && { onDelivered }),
    onSave: (label, mode, file) => (events.push(label), saved.push(file)),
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
  const unlock2 = (pin, pub) => post("unlock", { pin, pub });
  const send = (ticket, body) => post("send", body, { "X-Upload": ticket });
  return { snapshot, url, slots, origin, post, unlock, unlock2, send, events, saved, dir, flow };
}

// Exercise the browser's Web Crypto primitives against the real HTTP handler.
async function pack(key, text, extra = {}) {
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
    typeof text === "string" ? new TextEncoder().encode(text) : text,
  );
  const wrap = await subtle.encrypt(
    { name: "RSA-OAEP" },
    pub,
    await subtle.exportKey("raw", aes),
  );
  return { iv: encode(iv), ct: encode(ct), wrap: encode(wrap), ...extra };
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
  assert.equal((await unlock(a.pin)).status, 410);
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
    (await send(ticket, await pack(key, "a".repeat(SECRET_MAX + 1)))).status,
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

test("a retried spent PIN gets 410 {used} and never locks the transfer", async (t) => {
  const { slots: [a], unlock2, events } = await setup(t, { mode: "send", items: [
    { label: "A", data: Buffer.from("aa"), name: "a" }, { label: "B", data: Buffer.from("bb"), name: "b" }] });
  const { pub } = await browserKey();
  assert.equal((await unlock2(a.pin, pub)).status, 200);
  for (let i = 0; i < 6; i++) {
    const r = await unlock2(a.pin, pub);
    assert.equal(r.status, 410);
    assert.deepEqual(await r.json(), { used: true });
  }
  assert.deepEqual(events, ["A"]);
  assert.equal((await unlock2("000000", pub)).status, 403);
});

const R = "/r";
test("parseItems enforces mode shapes", () => {
  assert.deepEqual(parseItems("send", ["A key=a"], { from: "box", root: R }), [{ label: "A key", path: "/r/outbox/box/a" }]);
  assert.deepEqual(parseItems("receive", ["A", "B"]), [{ label: "A" }, { label: "B" }]);
  for (const [m, a, o] of [
    ["bogus", ["A"]], ["receive", []], ["receive", ["1","2","3","4","5","6"]],
    ["receive-file", ["A", "B"]], ["send-file", ["A=x", "B=y"], { from: "b", root: R }],
    ["send", ["A"], { from: "b", root: R }], ["send", ["A="], { from: "b", root: R }],
    ["send", ["../x=y"], { from: "b", root: R }],
  ]) assert.throws(() => parseItems(m, a, o));
});

test("outboxName accepts safe names only", () => {
  assert.equal(outboxName("fixtures"), "fixtures");
  assert.equal(outboxName("a-1"), "a-1");
  for (const bad of ["../x", "x/y", ".x", "", "A", "a".repeat(41), undefined])
    assert.throws(() => outboxName(bad));
});

test("parseItems maps items into the outbox and refuses escapes", () => {
  const o = { from: "fixtures", root: "/home/u/state" };
  assert.deepEqual(parseItems("send", ["Users=users.json"], o), [
    { label: "Users", path: "/home/u/state/outbox/fixtures/users.json" },
  ]);
  for (const bad of ["Label=../../.ssh/id", "Label=.env", "Label=a/b"])
    assert.throws(() => parseItems("send", [bad], o), bad);
  assert.throws(() => parseItems("send", ["A=x"], { root: "/r" }));
  assert.throws(() => parseItems("send-file", ["A=x"]));
  assert.throws(() => parseItems("receive", ["A"], { from: "x", root: "/r" }));
  assert.throws(() => parseItems("receive-file", ["A"], { from: "x", root: "/r" }));
});

test("outbox filenames are a strict whitelist", () => {
  const o = { from: "box", root: "/r" };
  for (const bad of ["..", "...", "-x", "a b", "a".repeat(101)])
    assert.throws(() => parseItems("send", ["L=" + bad], o), bad);
  for (const good of ["users.json", "a_b-1.txt", "a".repeat(100)])
    assert.equal(parseItems("send", ["L=" + good], o)[0].path, "/r/outbox/box/" + good);
});

test("two items cannot share a file", () => {
  assert.throws(() => parseItems("send", ["A=x.txt", "B=x.txt"], { from: "box", root: "/r" }));
});

test("shredFile refuses a hard-linked source and leaves it intact", (t) => {
  const p = tmpFile(t, "keepme");
  const l = p + ".hard";
  linkSync(p, l);
  assert.throws(() => shredFile(p), /hard-linked/);
  assert.equal(readFileSync(p, "utf8"), "keepme");
  assert.equal(readFileSync(l, "utf8"), "keepme");
});

test("shredFile removes the file and refuses a symlink", (t) => {
  const p = tmpFile(t, "topsecret");
  shredFile(p);
  assert.throws(() => statSync(p), { code: "ENOENT" });
  const target = tmpFile(t, "keep");
  const link = target + ".lnk";
  symlinkSync(target, link);
  assert.throws(() => shredFile(link));
  assert.equal(readFileSync(target, "utf8"), "keep");
});

test("delivery shreds the source and leaves the other one", async (t) => {
  const a = tmpFile(t, "aa", "a.txt"), b = tmpFile(t, "bb", "b.txt");
  const items = [a, b].map((p, i) => ({ label: "L" + i, path: p, data: Buffer.from("x"), name: "n" }));
  const { slots, unlock2, events } = await setup(t, { mode: "send", items, onDelivered: (s) => shredFile(s.path) });
  const { pub } = await browserKey();
  assert.equal((await unlock2(slots[0].pin, pub)).status, 200);
  assert.throws(() => statSync(a), { code: "ENOENT" });
  assert.equal(readFileSync(b, "utf8"), "bb");
  assert.deepEqual(events, ["L0"]);
});

test("shred failure does not break delivery", async (t) => {
  const items = [{ label: "L", path: "/nonexistent", data: Buffer.from("x"), name: "n" }];
  const { slots, unlock2, events } = await setup(t, { mode: "send", items, onDelivered: () => { throw Error("boom"); } });
  const { pub } = await browserKey();
  assert.equal((await unlock2(slots[0].pin, pub)).status, 200);
  assert.deepEqual(events, ["L", "done"]);
});

test("undelivered sources survive wipe and close", async (t) => {
  const a = tmpFile(t, "aa", "a.txt");
  const items = [{ label: "L", path: a, data: Buffer.from("x"), name: "n" }];
  const { flow } = await setup(t, { mode: "send", items, onDelivered: (s) => shredFile(s.path) });
  flow.wipe();
  flow.server.close();
  assert.equal(readFileSync(a, "utf8"), "aa");
});

test("PIN length follows direction", async (t) => {
  const { slots } = await setup(t, { mode: "send", items: [{ label: "S", data: Buffer.from("x"), name: "s" }] });
  assert.match(slots[0].pin, /^\d{6}$/);
});

async function browserKey() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return { pub: await crypto.subtle.exportKey("jwk", publicKey), priv: privateKey };
}

async function openBytes(res, priv) {
  const { subtle } = crypto;
  const epk = await subtle.importKey("jwk", res.epk, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await subtle.deriveBits({ name: "ECDH", public: epk }, priv, 256);
  const hk = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const aes = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("one-time-handoff v1") },
    hk, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const iv = Buffer.from(res.iv, "base64");
  return Buffer.from(await subtle.decrypt({ name: "AES-GCM", iv }, aes, Buffer.from(res.ct, "base64")));
}
const open = async (res, priv) => (await openBytes(res, priv)).toString("utf8");

test("outbound secret is delivered once, encrypted, then the PIN closes", async (t) => {
  const data = Buffer.from("dummy-outbound-λ");
  const { slots: [s], unlock2, events } = await setup(t, { mode: "send", items: [{ label: "Out", data, name: "out.txt" }] });
  const { pub, priv } = await browserKey();
  const res = await unlock2(s.pin, pub);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.label, "Out");
  assert.equal(body.sender, "Test Recipient");
  assert.equal(body.name, undefined);
  assert(!Buffer.from(body.ct, "base64").includes(Buffer.from("dummy-outbound")));
  assert.equal(await open(body, priv), "dummy-outbound-λ");
  assert.equal((await unlock2(s.pin, pub)).status, 410);
  assert.deepEqual(events, ["Out", "done"]);
  assert(data.every((b) => b === 0));
});

test("bad public key does not consume an outbound PIN or count as a failure", async (t) => {
  const { slots: [s], unlock2, snapshot } = await setup(t, { mode: "send", items: [{ label: "Out", data: Buffer.from("x"), name: "o" }] });
  for (let i = 0; i < 6; i++) assert.equal((await unlock2(s.pin, { kty: "EC" })).status, 400);
  assert.equal((await unlock2(s.pin, undefined)).status, 400);
  assert.equal(snapshot().locked, false);
  const { pub } = await browserKey();
  assert.equal((await unlock2(s.pin, pub)).status, 200);
});

test("a public key on the wrong curve is rejected", async (t) => {
  const { slots: [s], unlock2 } = await setup(t, { mode: "send", items: [{ label: "Out", data: Buffer.from("x"), name: "o" }] });
  const { publicKey } = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-384" }, true, ["deriveBits"]);
  assert.equal((await unlock2(s.pin, await crypto.subtle.exportKey("jwk", publicKey))).status, 400);
});

test("wrong outbound PINs count toward the lockout", async (t) => {
  const { slots: [s], unlock2, events } = await setup(t, { mode: "send", items: [{ label: "Out", data: Buffer.from("x"), name: "o" }] });
  const { pub } = await browserKey();
  for (let i = 0; i < 5; i++) assert.equal((await unlock2("000000", pub)).status, i === 4 ? 429 : 403);
  assert.equal((await unlock2(s.pin, pub)).status, 410);
  assert.deepEqual(events, ["locked"]);
});

test("concurrent outbound unlocks deliver once", async (t) => {
  const { slots: [a], unlock2, events } = await setup(t, { mode: "send", items: [
    { label: "A", data: Buffer.from("aa"), name: "a" }, { label: "B", data: Buffer.from("bb"), name: "b" }] });
  const { pub } = await browserKey();
  const rs = await Promise.all([unlock2(a.pin, pub), unlock2(a.pin, pub)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 410]);
  assert.deepEqual(events, ["A"]);
});

test("send-file returns the base name and decrypts to the exact bytes", async (t) => {
  const data = randomBytes(300000);
  const copy = Buffer.from(data);
  const { slots: [s], unlock2 } = await setup(t, { mode: "send-file", items: [{ label: "File", data, name: "users.json" }] });
  const { pub, priv } = await browserKey();
  const body = await (await unlock2(s.pin, pub)).json();
  assert.equal(body.name, "users.json");
  assert.deepEqual(await openBytes(body, priv), copy);
});

test("outbound mode has no upload route", async (t) => {
  const { post } = await setup(t, { mode: "send", items: [{ label: "Out", data: Buffer.from("x"), name: "o" }] });
  assert.equal((await post("send", {})).status, 404);
});

test("snapshot reports mode and wipe zeroes outbound buffers", async (t) => {
  const data = Buffer.from("secret");
  const { snapshot, flow } = await setup(t, { mode: "send", items: [{ label: "Out", data, name: "o" }] });
  assert.equal(snapshot().mode, "send");
  flow.wipe();
  assert(data.every((b) => b === 0));
});

test("receive-file saves exact bytes up to 1 MiB with a sanitised extension", async (t) => {
  const { slots: [slot], unlock, send, events, snapshot } = await setup(t, { mode: "receive-file" });
  const { key, ticket, label } = await (await unlock(slot.pin)).json();
  const bytes = randomBytes(FILE_MAX);
  const res = await send(ticket, await pack(key, bytes, { ext: "JSON" }));
  assert.equal(res.status, 201);
  const file = slot.file + ".json";
  assert.ok(readFileSync(file).equals(bytes));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(snapshot().slots[0].file, file);
  assert.deepEqual(events, [label, "done"]);
});

test("onSave receives the final path including the extension", async (t) => {
  const { slots: [slot], unlock, send, saved } = await setup(t, { mode: "receive-file" });
  const { key, ticket } = await (await unlock(slot.pin)).json();
  await send(ticket, await pack(key, Uint8Array.of(1, 2), { ext: "pdf" }));
  assert.deepEqual(saved, [slot.file + ".pdf"]);
});

test("receive-file ignores an invalid extension and accepts non-text bytes", async (t) => {
  const { slots: [slot], unlock, send } = await setup(t, { mode: "receive-file" });
  const { key, ticket } = await (await unlock(slot.pin)).json();
  const bytes = Uint8Array.of(0, 255, 10, 32, 32);
  assert.equal((await send(ticket, await pack(key, bytes, { ext: "../evil" }))).status, 201);
  assert.ok(readFileSync(slot.file).equals(bytes));
});

test("receive-file rejects empty and oversized files without consuming the PIN", async (t) => {
  const { slots: [slot], unlock, send, events } = await setup(t, { mode: "receive-file" });
  const { key, ticket } = await (await unlock(slot.pin)).json();
  assert.equal((await send(ticket, await pack(key, new Uint8Array(0)))).status, 400);
  assert.ok([400, 413].includes((await send(ticket, await pack(key, randomBytes(FILE_MAX + 1)))).status));
  assert.deepEqual(events, []);
  assert.equal((await send(ticket, await pack(key, randomBytes(10)))).status, 201);
});

test("uploaded extension is sanitised", () => {
  assert.equal(sanitiseExt("JSON"), "json");
  assert.equal(sanitiseExt("gz"), "gz");
  assert.equal(sanitiseExt("../evil"), "");
  assert.equal(sanitiseExt(""), "");
  assert.equal(sanitiseExt("toolongextension"), "");
  assert.equal(sanitiseExt(5), "");
});

test("outbound failure after the PIN is claimed replies 500 and ends the transfer", async (t) => {
  // No data buffer makes the cipher throw, with no patching of Node internals.
  const { slots: [slot], unlock2, events } = await setup(t, { mode: "send", items: [{ label: "Broken" }] });
  const { publicKey } = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = await crypto.subtle.exportKey("jwk", publicKey);
  assert.equal((await unlock2(slot.pin, pub)).status, 500);
  assert.deepEqual(events, ["error"]);
});

function tmpFile(t, bytes, name = "src.txt") {
  const d = mkdtempSync(join(tmpdir(), "handoff-src-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const p = join(d, name);
  if (bytes) writeFileSync(p, bytes);
  return p;
}

test("loadSource reads file and base name", (t) => {
  const p = tmpFile(t, "hello", "tok.txt");
  const r = loadSource(p, "send");
  assert.equal(r.data.toString(), "hello");
  assert.equal(r.name, "tok.txt");
});

test("loadSource strips one trailing newline", (t) => {
  assert.equal(loadSource(tmpFile(t, "abc\n\n"), "send").data.toString(), "abc\n");
  assert.equal(loadSource(tmpFile(t, "abc\r\n"), "send").data.toString(), "abc");
  assert.equal(loadSource(tmpFile(t, "abc\n\n"), "send-file").data.toString(), "abc\n\n");
});

test("loadSource rejects non-UTF-8 secrets", (t) => {
  const p = tmpFile(t, Buffer.from([0xff, 0xfe]));
  assert.throws(() => loadSource(p, "send"));
  assert.equal(loadSource(p, "send-file").data.length, 2);
});

test("loadSource rejects blank, symlink, missing, empty, directory and oversize", (t) => {
  assert.throws(() => loadSource(tmpFile(t, "\n"), "send"));
  const p = tmpFile(t, "x");
  const link = p + ".lnk";
  symlinkSync(p, link);
  assert.throws(() => loadSource(link, "send"));
  assert.throws(() => loadSource(p + ".missing", "send"));
  const e = tmpFile(t, "");
  writeFileSync(e, "");
  assert.throws(() => loadSource(e, "send-file"));
  const d = mkdtempSync(join(tmpdir(), "handoff-dir-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  assert.throws(() => loadSource(d, "send"));
  assert.throws(() => loadSource(tmpFile(t, Buffer.alloc(SECRET_MAX + 1, 97)), "send"));
  assert.equal(loadSource(tmpFile(t, Buffer.alloc(SECRET_MAX, 97)), "send").data.length, SECRET_MAX);
  assert.throws(() => loadSource(tmpFile(t, Buffer.alloc(FILE_MAX + 1, 97)), "send-file"));
});

test("loadSource rejects a FIFO without blocking", (t) => {
  const d = mkdtempSync(join(tmpdir(), "handoff-fifo-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const p = join(d, "pipe");
  execFileSync("mkfifo", [p]);
  assert.throws(() => loadSource(p, "send"), /Not a regular file/);
});

test("the page carries the mode and nothing else about the transfer", async (t) => {
  for (const mode of ["receive", "send", "receive-file", "send-file"]) {
    const dir = mkdtempSync(join(tmpdir(), "handoff-src-"));
    const src = join(dir, "Secret Label.txt");
    writeFileSync(src, "hello");
    const items = mode.startsWith("send")
      ? [{ label: "Secret Label", ...loadSource(src, mode) }]
      : [{ label: "Secret Label" }];
    const { url } = await setup(t, { mode, items });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const html = await (await fetch(url)).text();
    assert(html.includes('data-mode="' + mode + '"'), mode);
    assert(!html.includes("MODEPLACEHOLDER"), mode);
    assert(!html.includes("Secret Label"), mode);
    assert(!html.includes("Test Recipient"), mode);
  }
});
