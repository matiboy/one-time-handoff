# Operating one-time handoffs on the Bee

Work from `~/code/one-time-handoff` as the regular user. The user wants short answers. Lead with the live link, PIN, requested label and deadline. Do not send the link to any third party unless explicitly asked.

## Create a fresh page

1. Check `date -Is` and confirm the requested deadline. For end of business on the Bee use 17:00 Asia/Kuala_Lumpur that day. Never silently roll an expired deadline to tomorrow.
2. Use one quoted descriptive label per secret. Choose distinct names that stay distinct when converted to lowercase hyphenated filenames. Use 1–10 labels. These are descriptions visible on the desktop, never actual credentials.
3. Check `git config user.name` or set `HANDOFF_RECIPIENT` to the intended display name. Check desktop availability with `busctl --user call org.freedesktop.Notifications /org/freedesktop/Notifications org.freedesktop.Notifications GetServerInformation`. A headless machine may receive files without displaying alerts.
4. Start one page for the whole batch. The command prints the local ID, URL, PINs, deadline in Unix milliseconds and exact output paths. No root access or separate tunnel command is needed.

```sh
cd ~/code/one-time-handoff
./handoff.mjs start "Example client secret" "Example signing key"
```

To override the deadline, place `--until` and an ISO timestamp with an explicit offset immediately after `start`. For a six-hour run use the following command.

```sh
./handoff.mjs start --until "$(date -d '+6 hours' --iso-8601=seconds)" "Example client secret"
```

5. Check `systemctl --user is-active handoff-ID.service` with the returned ID. Open the full URL and verify that the page shows only a PIN prompt. Allow DNS time to propagate. Enter a correct PIN to check the displayed label and recipient, then close the tab without submitting. Unlocking alone does not consume the PIN. Never submit dummy data to a real transfer.
6. Give the owner the full URL including its trailing slash, the PIN for each label, the deadline with timezone and the local file path. Recommend sharing the PIN through a separate channel. Keep actual credentials out of chat.

## Check or stop a page

- Use `./handoff.mjs show ID` only while active. Its output includes unused PINs. To locate an active ID, run `systemctl --user list-units 'handoff-*.service'`.
- Check receipt with `stat -c '%a %n' -- "$file"` using the exact returned path. Do not print the contents. Each file should have mode 600. A closed service alone does not prove receipt.
- Use `./handoff.mjs stop ID` to cancel. Five incorrect guesses lock new unlocks. If a transfer fails, expires or needs changing, check for prior deliveries before replacing it. Issue a fresh page for outstanding labels only. Keep the saved files until the intended command has consumed them.
- If the user must create a secret file manually, use `nvsecret <path>` in their zsh shell. For an existing file first run `chmod 600 <path>`. After the consuming command has read it, remove it with `shred -u <path>`.

## Maintenance

Run `node --test transfer.test.mjs` before changing the live setup. Use dummy data in a separate, temporary directory for browser testing. Keep PIN-to-file selection on the server. Preserve one successful save per label, exclusive writes, expiry, notifications and automatic shutdown. Do not add a download route or request-body logging.

Runtime files belong outside the repository. The Git ignore file excludes everything except explicitly listed sources and docs. Review new files before adding a narrow exception. Never commit live URLs, PINs, runtime output, screenshots, keys or received files. Check `git diff --cached --stat` and the staged contents before pushing.
