# Operating one-time handoffs on the Bee

Work from `~/code/one-time-handoff` as the regular user. The user wants short answers. Lead with the live link, PIN, requested label and deadline. Do not send the link to any third party unless explicitly asked.

## Create a fresh page

1. Check `date -Is` and confirm the requested deadline. For end of business on the Bee use 17:00 Asia/Kuala_Lumpur that day. Never silently roll an expired deadline to tomorrow.
2. Pick the mode: `receive` (1–5 labels, 4-digit PINs), `receive-file` (1 label), `send` (1–5 `Label=path`, 6-digit PINs) or `send-file` (1 `Label=path`). Use one quoted descriptive label per item. Choose distinct names that stay distinct when converted to lowercase hyphenated filenames. These are descriptions visible on the desktop, never actual credentials. Caps: 16 KiB per secret, 1 MiB per file.
3. Check `git config user.name` or set `HANDOFF_RECIPIENT` to the intended display name. Check desktop availability with `busctl --user call org.freedesktop.Notifications /org/freedesktop/Notifications org.freedesktop.Notifications GetServerInformation`. A headless machine may receive files without displaying alerts.
4. Start one page for the whole batch. The command prints the local ID, mode, URL, PINs and deadline in Unix milliseconds, plus exact output paths for inbound modes. `receive-file` appends the sender's extension when it saves, so the printed path has no extension. Find the real file with `ls ~/.local/state/one-time-handoff/ID/`; the "File received" alert gives the full path. No root access or separate tunnel command is needed.

```sh
cd ~/code/one-time-handoff
./handoff.mjs start receive "Example client secret" "Example signing key"
./handoff.mjs start send "Example staging password=/path/to/source"
```

To override the deadline, place `--until` and an ISO timestamp with an explicit offset immediately after `start`. For a six-hour run use the following command.

```sh
./handoff.mjs start --until "$(date -d '+6 hours' --iso-8601=seconds)" receive "Example client secret"
```

5. Check `systemctl --user is-active handoff-ID.service` with the returned ID. Open the full URL and verify that the page shows only a PIN prompt. Allow DNS time to propagate. In inbound modes, enter a correct PIN to check the displayed label and recipient, then close the tab without submitting. Unlocking alone does not consume an inbound PIN. Never submit dummy data to a real transfer. In `send` and `send-file`, check only that the page shows the 6-digit PIN prompt. **Never enter a real outbound PIN: a correct PIN delivers the value and burns the PIN.**
6. Give the owner the full URL including its trailing slash, the PIN for each label, the deadline with timezone and, for inbound modes, the local file path. Recommend sharing the PIN through a separate channel. Keep actual credentials out of chat.

## Outbound sources (`send`, `send-file`)

- The user creates each source with `nvsecret <path>` in their zsh shell. Never write a secret into a source file yourself and never `cat` or print a source file. The value must not enter chat, logs or your context.
- `start` refuses a symlink, FIFO, non-regular or foreign-owned file, a file under 1 byte or over the cap, and (for `send`) invalid UTF-8. One trailing newline (`\n` or `\r\n`) is stripped.
- Each outbound PIN closes the moment it is used. If the recipient reports a "PIN closed" message with no value, start a new transfer.
- Source files are never touched by the app. After the recipient has collected the value (check the "Secret collected" or "File downloaded" alert or `show`), remove each source with `shred -u <path>`.

## Check or stop a page

- Use `./handoff.mjs show ID` only while active. Its output includes unused PINs. To locate an active ID, run `systemctl --user list-units 'handoff-*.service'`.
- For inbound modes, check receipt with `stat -c '%a %n' -- "$file"` using the exact returned path. Do not print the contents. Each file should have mode 600. A closed service alone does not prove receipt.
- Use `./handoff.mjs stop ID` to cancel. Five incorrect guesses in any mode end the transfer and show a "Transfer locked" alert. If a transfer fails, expires or needs changing, check for prior deliveries before replacing it. Issue a fresh page for outstanding labels only. Keep received files until the intended command has consumed them. Never `cat` a received file. Remove it with `shred -u <path>` afterwards.
- If the user must create a secret file manually, use `nvsecret <path>` in their zsh shell. For an existing file first run `chmod 600 <path>`. After the consuming command has read it, remove it with `shred -u <path>`.

## Maintenance

Run `node --test transfer.test.mjs` before changing the live setup. Use dummy data in a separate, temporary directory for browser testing. Keep PIN-to-file selection on the server. Preserve one successful save per label, exclusive writes, expiry, notifications and automatic shutdown. Downloads exist only in `send`/`send-file`, one per PIN, encrypted to the browser's ephemeral key. Do not add any other download route or request-body logging.

Runtime files belong outside the repository. The Git ignore file excludes everything except explicitly listed sources and docs. Review new files before adding a narrow exception. Never commit live URLs, PINs, runtime output, screenshots, keys or received files. Check `git diff --cached --stat` and the staged contents before pushing.
