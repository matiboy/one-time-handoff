# Operating one-time handoffs on the Bee

Work from `~/code/one-time-handoff` as the regular user. The user wants short answers. Lead with the live link, PIN, requested label and deadline. Do not send the link to any third party unless explicitly asked.

## Create a fresh page

1. Check `date -Is` and confirm the requested deadline. For end of business on the Bee use 17:00 Asia/Kuala_Lumpur that day. Never silently roll an expired deadline to tomorrow.
2. Pick the mode: `receive` (1–5 labels, 4-digit PINs), `receive-file` (1 label), `send` (1–5 `Label=filename` with `--from NAME`, 6-digit PINs) or `send-file` (1 `Label=filename` with `--from NAME`). Use one quoted descriptive label per item. Choose distinct names that stay distinct when converted to lowercase hyphenated filenames. These are descriptions visible on the desktop, never actual credentials. Caps: 16 KiB per secret, 1 MiB per file.
3. Check `git config user.name` or set `HANDOFF_RECIPIENT` to the intended display name. Check desktop availability with `busctl --user call org.freedesktop.Notifications /org/freedesktop/Notifications org.freedesktop.Notifications GetServerInformation`. A headless machine may receive files without displaying alerts.
4. Start one page for the whole batch. The command prints the local ID, mode, URL, PINs and deadline in Unix milliseconds, plus exact output paths for inbound modes. `receive-file` appends the sender's extension when it saves, so the printed path has no extension. Find the real file with `ls ~/.local/state/one-time-handoff/ID/`; the "File received" alert gives the full path. No root access or separate tunnel command is needed.

```sh
cd ~/code/one-time-handoff
./handoff.mjs start receive "Example client secret" "Example signing key"
./handoff.mjs start send --from example-staging "Example staging password=password.txt"
```

To override the deadline, place `--until` and an ISO timestamp with an explicit offset immediately after `start`. For a six-hour run use the following command.

```sh
./handoff.mjs start --until "$(date -d '+6 hours' --iso-8601=seconds)" receive "Example client secret"
```

5. Check `systemctl --user is-active handoff-ID.service handoff-ID-notify.service` with the returned ID. Both should be active; the second one shows the desktop alerts. Open the full URL and verify that the page shows only a PIN prompt. Allow DNS time to propagate. In inbound modes, enter a correct PIN to check the displayed label and recipient, then close the tab without submitting. Unlocking alone does not consume an inbound PIN. Never submit dummy data to a real transfer. In `send` and `send-file`, check only that the page shows the 6-digit PIN prompt. **Never enter a real outbound PIN: a correct PIN delivers the value and burns the PIN.**
6. Give the owner the full URL including its trailing slash, the PIN for each label, the deadline with timezone and, for inbound modes, the local file path. Recommend sharing the PIN through a separate channel. Keep actual credentials out of chat.

## Outbound sources (`send`, `send-file`)

- Sources live in one outbox folder per transfer. Pick a NAME (1 to 40 characters of `a-z`, `0-9` and `-`) and have the user run `mkdir -p ~/.local/state/one-time-handoff/outbox/NAME` and then `nvsecret ~/.local/state/one-time-handoff/outbox/NAME/FILE` in their zsh shell for each file. Start with `--from NAME "Label=FILE"`: bare file names only, no slash, `..` or leading dot. Never write a secret into a source file yourself and never `cat` or print a source file. The value must not enter chat, logs or your context.
- Whoever fills the folder decides what goes out. The sandbox stops a transfer reaching beyond its own folder, but it cannot judge whether the folder's contents should be sent. Do not share a link whose file names you don't recognise.
- `start` refuses a symlink, FIFO, non-regular or foreign-owned file, a file under 1 byte or over the cap, and (for `send`) invalid UTF-8. One trailing newline (`\n` or `\r\n`) is stripped.
- Each outbound PIN closes the moment it is used. If the recipient reports a "PIN closed" message with no value, start a new transfer.
- The service shreds each source file as soon as its value is delivered. Undelivered files are kept, so a new transfer can reuse the folder. When the transfer ends, an empty outbox folder is removed. After a transfer that ends with files still in the folder, either start a new one or remove them with `shred -u <path>`.

## Check or stop a page

- Use `./handoff.mjs show ID` only while active. Its output includes unused PINs. To locate an active ID, run `systemctl --user list-units 'handoff-*.service'`.
- For inbound modes, check receipt with `stat -c '%a %n' -- "$file"` using the exact returned path. Do not print the contents. Each file should have mode 600. A closed service alone does not prove receipt.
- Use `./handoff.mjs stop ID` to cancel. Five incorrect guesses in any mode end the transfer and show a "Transfer locked" alert. If a transfer fails, expires or needs changing, check for prior deliveries before replacing it. Issue a fresh page for outstanding labels only. Keep received files until the intended command has consumed them. Never `cat` a received file. Remove it with `shred -u <path>` afterwards.
- If the user must create a secret file manually, use `nvsecret <path>` in their zsh shell. For an existing file first run `chmod 600 <path>`. After the consuming command has read it, remove it with `shred -u <path>`.

## Sandbox

Each transfer's unit sees only its own transfer folder (`outbox/NAME/` or `ID/`), its runtime folder `$XDG_RUNTIME_DIR/handoff/ID/` (status socket and event pipe), and read-only copies of this checkout, the Node.js install folder and the `cloudflared` binary. `$HOME`, other transfers, `~/.ssh`, the ssh-agent, the keyring and the session D-Bus are hidden. Alerts come from the unsandboxed companion unit `handoff-ID-notify.service`, which reads fixed-format events from the pipe and stops with the main unit. `stop` stops both. Do not loosen the sandbox properties to fix a problem; report it instead.

## Maintenance

Run `node --test transfer.test.mjs sandbox.test.mjs` before changing the live setup. The sandbox test needs the systemd user session and uses a fake `cloudflared` through `HANDOFF_CLOUDFLARED`, which is for tests only. Never run `start` against the real cloudflared as a test. Afterwards `systemctl --user list-units 'handoff-*'` should list nothing. Use dummy data in a separate, temporary directory for browser testing. Keep PIN-to-file selection on the server. Preserve one successful save per label, exclusive writes, expiry, notifications and automatic shutdown. Downloads exist only in `send`/`send-file`, one per PIN, encrypted to the browser's ephemeral key. Do not add any other download route or request-body logging.

Runtime files belong outside the repository. The Git ignore file excludes everything except explicitly listed sources and docs. Review new files before adding a narrow exception. Never commit live URLs, PINs, runtime output, screenshots, keys or received files. Check `git diff --cached --stat` and the staged contents before pushing.
