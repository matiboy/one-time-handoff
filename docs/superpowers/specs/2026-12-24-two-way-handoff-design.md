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
