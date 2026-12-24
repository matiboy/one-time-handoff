# Two-way One-time Handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add three modes (`send`, `receive-file`, `send-file`) to the existing receive-only one-time handoff, one mode per transfer, with outbound values end-to-end encrypted to a browser ephemeral key and a lockout that ends the transfer.

**Architecture:** `transfer.mjs` (HTTP handler + crypto) gains a `mode` and generic `items`; `handoff.mjs` (CLI + systemd launcher) parses `MODE` and `Label=path`; `page.html` adapts to the mode injected at GET. No dependencies; Node ≥ 24 built-ins and browser Web Crypto only.

**Tech Stack:** Node.js 24+ (`node:crypto`, `node:http`, `node:test`), vanilla HTML/JS, Web Crypto, cloudflared quick tunnel, systemd-run.

**Spec:** `docs/superpowers/specs/2026-12-24-two-way-handoff-design.md`

## Global Constraints

- Modes, exactly: `receive` (1–5 labels, 4-digit PINs), `send` (1–5 `Label=path`, 6-digit PINs), `receive-file` (exactly 1 label, 4-digit PIN), `send-file` (exactly 1 `Label=path`, 6-digit PIN).
- Secret cap 16384 bytes (`SECRET_MAX`); file cap 1048576 bytes (`FILE_MAX`).
- Five wrong PINs in any mode end the transfer (server and tunnel stop); later requests get 410.
- Outbound PIN is consumed before the response is written; never re-servable.
- Outbound crypto: ECDH P-256 → HKDF-SHA-256 (salt: 32 zero bytes, info: `"one-time-handoff v1"`) → AES-256-GCM, 12-byte IV, tag appended to ciphertext (Web Crypto layout).
- No dependencies, no request-body logging, runtime data outside the repo, received files mode 600 with exclusive writes.
- Run tests with `node --test transfer.test.mjs` from the repo root.

## Review Focus

- A `send` source file written by an editor ends with `\n` → exactly one trailing `\n` is stripped before delivery (Task 4 test `loadSource strips one trailing newline`).
- Correct PIN but malformed public key → 400 and the PIN is NOT consumed (Task 2 test `bad public key does not consume an outbound PIN`).
- Two concurrent unlocks with the same outbound PIN → exactly one gets ciphertext, the other 403 (Task 2 test `concurrent outbound unlocks deliver once`).
- Uploaded file names like `x.TAR.GZ`, `../evil`, `noext`, `a.toolongextension` → saved with `.gz`, no ext, no ext, no ext; never a path component (Task 3 test `uploaded extension is sanitised`).
- Binary (non-UTF-8) file passed to `send` (secret) mode → rejected at `start` (Task 4 test `loadSource rejects non-UTF-8 secrets`).

---

### Task 1: Modes, item rules, PIN lengths and lockout that ends the transfer

**Files:**
- Modify: `transfer.mjs`
- Test: `transfer.test.mjs`

**Interfaces:**
- Produces:
  - `export const MODES = ["receive", "send", "receive-file", "send-file"]`
  - `export const SECRET_MAX = 16384, FILE_MAX = 1048576`
  - `export function destinations(labels: string[]): string[]` — unchanged rules, cap now 1–5.
  - `export function parseItems(mode: string, args: string[]): {label: string, path?: string}[]` — throws on unknown mode; `receive`/`receive-file` args are labels; `send`/`send-file` args are `Label=path` split at the first `=` (path must be non-empty); `*-file` modes require exactly 1 item; runs `destinations` on the labels.
  - `createTransfer({dir, mode, items, expires, recipient, onSave(label, mode), onEnd(reason)})` where `items` is `{label}[]` for inbound modes and `{label, data: Buffer, name: string}[]` for outbound; `reason` ∈ `"done" | "locked" | "error"`.
  - `snapshot()` adds `mode`; slots keep `{label, file?, saved, pin?}` (`file` only for inbound).
  - Returned object adds `wipe(): void` (zeroes all outbound `data` buffers).

- [ ] **Step 1: Update `setup()` in `transfer.test.mjs`** to take `(t, {mode = "receive", items = [{label: "Example token"}], expires})`, pass `onSave: (label, mode) => events.push(label)` and `onEnd: (reason) => events.push(reason)`. Adjust existing tests: `"closed"` becomes `"done"` (full delivery) / `"error"` (overwrite test). Rewrite the lockout part of the "public page withholds labels" test:

```js
for (let i = 0; i < 5; i++)
  assert.equal((await unlock("0000")).status, i === 4 ? 429 : 403);
assert.equal((await unlock(slot.pin)).status, 410);
assert.deepEqual(events, ["locked"]);
assert.equal(snapshot().locked, true);
```

Add:

```js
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
```

and assert `/^\d{4}$/` stays for `receive` (already in the two-PIN test).

- [ ] **Step 2: Run** `node --test transfer.test.mjs` — Expected: FAIL (`parseItems` not exported, 429 vs 410, event names).

- [ ] **Step 3: Implement in `transfer.mjs`.** PINs: `randomInt(1000, 10000)` for inbound, `randomInt(100000, 1000000)` for outbound. On the 5th failure set `closed = true`, reply 429, call `onEnd("locked")`. Full delivery calls `onEnd("done")`; storage failure `onEnd("error")`. `snapshot().locked` stays `failures >= 5`. Do not implement outbound/file behaviour yet beyond accepting the new `items` shape.

- [ ] **Step 4: Run** `node --test transfer.test.mjs` — Expected: all PASS.

- [ ] **Step 5: Commit** `git add transfer.mjs transfer.test.mjs && git commit -m "Add transfer modes, 6-digit outbound PINs and lockout that ends the transfer"`

---

### Task 2: Outbound delivery (`send`, `send-file`) with browser ephemeral key

**Files:**
- Modify: `transfer.mjs`
- Test: `transfer.test.mjs`

**Interfaces:**
- Consumes: Task 1 `createTransfer` outbound `items`.
- Produces: in outbound modes `POST unlock` takes `{pin, pub}` (`pub` = ECDH P-256 public JWK) and on success returns 200 `{label, sender, epk, iv, ct, name}` (`epk` server public JWK; `iv`, `ct` base64; `name` = source base name, present only in `send-file`). `send` route returns 404 in outbound modes. Unlock body limit raised to 1024 bytes in all modes.

- [ ] **Step 1: Write failing tests.** Add a helper `open(res, priv)` that does the browser side with `crypto.subtle`: import `epk` as ECDH P-256, `deriveBits({name:"ECDH", public}, priv, 256)`, import as HKDF, `deriveKey({name:"HKDF", hash:"SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("one-time-handoff v1")}, …, {name:"AES-GCM", length:256})`, decrypt. Tests:

```js
test("outbound secret is delivered once, encrypted, then the PIN closes", async (t) => {
  const data = Buffer.from("dummy-outbound-λ");
  const { slots: [s], unlock2, events, url } = await setup(t, { mode: "send", items: [{ label: "Out", data, name: "out.txt" }] });
  const { pub, priv } = await browserKey();
  const res = await unlock2(s.pin, pub);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.label, "Out");
  assert.equal(body.sender, "Test Recipient");
  assert.equal(body.name, undefined);
  assert(!Buffer.from(body.ct, "base64").includes(Buffer.from("dummy-outbound")));
  assert.equal(await open(body, priv), "dummy-outbound-λ");
  assert.equal((await unlock2(s.pin, pub)).status, 410); // last slot → transfer done
  assert.deepEqual(events, ["Out", "done"]);
  assert(data.every((b) => b === 0)); // wiped after delivery
});

test("bad public key does not consume an outbound PIN", async (t) => { /* unlock2(pin, {kty:"EC"}) → 400; then valid pub → 200; failures not incremented */ });

test("concurrent outbound unlocks deliver once", async (t) => { /* two slots; Promise.all two unlock2 with slot A's pin → statuses sorted [200, 403] */ });

test("send-file returns the base name and decrypts to the exact bytes", async (t) => { /* data = random 300000 bytes, name "users.json" → body.name === "users.json", decrypted bytes deepEqual */ });

test("outbound mode has no upload route", async (t) => { /* post("send", {}) → 404 */ });
```

`unlock2 = (pin, pub) => post("unlock", { pin, pub })`; `browserKey()` = `subtle.generateKey({name:"ECDH", namedCurve:"P-256"}, true, ["deriveBits"])` returning exported public JWK and the private CryptoKey.

- [ ] **Step 2: Run** `node --test transfer.test.mjs` — Expected: new tests FAIL.

- [ ] **Step 3: Implement.** Order inside the handler, with no `await` between the PIN match and marking the slot used: match PIN → `createPublicKey({key: pub, format: "jwk"})` and require `asymmetricKeyDetails.namedCurve === "prime256v1"` (else 400, no consume, no failure increment) → `slot.saved = true` → `generateKeyPairSync("ec", {namedCurve: "prime256v1"})` → `diffieHellman` → `hkdfSync("sha256", shared, Buffer.alloc(32), "one-time-handoff v1", 32)` → AES-256-GCM encrypt, append tag → zero `shared`, the derived key and `slot.data` → reply → `onSave(label, mode)` → if all saved `onEnd("done")`. Implement `wipe()`.

- [ ] **Step 4: Run** `node --test transfer.test.mjs` — Expected: all PASS.

- [ ] **Step 5: Commit** `git commit -am "Deliver outbound secrets and files encrypted to a browser ephemeral key"`

---

### Task 3: Inbound file (`receive-file`)

**Files:**
- Modify: `transfer.mjs`
- Test: `transfer.test.mjs`

**Interfaces:**
- Consumes: existing RSA-OAEP + AES-GCM `send` route.
- Produces: in `receive-file`, `POST send` accepts `{iv, ct, wrap, ext?}`; body limit 1500000; plaintext 1..`FILE_MAX` bytes, any content (no trim check); saved at `slot.file + (ext ? "." + ext : "")` and `slot.file` updated so `snapshot()` shows the real path. `receive` mode keeps the 32768 body / `SECRET_MAX` / non-blank rules.

- [ ] **Step 1: Write failing tests** (reuse `pack`, extended to accept a `Uint8Array`):

```js
test("receive-file saves exact bytes up to 1 MiB with a sanitised extension", async (t) => { /* 1048576 random bytes, ext "JSON" → file = slot.file + ".json", bytes equal, mode 600, events [label, "done"] */ });
test("receive-file rejects empty and oversized files without consuming the PIN", async (t) => { /* 0 bytes → 400, 1048577 bytes → 400 or 413, then valid upload → 201 */ });
test("uploaded extension is sanitised", () => { /* exported sanitiseExt: "JSON"→"json", "gz"→"gz", "../evil"→"", ""→"", "toolongextension"→"" */ });
```

Produces `export function sanitiseExt(ext: unknown): string` — lowercase, must match `/^[a-z0-9]{1,10}$/`, else `""`. The page sends only the text after the last `.` of the file name (`x.TAR.GZ` → `GZ`).

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces; ciphertext length cap becomes `FILE_MAX + 16` in this mode.
- [ ] **Step 4: Run** — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -am "Receive a single file up to 1 MiB"`

---

### Task 4: CLI modes, source loading and notifications

**Files:**
- Modify: `transfer.mjs` (add `loadSource`), `handoff.mjs`
- Test: `transfer.test.mjs`

**Interfaces:**
- Consumes: `parseItems`, `MODES`, `SECRET_MAX`, `FILE_MAX`, `createTransfer` from Tasks 1–3.
- Produces: `export function loadSource(path: string, mode: "send" | "send-file"): {data: Buffer, name: string}` — `lstatSync` must be a regular file (not symlink), `uid === process.getuid()`, size 1..cap (`SECRET_MAX` for `send`, `FILE_MAX` for `send-file`); in `send` mode decode with `new TextDecoder("utf-8", {fatal: true})` (throw on failure), strip exactly one trailing `\n` (and a preceding `\r`), reject if then blank. `name` = `basename(path)`. Errors name the label/path, never content.
- CLI: `./handoff.mjs start [--until TS] MODE ARGS...`; usage string updated. `start` runs `parseItems` and `loadSource` for every path (then discards the data) before launching. `_run` argv becomes `id expires recipient cloud notify mode ...rawArgs`; `serve` re-parses and loads sources, calls `transfer.wipe()` in `finish()`.
- Notifications (`notify-send`, same flags as today), title by mode: `receive` "Secret received", `receive-file` "File received", `send` "Secret collected", `send-file` "File downloaded"; body `"<label> was saved on this computer."` for inbound, `"<label> was collected."` for outbound. `onEnd("locked")` also sends title "Transfer locked", body "Five wrong PINs. The link is now closed."

- [ ] **Step 1: Write failing tests** for `loadSource` in temp dirs: reads file + base name; `loadSource strips one trailing newline` (`"abc\n\n"` → `"abc\n"`, `"abc\r\n"` → `"abc"`); `loadSource rejects non-UTF-8 secrets` (`Buffer.from([0xff, 0xfe])` in `send` throws, same bytes in `send-file` OK); symlink, missing, empty, directory, over-cap (16385 for `send`, 1048577 for `send-file`) all throw.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** `loadSource` and the `handoff.mjs` changes above.
- [ ] **Step 4: Run** `node --test transfer.test.mjs` — PASS. Then `./handoff.mjs start receive-file` with no label, `./handoff.mjs start "Label"` (no mode) and `./handoff.mjs start send "X=/nonexistent"` each exit 1 with a message and do NOT create a `handoff-*` unit (`systemctl --user list-units 'handoff-*'` empty).
- [ ] **Step 5: Commit** `git commit -am "Add mode-aware CLI, source file loading and notifications"`

---

### Task 5: Page for all four modes

**Files:**
- Modify: `page.html`, `transfer.mjs` (GET injects mode)
- Test: `transfer.test.mjs`

**Interfaces:**
- Consumes: unlock/send contracts from Tasks 2–3.
- Produces: `page.html` contains `data-mode="MODEPLACEHOLDER"` on `<main>`; the server replaces it (like `CSPNONCE`) with the mode.

- [ ] **Step 1: Write failing test:** for each mode, GET page → html contains `data-mode="<mode>"`, does not contain `MODEPLACEHOLDER`, label or recipient.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement the page.**
  - PIN field: `maxlength`/`minlength`/`pattern` set from mode (4 inbound, 6 outbound); intro copy says "four-digit" / "six-digit".
  - `receive`: unchanged flow.
  - `receive-file`: `<input type="file">` instead of the text field; reject >1048576 bytes or 0 client-side; send `ext` = text after last `.` of the file name (or omit). Button "Send file once".
  - `send`: unlock posts `{pin, pub}`; decrypt; show heading = label, line "From <sender>. This PIN is now closed — copy it now." Value in a hidden `<textarea readonly>` with "Show" toggle and "Copy" (`navigator.clipboard.writeText`) buttons; "Enter another PIN" button (other slots may remain).
  - `send-file`: same unlock; trigger download via `Blob` + `URL.createObjectURL` + `<a download=name>`; show "Downloaded <name>. This PIN is now closed." plus a "Save again" button reusing the same in-memory Blob (no new request).
  - Wipe decrypted values and revoke object URLs on `pagehide` and on "Enter another PIN".
  - Keep the CSP as is (no inline handlers; nonce on script/style).
- [ ] **Step 4: Run** tests — PASS. Then browser check with dummy data on loopback (a throwaway script in the scratchpad that calls `createTransfer` on 127.0.0.1 for each mode and prints URL + PIN; use the `agent-browser` skill): confirm each mode's screens, the 6-digit field, Show/Copy, download, file upload landing in the temp dir. No real transfer, no tunnel.
- [ ] **Step 5: Commit** `git commit -am "Adapt the page to send, receive-file and send-file modes"`

---

### Task 6: Docs

**Files:**
- Modify: `README.md`, `AGENTS.md`

- [ ] **Step 1:** README: new usage with the four modes and examples from the spec's CLI section; limits (1–5 secrets, 1 file, 16 KiB / 1 MiB, 4 vs 6-digit PINs); lockout ends the transfer; outbound PIN closes on delivery; source files untouched (remove with `shred -u` after); trust section for both directions, including that the hint does not protect against a doctored page.
- [ ] **Step 2:** AGENTS.md: replace "Do not add a download route" with "Downloads exist only in `send`/`send-file`, one per PIN, encrypted to the browser's ephemeral key"; operator steps for outbound (create the source with `nvsecret <path>`, start, `shred -u` after collection); never `cat` source files.
- [ ] **Step 3:** `node --test transfer.test.mjs` — PASS; `git diff --cached --stat` lists only docs.
- [ ] **Step 4: Commit** `git commit -am "Document two-way handoff modes"`
