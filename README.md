# One-time handoff

Receive one or more single-line API secrets on a Linux machine. The sender opens a temporary link, enters a four-digit PIN and sees the recipient and the exact label before pasting anything. Each PIN accepts one value. After a successful save, the sender can enter another PIN if any remain.

## Start a handoff

Run from the checkout as your normal user. The Bee has the required programs. For another host, use Node.js 24 or newer, Git, `which`, a systemd user session, `cloudflared` and `notify-send`. No npm install is needed. A desktop notification daemon is needed for alerts.

```sh
./handoff.mjs start "Example API token" "Example webhook key"
```

The default deadline is 17:00 today in the computer's local timezone. To use another time in the next 24 hours, supply an ISO timestamp with its UTC offset. For example, this starts a six-hour handoff on Linux.

```sh
./handoff.mjs start --until "$(date -d '+6 hours' --iso-8601=seconds)" "Example API token"
```

The recipient defaults to the Git `user.name` from the current checkout. Set `HANDOFF_RECIPIENT` to change the display name. Labels appear in local process arguments, filenames and notifications. Use a short descriptive label, never the secret itself.

The command prints the transfer ID, one private URL and a PIN and file path per label. Allow a minute for DNS. Check the page and the intended label before sharing. Send the complete URL including the trailing slash to the intended sender. Communicate the relevant PIN separately. Anyone with both can submit a value. The page cannot verify sender identity or check whether a key is valid.

## Check progress or cancel

Replace `ID` with the 16-character transfer ID. Treat the output of `show` as private. It includes the link and remaining PINs.

```sh
./handoff.mjs show ID
./handoff.mjs stop ID
```

Five incorrect PIN attempts across the page lock further unlocks. Previously unlocked uploads can still finish. Stop a locked transfer and start a new one for any missing labels. The server and tunnel stop after the last file, cancellation, a storage error or expiry. An unexpected tunnel exit ends the transfer. A new run always gets a new ID, URL, PINs and directory.

## Local files

Each successful write triggers a desktop alert with the label. The transfer data stays outside this checkout under `~/.local/state/one-time-handoff/ID/`. For example, “Example API token” becomes `example-api-token`. Files are plaintext, mode 600, in an owner-only directory. They contain the submitted value without an added newline. Input is limited to a single line up to 16 KiB. Existing files are never replaced. Files persist after shutdown.

Pass the file path to the intended command. Avoid showing its contents in a terminal, chat or logs. After use, remove the file with `shred -u -- "$file"`. Storage snapshots, SSDs and copy-on-write filesystems can retain previous data.

## Trust and testing

The browser uses Web Crypto to encrypt the value with AES-GCM and wraps the key with the server's ephemeral RSA-OAEP public key. The private key stays in the receiving process. The client trusts the page and key delivered over HTTPS through Cloudflare. Cloudflare handles the TLS connection and could see the PIN, label and upload authorization. A compromised page or endpoint could read the input. Use this for short authorized handoffs. There is no HTTP read-back route.

The server binds to loopback. A transient systemd user unit runs the server and a [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/). Neither restarts automatically. A local Unix socket in the user runtime directory supplies status while the server is active. The app does not write invitation files or request logs. Protect the terminal output.

Run `node --test transfer.test.mjs` for loopback-only tests with dummy data. They do not contact Cloudflare or display notifications. See [AGENTS.md](AGENTS.md) for the operator checklist.
