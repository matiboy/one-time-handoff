# One-time handoff

Hand secrets and small files to someone, or receive them, through a temporary link and PIN. Each transfer has one mode and each PIN works once. The sender or recipient opens the link, enters a PIN and sees the label and the other party's name before anything is shared.

| Mode           | Direction | Items                          | PIN      | Cap per item |
|----------------|-----------|--------------------------------|----------|--------------|
| `receive`      | inbound   | 1–5 labels                     | 4 digits | 16 KiB       |
| `send`         | outbound  | 1–5 `Label=filename`           | 6 digits | 16 KiB       |
| `receive-file` | inbound   | exactly 1 label                | 4 digits | 1 MiB        |
| `send-file`    | outbound  | exactly 1 `Label=filename`     | 6 digits | 1 MiB        |

## Start a handoff

Run from the checkout as your normal user. The Bee has the required programs. For another host, use Node.js 24.2 or newer, Git, `which`, a systemd user session, `cloudflared` and `notify-send`. No npm install is needed. A desktop notification daemon is needed for alerts.

```sh
./handoff.mjs start receive "Example API token" "Example webhook key"
./handoff.mjs start send --from staging-db "Staging DB password=password.txt"
./handoff.mjs start receive-file "Test users fixture"
./handoff.mjs start send-file --from fixtures "Test users fixture=users.json"
```

The default deadline is 17:00 today in the computer's local timezone. To use another time in the next 24 hours, put `--until` and an ISO timestamp with its UTC offset straight after `start`. For example, this starts a six-hour handoff on Linux.

```sh
./handoff.mjs start --until "$(date -d '+6 hours' --iso-8601=seconds)" receive "Example API token"
```

The display name defaults to the Git `user.name` from the current checkout. Set `HANDOFF_RECIPIENT` to change it. Labels appear in local process arguments, filenames and notifications. Use a short descriptive label, never the secret itself. Each label needs a distinct lowercase hyphenated filename.

The command prints the transfer ID, one private URL and a PIN per label. Inbound modes also print the file path. `receive-file` adds the sender's file extension when it saves, so check the real name with `ls ~/.local/state/one-time-handoff/ID/` (the "File received" alert also gives the full path). Allow a minute for DNS. In inbound modes you may enter the PIN to check the label, then close the tab. In outbound modes check only that the page shows the 6-digit prompt and never enter the PIN, because a correct PIN delivers the value and burns it. Send the complete URL including the trailing slash. Communicate the relevant PIN separately. Anyone with both can use that PIN once. The page cannot verify identity.

## Outbound sources

For `send` and `send-file`, the files go in one outbox folder per transfer, `~/.local/state/one-time-handoff/outbox/NAME/`. NAME is 1 to 40 characters of `a-z`, `0-9` and `-`, starting with a letter or digit. Create the folder and write each file without leaving copies:

```sh
mkdir -p ~/.local/state/one-time-handoff/outbox/staging-db
nvsecret ~/.local/state/one-time-handoff/outbox/staging-db/password.txt
./handoff.mjs start send --from staging-db "Staging DB password=password.txt"
```

`--from NAME` is required for outbound modes and refused for inbound modes. Each `Label=filename` takes a bare file name inside that folder, matching `[A-Za-z0-9_][A-Za-z0-9._-]{0,99}`: letters, digits, `.`, `_` and `-`, with no spaces and no leading `-` or dot. A slash or `..` is refused. Rename a file such as `Invoice 2026.pdf` to `invoice-2026.pdf` first. The outbox folder and its parent must be real folders you own, not symlinks. The checks run at start, so a mistake fails before a link exists. Each file must:

- open without following symlinks
- not be a FIFO
- be a regular file you own
- be at least 1 byte and no more than the cap (16 KiB for `send`, 1 MiB for `send-file`)

For `send`, the file must be valid UTF-8 text. One trailing newline (`\n` or `\r\n`) is removed. A blank file is refused. The value never appears in a command line.

`start` checks each source, then the service reads it again at launch and keeps that copy in memory. Leave the file unchanged until the link is live.

When a value has been delivered, the service shreds its source file: it overwrites the bytes, flushes them to disk and deletes the file. Undelivered files are kept, so you can start a new transfer from the same folder. When the transfer ends, an empty outbox folder is removed; a folder that still holds files stays. A second transfer cannot use the same outbox folder while the first is live. SSDs and copy-on-write filesystems can still hold earlier copies.

## PINs and lockout

Inbound PINs have 4 digits. Outbound PINs have 6.

An outbound PIN closes as the value is delivered, before the reply is sent. If delivery fails after that, the recipient sees a "PIN closed" message and you must start a new transfer. For `send-file`, the recipient's browser saves the file under its original base name.

Five wrong PINs in any mode end the whole transfer. The server and tunnel stop, a "Transfer locked" alert is shown and `show` reports `locked` only briefly. The service stops within a few seconds, after which `show` says "No active handoff found". Start a new transfer for anything not yet delivered.

## Check progress or cancel

Replace `ID` with the 16-character transfer ID. Treat the output of `show` as private. It includes the mode, the link and remaining PINs.

```sh
./handoff.mjs show ID
./handoff.mjs stop ID
```

The server and tunnel stop after the last item, cancellation, a storage error, lockout or expiry. An unexpected tunnel exit ends the transfer. A new run always gets a new ID, URL, PINs and directory.

## Sandbox

Each transfer runs in its own transient systemd user unit, `handoff-ID.service`, which the operating system confines. **The sandbox hides files, not the network.** Inside it, `$HOME` and `$XDG_RUNTIME_DIR` contain only the bind-mount skeleton: the empty parent folders of the paths listed below. The system folders, including `/etc`, are readable and read-only. The unit can see only these folders of yours:

- its own transfer folder, read-write: `outbox/NAME/` for outbound modes, `ID/` for inbound modes;
- its runtime folder `$XDG_RUNTIME_DIR/handoff/ID/`, read-write, which holds the status socket `status.sock` and the event pipe `events.fifo`;
- read-only: this checkout, the Node.js install folder and the `cloudflared` binary.

Other transfers' folders, `~/.ssh`, the ssh-agent, the keyring and the session D-Bus are not visible. `/tmp` and `/dev` are private, and the unit has its own process namespace (`PrivatePIDs=yes`), so it cannot see or signal other processes. cloudflared runs with `HOME=/tmp`.

The unit shares the host's network. It can connect to every service listening on `127.0.0.1` and to abstract Unix sockets. For example, Caddy's admin API on port 2019 has no authentication and could be told to serve `$HOME`. `IPAddressDeny=` and `RestrictNetworkInterfaces=` have no effect in a user unit, so the sandbox does not limit this.

Desktop alerts need the session D-Bus, so they come from a separate unit, `handoff-ID-notify.service`, which runs outside the sandbox. The sandboxed server writes one short JSON line per event to `events.fifo`. The notifier ignores anything it does not recognise and calls `notify-send` with fixed titles, without a shell. It accepts each of the transfer's labels once, which it gets on its own command line, plus one "Transfer locked" and one "Transfer failed", so a flood of events shows at most the number of items plus two alerts. It runs one `notify-send` at a time. Before it shows a saved path it checks that the file is a regular file you own with a single link. Otherwise it shows "Check received file" without the path. It is bound to the main unit and stops with it. It then removes the runtime folder, the outbox lock and an empty transfer folder (outbox or inbound).

Only one live transfer can use an outbox folder. `start` takes the lock `$XDG_RUNTIME_DIR/handoff/outbox-NAME.lock`, which holds the transfer ID, and refuses while that transfer's unit is running. A lock left by a transfer that is no longer running is replaced.

Whoever fills the folder decides what goes out. The sandbox stops a transfer reaching beyond its own folder, but it cannot judge whether the folder's contents should be sent. Do not share a link whose file names you don't recognise.

The sandbox does not cover the network. A compromised server process (for example through a bug in Node.js or in this code) could talk to any local service, such as an unauthenticated admin API on `127.0.0.1`, and through it reach files the sandbox hides. Keep local services that can read your files behind authentication while a transfer is live.

## Local files and alerts

Each successful transfer triggers a desktop alert with the label. The titles are "Secret received" (`receive`), "File received" (`receive-file`), "Secret collected" (`send`) and "File downloaded" (`send-file`). Lockout shows "Transfer locked" and a storage error shows "Transfer failed".

Received data stays outside this checkout under `~/.local/state/one-time-handoff/ID/`, which `start` creates before the launch. If nothing was received, the empty folder is removed when the transfer ends. A file is named after the label slug. For example, “Example API token” becomes `example-api-token`. In `receive-file` mode the sanitised extension of the uploaded file is appended (1–10 lowercase letters or digits, otherwise none), for example `test-users-fixture.json`. Files are plaintext, mode 600, in an owner-only directory. A secret is saved without an added newline. A `receive` secret must be a single line up to 16 KiB. A `receive-file` upload must not be empty and is limited to 1 MiB. Existing files are never replaced. Files persist after shutdown.

Pass the file path to the intended command. Avoid showing its contents in a terminal, chat or logs. After use, remove the file with `shred -u -- "$file"`. Storage snapshots, SSDs and copy-on-write filesystems can retain previous data.

## Trust and testing

Inbound: the browser encrypts the value with AES-GCM and wraps the key with the server's ephemeral RSA-OAEP public key. The private key stays in the receiving process.

Outbound: the browser makes an ephemeral ECDH P-256 key pair and sends the public key with the PIN. The server derives an AES-256-GCM key with its own ephemeral key (ECDH and HKDF-SHA-256) and returns only ciphertext. The page decrypts it locally.

In both directions Cloudflare terminates TLS and sees only ciphertext for the value. It still sees the PIN, the label and the upload authorization. It also sees the `send-file` filename and the `receive-file` extension in cleartext. The client trusts the page delivered over HTTPS through Cloudflare. A compromised page or endpoint, or an active attacker in Cloudflare, could serve a doctored page that reads the input or the delivered value. The label and name shown on the page do not protect against this. A man in the middle can relay the PIN to the real server and show the real label. They only guard against wrong links and honest mistakes. Use this for short authorized handoffs. There is no HTTP read-back route. Outbound values are delivered once, only to a browser key sent with a correct PIN.

The server binds to loopback. A transient systemd user unit runs the server and a [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/). Neither restarts automatically. A local Unix socket, `$XDG_RUNTIME_DIR/handoff/ID/status.sock`, supplies status while the server is active. The app does not write invitation files or request logs. Protect the terminal output.

Run `node --test transfer.test.mjs` for loopback-only tests with dummy data. They do not contact Cloudflare or display notifications.

`node --test sandbox.test.mjs` checks the sandbox, the event pipe and the notifier. Its systemd checks run only in a systemd user session and are skipped otherwise. The end-to-end check starts a real transfer from a temporary `outbox/test-…/` folder, with a fake `cloudflared` script named in `HANDOFF_CLOUDFLARED`, then stops it and removes the folder. `HANDOFF_CLOUDFLARED` exists for tests only: never set it for a real transfer. See [AGENTS.md](AGENTS.md) for the operator checklist.
