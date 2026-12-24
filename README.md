# One-time handoff

Hand secrets and small files to someone, or receive them, through a temporary link and PIN. Each transfer has one mode and each PIN works once. The sender or recipient opens the link, enters a PIN and sees the label and the other party's name before anything is shared.

| Mode           | Direction | Items                          | PIN      | Cap per item |
|----------------|-----------|--------------------------------|----------|--------------|
| `receive`      | inbound   | 1–5 labels                     | 4 digits | 16 KiB       |
| `send`         | outbound  | 1–5 `Label=path`               | 6 digits | 16 KiB       |
| `receive-file` | inbound   | exactly 1 label                | 4 digits | 1 MiB        |
| `send-file`    | outbound  | exactly 1 `Label=path`         | 6 digits | 1 MiB        |

## Start a handoff

Run from the checkout as your normal user. The Bee has the required programs. For another host, use Node.js 24 or newer, Git, `which`, a systemd user session, `cloudflared` and `notify-send`. No npm install is needed. A desktop notification daemon is needed for alerts.

```sh
./handoff.mjs start receive "Example API token" "Example webhook key"
./handoff.mjs start send "Staging DB password=/path/to/file"
./handoff.mjs start receive-file "Test users fixture"
./handoff.mjs start send-file "Test users fixture=/path/to/users.json"
```

The default deadline is 17:00 today in the computer's local timezone. To use another time in the next 24 hours, put `--until` and an ISO timestamp with its UTC offset straight after `start`. For example, this starts a six-hour handoff on Linux.

```sh
./handoff.mjs start --until "$(date -d '+6 hours' --iso-8601=seconds)" receive "Example API token"
```

The display name defaults to the Git `user.name` from the current checkout. Set `HANDOFF_RECIPIENT` to change it. Labels appear in local process arguments, filenames and notifications. Use a short descriptive label, never the secret itself. Each label needs a distinct lowercase hyphenated filename.

The command prints the transfer ID, one private URL and a PIN per label. Inbound modes also print the file path. `receive-file` adds the sender's file extension when it saves, so check the real name with `ls ~/.local/state/one-time-handoff/ID/` (the "File received" alert also gives the full path). Allow a minute for DNS. In inbound modes you may enter the PIN to check the label, then close the tab. In outbound modes check only that the page shows the 6-digit prompt and never enter the PIN, because a correct PIN delivers the value and burns it. Send the complete URL including the trailing slash. Communicate the relevant PIN separately. Anyone with both can use that PIN once. The page cannot verify identity.

## Outbound sources

For `send` and `send-file`, each `Label=path` names a local file. The checks run at start, so a mistake fails before a link exists. The path must:

- open without following symlinks
- not be a FIFO
- be a regular file you own
- be at least 1 byte and no more than the cap (16 KiB for `send`, 1 MiB for `send-file`)

For `send`, the file must be valid UTF-8 text. One trailing newline (`\n` or `\r\n`) is removed. A blank file is refused. The value never appears in a command line.

`start` checks each source, then the service reads it again at launch and keeps that copy in memory. Leave the file unchanged until the link is live. Source files are left untouched. After the recipient has collected them, remove them with `shred -u -- "$path"`. To create one without leaving copies, use `nvsecret <path>`.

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

## Local files and alerts

Each successful transfer triggers a desktop alert with the label. The titles are "Secret received" (`receive`), "File received" (`receive-file`), "Secret collected" (`send`) and "File downloaded" (`send-file`). Lockout shows "Transfer locked".

Received data stays outside this checkout under `~/.local/state/one-time-handoff/ID/`. A file is named after the label slug. For example, “Example API token” becomes `example-api-token`. In `receive-file` mode the sanitised extension of the uploaded file is appended (1–10 lowercase letters or digits, otherwise none), for example `test-users-fixture.json`. Files are plaintext, mode 600, in an owner-only directory. A secret is saved without an added newline. A `receive` secret must be a single line up to 16 KiB. A `receive-file` upload must not be empty and is limited to 1 MiB. Existing files are never replaced. Files persist after shutdown.

Pass the file path to the intended command. Avoid showing its contents in a terminal, chat or logs. After use, remove the file with `shred -u -- "$file"`. Storage snapshots, SSDs and copy-on-write filesystems can retain previous data.

## Trust and testing

Inbound: the browser encrypts the value with AES-GCM and wraps the key with the server's ephemeral RSA-OAEP public key. The private key stays in the receiving process.

Outbound: the browser makes an ephemeral ECDH P-256 key pair and sends the public key with the PIN. The server derives an AES-256-GCM key with its own ephemeral key (ECDH and HKDF-SHA-256) and returns only ciphertext. The page decrypts it locally.

In both directions Cloudflare terminates TLS and sees only ciphertext for the value. It still sees the PIN, the label and the upload authorization. It also sees the `send-file` filename and the `receive-file` extension in cleartext. The client trusts the page delivered over HTTPS through Cloudflare. A compromised page or endpoint, or an active attacker in Cloudflare, could serve a doctored page that reads the input or the delivered value. The label and name shown on the page do not protect against this. A man in the middle can relay the PIN to the real server and show the real label. They only guard against wrong links and honest mistakes. Use this for short authorized handoffs. There is no HTTP read-back route. Outbound values are delivered once, only to a browser key sent with a correct PIN.

The server binds to loopback. A transient systemd user unit runs the server and a [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/). Neither restarts automatically. A local Unix socket in the user runtime directory supplies status while the server is active. The app does not write invitation files or request logs. Protect the terminal output.

Run `node --test transfer.test.mjs` for loopback-only tests with dummy data. They do not contact Cloudflare or display notifications. See [AGENTS.md](AGENTS.md) for the operator checklist.
