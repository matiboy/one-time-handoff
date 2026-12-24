#!/usr/bin/env node
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { createTransfer, destinations } from "./transfer.mjs";

process.umask(0o077);
const root = join(homedir(), ".local/state/one-time-handoff");
const runtime = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
const unit = (id) => "handoff-" + id + ".service";
const socket = (id) => join(runtime, "handoff-" + id + ".sock");
const valid = (id) => /^[0-9a-f]{16}$/.test(id);
const now = Date.now();
const usage =
  'Usage: ./handoff.mjs start [--until ISO_TIMESTAMP] "Label" ["Another label" ...] | show ID | stop ID';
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
function launch(id, labels, expires) {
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
    ...labels,
  ];
  execFileSync("systemd-run", args);
}
function serve(id, expires, recipient, cloud, notify, labels) {
  if (!valid(id) || !(expires > Date.now()))
    throw Error("Invalid or expired transfer.");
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
    transfer.server.close();
    transfer.server.closeAllConnections();
    tunnel?.kill("SIGTERM");
    setTimeout(() => process.exit(0), 2400).unref();
  }
  const transfer = createTransfer({
    dir,
    mode: "receive",
    items: labels.map((label) => ({ label })),
    expires,
    recipient,
    onSave(label, mode) {
      execFile(
        notify,
        [
          "--app-name=One-time transfer",
          "--urgency=critical",
          "--expire-time=0",
          "Secret received",
          label + " was saved on this computer.",
        ],
        { timeout: 3000 },
        () => {},
      );
    },
    onEnd(reason) {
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
      args.slice(5),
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
    destinations(args);
    const id = randomBytes(8).toString("hex");
    launch(id, args, expires);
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
