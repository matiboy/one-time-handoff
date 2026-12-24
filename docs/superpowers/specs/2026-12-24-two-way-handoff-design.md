# Two-way one-time handoff — design

Date: 2026-12-24. Status: awaiting approval.

## Intent

Today the app only receives secrets. We also need to hand secrets and small
files *to* people (e.g. a fixture containing test users' passwords), and to
receive a small file, with the same "temporary link + PIN, one use, then gone"
model. Outbound values are read from a local file by the app so they never
appear in a command line, chat or agent context.

## Goals

- Each transfer has exactly one mode, chosen at start:

  | Mode           | Items                          | PIN      |
  |----------------|--------------------------------|----------|
  | `receive`      | 1–5 labels, one PIN each       | 4 digits |
  | `send`         | 1–5 `Label=path`, one PIN each | 6 digits |
  | `receive-file` | exactly 1 label                | 4 digits |
  | `send-file`    | exactly 1 `Label=path`         | 6 digits |

- Outbound PINs close the moment the value is handed over (true one-time).
  If the recipient's browser fails, we start a new transfer.
- Five wrong PINs, in any mode, end the whole transfer: server and tunnel stop.
- Files are capped at 1 MB. Outbound secrets keep the 16 KiB cap.

## Non-goals

- Mixing modes in one transfer; more than one file per transfer.
- Large files, streaming or resumable transfers.
- Verifying sender/recipient identity.

## Approaches considered (outbound protection)

- **A. Browser ephemeral key, end to end — chosen.** The browser generates an
  ECDH P-256 key pair and sends the public key with the PIN. The server derives
  an AES-256-GCM key (ECDH + HKDF-SHA-256) with its own ephemeral key and
  returns only ciphertext. Cloudflare, which terminates TLS, sees ciphertext,
  matching what inbound uploads already get.
- B. Plain HTTPS after PIN check — rejected: Cloudflare would see plaintext.

Neither defends against an *active* Cloudflare (or anyone controlling the
page) serving a doctored page. The label/recipient hint does not help there:
a man in the middle can relay the PIN to the real server and show the real
hint. The hint only guards against wrong links and honest mistakes. This
stays a documented limit.

## Design

**CLI.** `./handoff.mjs start [--until TS] MODE ARGS...`

```sh
./handoff.mjs start receive "Example API token" "Example webhook key"
./handoff.mjs start send "Staging DB password=/path/to/file"
./handoff.mjs start receive-file "Test users fixture"
./handoff.mjs start send-file "Test users fixture=/path/to/users.json"
```

`=` is already outside the label character set, so `Label=path` splits
unambiguously. `show` and `stop` are unchanged; `show` also prints the mode.

**Outbound sources.** Paths are resolved and checked at `start` (regular file,
owned by the user, not a symlink, non-empty, within the size cap) so mistakes
fail before a link exists. The server process reads them once at launch and
keeps them in memory; buffers are zeroed after delivery or shutdown. The
source files are left untouched; deleting them stays the operator's job.

**Outbound flow.** One request: `POST unlock {pin, pub}`. On a match the
server marks the slot used *before* replying, encrypts, and returns
`{label, sender, epk, iv, ct, filename?}`. The page decrypts locally.
Secrets are shown in a read-only field with Show and Copy buttons; the file
is offered via a Blob download with the original base name. The slot is
closed even if the response never arrives (accepted trade-off).
When every slot is used, the transfer ends as today.

**Inbound file.** Same RSA-OAEP + AES-GCM upload path as secrets, with the
body limit raised only in `receive-file` mode (~1.5 MB for 1 MB of base64
plaintext). No single-line rule; empty files rejected. Saved as the label
slug plus the uploaded file's extension, sanitised to `[a-z0-9]{1,10}`,
with the same exclusive, fsync'd, mode-600 write.

**Page.** One `page.html`; the server injects the mode at GET (like the CSP
nonce) so the PIN field and wording match (4 vs 6 digits, upload vs reveal).

**Lockout.** The 5th wrong PIN returns 429 and triggers `onEnd`, shutting
down server and tunnel, in all modes. `show` reports `locked`.

**Notifications.** "Secret received", "File received", "Secret collected",
"File downloaded", plus "Transfer locked" on lockout.

**Docs.** README and AGENTS.md updated: the no-download rule becomes
"downloads exist only in `send`/`send-file` modes, one per PIN"; trust
section rewritten for both directions.

**Tests.** Extend `transfer.test.mjs` (loopback, dummy data): each mode's
happy path, PIN lengths, one-time close for outbound, lockout stops the
server, size caps, path validation (symlink, missing, too big), ciphertext
only on the wire for outbound.

## Left to the builder

Exact wording of page copy and notifications; internal code structure
(keep the no-dependency, small-file style).

## Addendum (2026-12-24): one folder per transfer, OS sandbox, shred on delivery

**Why.** `send`/`send-file` could serve any file the user owns. An agent that has been tricked while preparing a transfer could hand out `~/.ssh/*` or a `.env` behind a harmless label. Several parallel transfers could also read each other's files. Decided with Mat: keep throwaway servers (one per transfer, dying when done), and confine each one to a single folder that the operating system enforces.

**Transfer folders.** Each transfer works in one folder under `~/.local/state/one-time-handoff/`:
- Outbound: `outbox/NAME/`. The operator creates it and puts the files in it, for example with `nvsecret ~/.local/state/one-time-handoff/outbox/NAME/users.json`. `start send|send-file --from NAME "Label=users.json"` takes bare file names only. A slash, a `..` or a leading dot is refused. NAME must match `^[a-z0-9][a-z0-9-]{0,39}$`. `--from` is required for outbound modes and refused for inbound modes.
- Inbound: `ID/`, as today, but `start` creates it before the launch.

**Sandbox.** The transient unit gets:
- `ProtectHome=tmpfs`, `ProtectSystem=strict`, `PrivateTmp=yes` and `PrivateDevices=yes`.
- `BindPaths` for the transfer folder and for a per-transfer runtime folder `$XDG_RUNTIME_DIR/handoff/ID/`, which holds the status socket.
- `BindReadOnlyPaths` for the repository directory and for the resolved install folders of `node` and `cloudflared`.

Nothing else from `$HOME` or `$XDG_RUNTIME_DIR` is visible. In particular, the session D-Bus, the ssh-agent and the keyring are not. Verified on the Bee on 2026-12-24: a user unit configured this way sees its bound folder, while a sibling folder, `$HOME` and `~/.ssh` do not exist inside it. cloudflared gets `HOME=/tmp`, which is private.

**Notifications.** These move out of the sandbox, because `notify-send` needs the session bus, and the bus would expose the keyring. A companion unit, `handoff-ID-notify.service`, runs without the sandbox and with `BindsTo=` the main unit, so it ends when the main unit ends. It reads one JSON line per event from a FIFO in the runtime folder and calls `notify-send` with fixed titles. Labels and paths are passed as arguments; no shell is involved. Lines that are malformed or oversized are ignored.

**Shred on delivery.** When an outbound value has been delivered, the server shreds its source file: it overwrites the bytes, fsyncs and unlinks. Undelivered sources are kept so that a new transfer can be started. When the transfer ends, an empty `outbox/NAME/` is removed. The docs keep the note that SSDs and copy-on-write filesystems can still hold earlier copies.

**Final review follow-up (2026-12-24).** `PrivatePIDs=yes` is added; verified in a user unit on the Bee (4 PIDs visible). The sandbox hides files, not the network: the unit shares the host network namespace, so `127.0.0.1` services and abstract Unix sockets stay reachable, and `IPAddressDeny=`/`RestrictNetworkInterfaces=` do nothing in user units. A network split is left to Mat. `$HOME` and `$XDG_RUNTIME_DIR` hold only the bind-mount skeleton; `/etc` is readable, read-only. The notifier gets the validated labels on its argv (`_notify ID NOTIFYBIN MODE [--from NAME] LABEL...`), accepts each label once plus one locked and one error event (at most items + 2 notices), runs one `notify-send` at a time, and announces a saved path only for a regular, owned, single-link file. One live transfer per outbox: `start` takes `$XDG_RUNTIME_DIR/handoff/outbox-NAME.lock` with O_EXCL; a lock whose unit is not active is replaced; the notifier removes it. Empty inbound folders are removed on stop and on a failed start.

**Remaining risk, stated in the docs.** Whoever fills the folder decides what goes out. The sandbox stops a transfer reaching beyond its own folder, but it cannot judge whether the folder's contents should be sent. Do not share a link whose file names you don't recognise.
