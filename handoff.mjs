#!/usr/bin/env node
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { MODES, createTransfer, loadSource, parseItems, shredFile } from "./transfer.mjs";

process.umask(0o077);
const root = join(homedir(), ".local/state/one-time-handoff");
const runtime = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
const unit = (id) => "handoff-" + id + ".service";
const socket = (id) => join(runtime, "handoff-" + id + ".sock");
const valid = (id) => /^[0-9a-f]{16}$/.test(id);
const now = Date.now();
const usage =
  'Usage: ./handoff.mjs start [--until ISO_TIMESTAMP] receive|receive-file "Label" ["Another label" ...] | start [--until ISO_TIMESTAMP] send|send-file --from NAME "Label=filename" ["Label=filename" ...] | show ID | stop ID';
const titles = {
  receive: "Secret received",
  "receive-file": "File received",
  send: "Secret collected",
  "send-file": "File downloaded",
};
function notifyUser(notify, title, body) {
  execFile(
    notify,
    [
      "--app-name=One-time transfer",
      "--urgency=critical",
      "--expire-time=0",
      title,
      body,
    ],
    { timeout: 3000 },
    () => {},
  );
}
function localStatus(id) {
  return new Promise((resolve, reject) => {
    const c = connect(socket(id));
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => {
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(Error("Bad status"));
      }
    });
    c.on("error", reject);
    c.setTimeout(1500, () => c.destroy(Error("No local response")));
  });
}
function binary(name) {
  return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim();
}
function launch(id, mode, rawArgs, expires) {
  const recipient =
    process.env.HANDOFF_RECIPIENT ||
    execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim();
  if (!recipient) throw Error("Set HANDOFF_RECIPIENT to a display name.");
  const cloud = binary("cloudflared"),
    notify = binary("notify-send");
  const args = [
    "--user",
    "--collect",
    "--quiet",
    "--unit=" + unit(id),
    ...[
      "Restart=no",
      "RuntimeMaxSec=" + (Math.ceil((expires - now) / 1000) + 10),
      "LimitCORE=0",
      "UMask=0077",
      "NoNewPrivileges=yes",
      "KillMode=control-group",
      "TimeoutStopSec=6",
      "StandardOutput=null",
      "StandardError=null",
    ].map((p) => "--property=" + p),
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    "HOME=" + homedir(),
    "XDG_RUNTIME_DIR=" + runtime,
    "DBUS_SESSION_BUS_ADDRESS=unix:path=" + runtime + "/bus",
    process.execPath,
    import.meta.filename,
    "_run",
    id,
    String(expires),
    recipient,
    cloud,
    notify,
    mode,
    ...rawArgs,
  ];
  execFileSync("systemd-run", args);
}
function serve(id, expires, recipient, cloud, notify, mode, rawArgs) {
  if (!valid(id) || !(expires > Date.now()))
    throw Error("Invalid or expired transfer.");
  let from;
  if (rawArgs[0] === "--from") {
    from = rawArgs[1];
    rawArgs = rawArgs.slice(2);
  }
  const items = parseItems(mode, rawArgs, { from, root }).map((i) =>
    i.path ? { label: i.label, ...loadSource(i.path, mode) } : i,
  );
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o077) !== 0
  )
    throw Error("Unsafe storage directory");
  const dir = join(root, id);
  mkdirSync(dir, { mode: 0o700 });
  let tunnel,
    stopping = false;
  const local = createServer((c) => {
    c.on("error", () => {});
    c.end(JSON.stringify(transfer.snapshot()));
  });
  function finish() {
    if (stopping) return;
    stopping = true;
    local.close();
    transfer.wipe();
    if (from)
      try {
        rmdirSync(join(root, "outbox", from));
      } catch (e) {
        if (e.code === "ENOTEMPTY" || e.code === "ENOENT") {
          // Expected: undelivered files remain, or the folder is already gone.
        } else {
          // Unexpected, but shutdown must continue, so ignore it too.
        }
      }
    transfer.server.close();
    transfer.server.closeAllConnections();
    tunnel?.kill("SIGTERM");
    setTimeout(() => process.exit(0), 2400).unref();
  }
  const transfer = createTransfer({
    dir,
    mode,
    items,
    expires,
    recipient,
    onDelivered: (slot) => shredFile(slot.path),
    onSave(label, _mode, file) {
      notifyUser(
        notify,
        titles[mode],
        label +
          (mode.startsWith("send")
            ? " was collected."
            : " was saved to " + file + "."),
      );
    },
    onEnd(reason) {
      if (reason === "locked")
        notifyUser(
          notify,
          "Transfer locked",
          "Five wrong PINs. The link is now closed.",
        );
      if (reason === "error")
        notifyUser(
          notify,
          "Transfer failed",
          "The transfer stopped after an error. Start a new one.",
        );
      setTimeout(finish, 3500);
    },
  });
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  setTimeout(finish, expires - Date.now()).unref();
  local.listen(socket(id));
  transfer.server.listen(0, "127.0.0.1", () => {
    const url = "http://127.0.0.1:" + transfer.server.address().port;
    tunnel = spawn(
      cloud,
      [
        "tunnel",
        "--no-autoupdate",
        "--protocol",
        "http2",
        "--metrics",
        "127.0.0.1:0",
        "--url",
        url,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
      },
    );
    tunnel.on("exit", () => {
      finish();
      process.exit(0);
    });
    let active = false,
      buf = "";
    for (const stream of [tunnel.stdout, tunnel.stderr])
      stream.on("data", (chunk) => {
        if (active) return;
        buf = (buf + chunk.toString()).slice(-6000);
        const match = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/);
        if (match) {
          active = true;
          transfer.activate(match[0]);
        }
      });
  });
}
function stop(id) {
  execFileSync("systemctl", ["--user", "stop", unit(id)]);
}
async function main([action, ...args]) {
  if (action === "_run")
    return serve(
      args[0],
      Number(args[1]),
      args[2],
      args[3],
      args[4],
      args[5],
      args.slice(6),
    );
  if (action === "start") {
    let expires = new Date().setHours(17, 0, 0, 0);
    if (args[0] === "--until") {
      const until = args[1];
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(until))
        throw Error("Use an ISO timestamp with timezone.");
      expires = Date.parse(until);
      args.splice(0, 2);
    }
    if (!(expires > now && expires <= now + 86400000))
      throw Error(
        "Expiry must be in the next 24 hours. Default is 17:00 local time today.",
      );
    const [mode, ...rest] = args;
    if (!MODES.includes(mode)) throw Error(usage);
    let from;
    if (rest[0] === "--from") {
      from = rest[1];
      rest.splice(0, 2);
    }
    const rawArgs = rest;
    const parsed = parseItems(mode, rawArgs, { from, root });
    for (const item of parsed)
      if (item.path) {
        const { data } = loadSource(item.path, mode);
        data.fill(0);
      }
    // Pass the original Label=FILENAME items; serve re-maps them into the outbox.
    const id = randomBytes(8).toString("hex");
    launch(id, mode, from ? ["--from", from, ...rawArgs] : rawArgs, expires);
    console.error("Transfer ID " + id);
    for (let i = 0; i < 90; i++) {
      await wait(500);
      const status = await localStatus(id).catch(() => null);
      if (status?.url) {
        console.log(JSON.stringify({ id, ...status }, null, 2));
        return;
      }
    }
    try {
      stop(id);
    } catch {}
    throw Error("No tunnel URL. Check cloudflared and the user service.");
  }
  if (args.length !== 1 || !valid(args[0])) throw Error(usage);
  const [id] = args;
  if (action === "show") {
    const status = await localStatus(id).catch(() => {
      throw Error("No active handoff found.");
    });
    console.log(JSON.stringify({ id, ...status }, null, 2));
  } else if (action === "stop") stop(id);
  else throw Error(usage);
}
main(process.argv.slice(2)).catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
