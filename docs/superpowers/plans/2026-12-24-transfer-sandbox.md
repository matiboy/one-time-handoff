# Transfer Sandbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restrict each throwaway transfer to one folder: per-transfer outbox folders, an OS sandbox on the systemd unit, notifications moved outside the sandbox, and source files shredded once delivered.

**Architecture:** `transfer.mjs` gets an outbox name check and a `shredFile`. `createTransfer` gets an `onDelivered(slot)` hook. `handoff.mjs` resolves `--from NAME`, creates folders before launching, adds the sandbox properties (exported as `sandboxProperties()` so they can be tested), and starts a companion notifier unit that reads a FIFO.

**Tech Stack:** Node 24 built-ins, systemd user units (`systemd-run --user`), node:test.

**Spec:** `docs/superpowers/specs/2026-12-24-two-way-handoff-design.md`, the "Addendum" section. That section is binding.

## Global Constraints

- Root `~/.local/state/one-time-handoff/` is mode 700. Outbound folder: `outbox/NAME/`, where NAME matches `^[a-z0-9][a-z0-9-]{0,39}$`. Inbound folder: `ID/`. Runtime folder: `$XDG_RUNTIME_DIR/handoff/ID/`, mode 700, holding `status.sock` and `events.fifo`.
- Outbound items are `Label=FILENAME`. FILENAME must match `^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$`: no slash, no leading dot, and not `..`. `--from` is required for `send`/`send-file` and refused for `receive`/`receive-file`.
- Main unit properties, in addition to the existing ones: `ProtectHome=tmpfs`, `ProtectSystem=strict`, `PrivateTmp=yes`, `PrivateDevices=yes`, `BindPaths=` the transfer folder and the runtime folder, and `BindReadOnlyPaths=` the repo dir plus the realpath parent install dirs of node and cloudflared. Use the folder containing `bin/` when the binary sits in a `bin/` folder, otherwise the binary's own folder. The environment no longer carries `DBUS_SESSION_BUS_ADDRESS`. cloudflared gets `HOME=/tmp`.
- The notifier unit `handoff-ID-notify.service` runs unsandboxed with `BindsTo=handoff-ID.service` and `After=handoff-ID.service`. It reads JSON lines, each at most 4096 bytes: `{"event":"saved"|"collected"|"locked"|"error","label"?,"path"?}`. Titles and bodies stay exactly as they are now. Unknown or oversized lines are ignored. `notify-send` is called via execFile, never through a shell.
- Shredding happens on delivery only. Overwrite the file in place with random bytes of the same length, fsync, then unlink. When the transfer ends, remove an empty outbox folder with `rmdir`, never recursively.
- Never run `./handoff.mjs start` with a real cloudflared. Integration checks set `HANDOFF_CLOUDFLARED` to a fake script.

## Review Focus

- `--from ../x`, `--from x/y`, `--from .x`, and an item `Label=../../.ssh/id` or `Label=.env`: all must be refused before anything launches (Task 1 tests).
- If shredding fails after a delivery (for example the file was already removed), the delivered response and the other slots must not be affected. The transfer keeps running and nothing is logged (Task 1 test `shred failure does not break delivery`).
- If the notifier FIFO has no reader, or the reader dies, the main server must never block or crash. Open the FIFO for writing with O_NONBLOCK and drop events on EAGAIN or ENXIO (Task 2 test).
- Two transfers running in parallel must not see each other's folders. This is verified by the sandbox probe test (Task 2).
- A stale `outbox/NAME` that still holds undelivered files after expiry must stay in place (Task 1 test).

---

### Task 1: Outbox folders and shred on delivery (transfer.mjs + CLI parsing)

**Files:** Modify `transfer.mjs`, `handoff.mjs` and `transfer.test.mjs`.

**Interfaces:**
- Produces:
  - `export function outboxName(name: string): string`: returns the name, or throws.
  - `parseItems(mode, args, {from}?)`: for outbound modes, `from` is required. Each item filename is validated, and `path` becomes `join(root, "outbox", from, filename)`, where `root` is passed in via the options object `{from, root}`. For inbound modes, `from` must be undefined.
  - `export function shredFile(path: string): void`: open with `O_WRONLY|O_NOFOLLOW`, fstat, write `randomBytes(size)` in chunks of at most 64 KiB, fsync, close, unlink.
  - `createTransfer` option `onDelivered(slot)`: called for outbound slots after the reply has been written, before `onSave`. Errors from it are swallowed.
  - The CLI is `start [--until TS] MODE [--from NAME] ARGS...`.

- [ ] **Step 1:** Write the failing tests:
  - `outboxName` accepts `fixtures` and `a-1`, and rejects `../x`, `x/y`, `.x`, `` (empty), `A` and a 41-character name.
  - `parseItems` with `from` maps `"Users=users.json"` to `root/outbox/fixtures/users.json`. It rejects `Label=../../.ssh/id`, `Label=.env` and `Label=a/b`. It rejects outbound modes without `from`, and inbound modes with `from`.
  - `shredFile` removes the file, and a symlink makes it throw.
  - An outbound delivery with `onDelivered: (s) => shredFile(s.path)` removes the source, and the second slot's file still exists.
  - `shred failure does not break delivery`: `onDelivered` throws, yet the response is still 200 and the events are unchanged.
  - Undelivered sources still exist after `wipe()` and close.
- [ ] **Step 2:** Run `node --test transfer.test.mjs` and confirm the new tests FAIL.
- [ ] **Step 3:** Implement. Outbound slots keep `path` (the absolute source path) for `onDelivered`. In `handoff.mjs`, parse `--from` after MODE and before the items, then pass `{from, root}` to `parseItems`. In `serve`, wire `onDelivered: (s) => shredFile(s.path)`, and on finish run `rmdir` on the outbox folder (ignoring ENOTEMPTY and ENOENT).
- [ ] **Step 4:** Run `node --test transfer.test.mjs`. All must PASS.
- [ ] **Step 5:** Commit with the message "Confine outbound sources to a named outbox folder and shred them on delivery".

---

### Task 2: OS sandbox, notifier unit and docs

**Files:** Modify `handoff.mjs`, `README.md` and `AGENTS.md`. Create `sandbox.test.mjs`, an opt-in integration test that needs a systemd user session.

**Interfaces:**
- Produces:
  - `export function sandboxProperties({transferDir, runtimeDir, repoDir, nodeDir, cloudDir}): string[]`, which returns `--property=` strings. `handoff.mjs` must not run `main` when it is imported: guard `main` with `import.meta.main`.
  - The runtime folder is `$XDG_RUNTIME_DIR/handoff/ID/`. `localStatus` connects to `status.sock` there.
  - A hidden action `_notify ID NOTIFYBIN` reads `events.fifo` in a loop until EOF, then exits.
  - `HANDOFF_CLOUDFLARED` env var: if set, it is used instead of `which cloudflared`. This is for tests only, and the README says so.
- Events: the server writes `{"event":"saved","label","path"}` for inbound saves, `{"event":"collected","label"}` for outbound saves, `{"event":"locked"}` and `{"event":"error"}`. Writes are non-blocking and dropped on failure.

- [ ] **Step 1:** Write `sandbox.test.mjs`. Skip it unless `systemctl --user is-system-running` exits 0 or reports "degraded".
  - Sandbox probe: create a temp folder with `a/` and `b/`, then run `systemd-run --user --wait --pipe --quiet` with `sandboxProperties({transferDir: a, ...})` plus `/bin/sh -c 'test -e A && test ! -e B && test ! -e "$HOME_REAL/.ssh" && test ! -e "$XDG_RUNTIME_DIR/bus"'`, passing the real paths through env. Expect exit 0.
  - End-to-end with a fake cloudflared: write a scratch script that prints `https://fake-test.trycloudflare.com` to stderr and then sleeps 120. Run `HANDOFF_CLOUDFLARED=<script> ./handoff.mjs start --until <now+2min> send --from <tmpname> "Demo=demo.txt"` against a dummy file in a temporary outbox. Expect:
    - `show ID` prints `mode: "send"`;
    - `systemctl --user is-active handoff-ID.service` and `handoff-ID-notify.service` are both active;
    - after `stop ID`, both are inactive;
    - the dummy source still exists, because it was never delivered.

    Clean up the temporary outbox afterwards.
- [ ] **Step 2:** Run `node --test sandbox.test.mjs` and confirm it FAILS (`sandboxProperties` is not exported).
- [ ] **Step 3:** Implement the properties, folder creation before launch (mode 700), the runtime folder, the FIFO (`mkfifo` via execFile), the notifier unit launch (`systemd-run --user --unit=handoff-ID-notify --property=BindsTo=... --property=After=...`), removal of D-Bus from the main unit's environment, `HOME=/tmp` for cloudflared, and the `import.meta.main` guard. Update README and AGENTS:
  - the `--from` workflow, with an example using `nvsecret ~/.local/state/one-time-handoff/outbox/NAME/FILE`;
  - shred on delivery (undelivered files are kept);
  - what the sandbox can see;
  - the remaining risk paragraph from the spec addendum;
  - remove the old "Source files are left untouched" lines.
- [ ] **Step 4:** Run `node --test transfer.test.mjs sandbox.test.mjs`. All must PASS. Then confirm `systemctl --user list-units 'handoff-*'` is empty.
- [ ] **Step 5:** Add `!/sandbox.test.mjs` to `.gitignore`, then commit with the message "Sandbox each transfer to its own folder and move notifications out of it".
