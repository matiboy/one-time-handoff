#!/usr/bin/env node
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer, connect, Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { MODES, createTransfer, loadSource, outboxName, parseItems, shredFile } from "./transfer.mjs";

process.umask(0o077);
const root = join(homedir(), ".local/state/one-time-handoff");
const runtime = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
const unit = (id) => "handoff-" + id + ".service";
const notifyUnit = (id) => "handoff-" + id + "-notify.service";
const runDir = (id) => join(runtime, "handoff", id);
const socket = (id) => join(runDir(id), "status.sock");
const fifo = (id) => join(runDir(id), "events.fifo");
const LINE_MAX = 4096;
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
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,79}$/;
const SAVED_NAME = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9]{1,10})?$/;
// Paths are passed to systemd as unit properties: keep them free of separators and specifiers.
const SAFE_PATH = /^\/[A-Za-z0-9._\/+@-]+$/;

// Map one event line from the sandboxed server to a fixed notification, or null to ignore it.
export function eventNotice(line, { mode, dir }) {
  if (Buffer.byteLength(line) > LINE_MAX) return null;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || typeof e !== "object") return null;
  const label = typeof e.label === "string" && LABEL.test(e.label) ? e.label : null;
  const out = mode.startsWith("send");
  if (e.event === "saved" && !out && label && typeof e.path === "string") {
    if (!e.path.startsWith(dir + "/") || !SAVED_NAME.test(e.path.slice(dir.length + 1)))
      return null;
    return [titles[mode], label + " was saved to " + e.path + "."];
  }
  if (e.event === "collected" && out && label)
    return [titles[mode], label + " was collected."];
  if (e.event === "locked")
    return ["Transfer locked", "Five wrong PINs. The link is now closed."];
  if (e.event === "error")
    return ["Transfer failed", "The transfer stopped after an error. Start a new one."];
  return null;
}

// Hand one event to the notifier. Never blocks: with no reader or a full pipe it is dropped.
export function emitEvent(path, event) {
  const line = Buffer.from(JSON.stringify(event) + "\n");
  if (line.length > LINE_MAX) return false;
  let fd;
  try {
    fd = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW,
    );
    if (!fstatSync(fd).isFIFO()) return false;
    // At most PIPE_BUF bytes, so the write is atomic: all of it or EAGAIN.
    return writeSync(fd, line) === line.length;
  } catch {
    return false; // ENOENT, ENXIO (no reader), EAGAIN (pipe full), EPIPE
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The read-only install folder for a binary: the folder holding bin/, else its own folder.
export function installDir(bin) {
  const dir = dirname(realpathSync(bin));
  return basename(dir) === "bin" ? dirname(dir) : dir;
}

export function sandboxProperties({ transferDir, runtimeDir, repoDir, nodeDir, cloudDir }) {
  const home = homedir();
  for (const p of [transferDir, runtimeDir, repoDir, nodeDir, cloudDir])
    if (typeof p !== "string" || !SAFE_PATH.test(p) || p.split("/").includes(".."))
      throw Error("Unsupported path for the sandbox: " + p);
  for (const p of [repoDir, nodeDir, cloudDir])
    if (p === home || root === p || root.startsWith(p + "/") || p.startsWith(root + "/"))
      throw Error("Refusing to expose the state folder or home to the sandbox: " + p);
  return [
    "ProtectHome=tmpfs",
    "ProtectSystem=strict",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "BindPaths=" + transferDir,
    "BindPaths=" + runtimeDir,
    "BindReadOnlyPaths=" + repoDir,
    "BindReadOnlyPaths=" + nodeDir,
    "BindReadOnlyPaths=" + cloudDir,
  ].map((p) => "--property=" + p);
}

function notifyUser(notify, title, body, done = () => {}) {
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
    () => done(),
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
  if (name === "cloudflared" && process.env.HANDOFF_CLOUDFLARED)
    return process.env.HANDOFF_CLOUDFLARED; // For tests only.
  return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim();
}
// A real folder (not a symlink) owned by this user; optionally owner-only.
function ownedDir(path, priv) {
  const st = lstatSync(path);
  if (
    !st.isDirectory() ||
    st.uid !== process.getuid() ||
    (priv && (st.mode & 0o077) !== 0)
  )
    throw Error("Unsafe folder: " + path);
}
const unitProps = [
  "Restart=no",
  "LimitCORE=0",
  "UMask=0077",
  "NoNewPrivileges=yes",
  "KillMode=control-group",
  "TimeoutStopSec=6",
  "StandardOutput=null",
  "StandardError=null",
];
// Fixed names only. The runtime folder is tmpfs, so anything left behind is harmless.
function removeRuntime(id) {
  for (const f of [fifo(id), socket(id)])
    try {
      unlinkSync(f);
    } catch {}
  try {
    rmdirSync(runDir(id));
  } catch {}
}
function launch(id, mode, rawArgs, expires, from) {
  const recipient =
    process.env.HANDOFF_RECIPIENT ||
    execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim();
  if (!recipient) throw Error("Set HANDOFF_RECIPIENT to a display name.");
  const cloud = realpathSync(binary("cloudflared")),
    notify = binary("notify-send");
  const self = realpathSync(import.meta.filename);
  mkdirSync(join(runtime, "handoff"), { mode: 0o700, recursive: true });
  ownedDir(join(runtime, "handoff"), true);
  mkdirSync(runDir(id), { mode: 0o700 });
  execFileSync("mkfifo", ["-m", "600", "--", fifo(id)]);
  const sandbox = sandboxProperties({
    transferDir: from ? join(root, "outbox", from) : join(root, id),
    runtimeDir: runDir(id),
    repoDir: dirname(self),
    nodeDir: installDir(process.execPath),
    cloudDir: cloud, // A static binary: bind only the file.
  });
  const env = [
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    "HOME=" + homedir(),
    "XDG_RUNTIME_DIR=" + runtime,
  ];
  execFileSync("systemd-run", [
    "--user",
    "--collect",
    "--quiet",
    "--unit=" + unit(id),
    ...[
      ...unitProps,
      "RuntimeMaxSec=" + (Math.ceil((expires - now) / 1000) + 10),
    ].map((p) => "--property=" + p),
    ...sandbox,
    ...env,
    process.execPath,
    self,
    "_run",
    id,
    String(expires),
    recipient,
    cloud,
    mode,
    ...rawArgs,
  ]);
  // Notifications need the session bus, so they run outside the sandbox and end with it.
  try {
    execFileSync("systemd-run", [
      "--user",
      "--collect",
      "--quiet",
      "--unit=" + notifyUnit(id),
      ...[...unitProps, "BindsTo=" + unit(id), "After=" + unit(id)].map(
        (p) => "--property=" + p,
      ),
      ...env,
      "DBUS_SESSION_BUS_ADDRESS=unix:path=" + runtime + "/bus",
      process.execPath,
      self,
      "_notify",
      id,
      notify,
      mode,
      ...(from ? [from] : []),
    ]);
  } catch (e) {
    stop(id);
    throw e;
  }
}
// Runs unsandboxed in handoff-ID-notify.service until the main unit stops.
function notifier(id, notify, mode, from) {
  if (!valid(id) || !MODES.includes(mode)) throw Error("Invalid notifier.");
  if (from !== undefined) outboxName(from);
  const ctx = { mode, dir: join(root, id) };
  // Read-write, so a writer always exists and the reader never sees EOF between events.
  const fd = openSync(
    fifo(id),
    fsConstants.O_RDWR | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW,
  );
  if (!fstatSync(fd).isFIFO()) throw Error("Not a FIFO.");
  const stream = new Socket({ fd, readable: true, writable: false });
  let buf = Buffer.alloc(0),
    skipping = false,
    pending = 0,
    exiting = false;
  const exitWhenIdle = () => {
    if (exiting && pending === 0) process.exit(0);
  };
  stream.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let nl;
    while ((nl = buf.indexOf(10)) >= 0) {
      const line = buf.subarray(0, nl);
      buf = buf.subarray(nl + 1);
      if (skipping) {
        skipping = false; // The tail of an oversized line.
        continue;
      }
      const notice = eventNotice(line.toString("utf8"), ctx);
      if (notice) {
        pending++;
        notifyUser(notify, ...notice, () => {
          pending--;
          exitWhenIdle();
        });
      }
    }
    if (buf.length > LINE_MAX) {
      buf = Buffer.alloc(0);
      skipping = true;
    }
  });
  function cleanup() {
    if (exiting) return;
    exiting = true;
    stream.destroy();
    removeRuntime(id);
    // Inside the sandbox the outbox folder is a mount point, so the empty one is removed here.
    if (from)
      try {
        rmdirSync(join(root, "outbox", from));
      } catch {
        // ENOTEMPTY: undelivered files stay. ENOENT: already gone.
      }
    exitWhenIdle();
    setTimeout(() => process.exit(0), 3000).unref();
  }
  stream.on("end", cleanup);
  stream.on("error", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
}
function serve(id, expires, recipient, cloud, mode, rawArgs) {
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
  // start created and checked this folder; it is the only state folder bound in here.
  const dir = from ? join(root, "outbox", from) : join(root, id);
  ownedDir(dir, !from);
  const events = fifo(id);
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
      emitEvent(
        events,
        mode.startsWith("send")
          ? { event: "collected", label }
          : { event: "saved", label, path: file },
      );
    },
    onEnd(reason) {
      if (reason === "locked" || reason === "error")
        emitEvent(events, { event: reason });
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
        env: { HOME: "/tmp", PATH: "/usr/bin:/bin" },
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
  try {
    execFileSync("systemctl", ["--user", "stop", unit(id)]);
  } finally {
    // BindsTo already stops it; this covers a notifier left behind.
    spawnSync("systemctl", ["--user", "stop", notifyUnit(id)], { stdio: "ignore" });
  }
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
  if (action === "_notify") return notifier(args[0], args[1], args[2], args[3]);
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
    mkdirSync(root, { recursive: true, mode: 0o700 });
    ownedDir(root, true);
    if (from) {
      // No symlinked folders: the sandbox binds whatever this path points at.
      ownedDir(join(root, "outbox"), false);
      ownedDir(join(root, "outbox", from), false);
    }
    for (const item of parsed)
      if (item.path) {
        const { data } = loadSource(item.path, mode);
        data.fill(0);
      }
    const id = randomBytes(8).toString("hex");
    // The sandbox binds the transfer folder, so it must exist before the launch.
    if (!from) mkdirSync(join(root, id), { mode: 0o700 });
    // Pass the original Label=FILENAME items; serve re-maps them into the outbox.
    try {
      launch(id, mode, from ? ["--from", from, ...rawArgs] : rawArgs, expires, from);
    } catch (e) {
      removeRuntime(id);
      if (!from)
        try {
          rmdirSync(join(root, id));
        } catch {}
      throw e;
    }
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
if (import.meta.main)
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
