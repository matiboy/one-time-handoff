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
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer, connect, Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import {
  MODES,
  createTransfer,
  destinations,
  loadSource,
  outboxName,
  parseItems,
  shredFile,
} from "./transfer.mjs";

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
// Paths are passed to systemd as unit properties: keep them free of separators and specifiers.
const SAFE_PATH = /^\/[A-Za-z0-9._\/+@-]+$/;

// Turns event lines from the sandboxed server into notices, for one transfer. The server is
// untrusted: only the given labels, each once, and locked/error once each, so at most
// labels + 2 notices ever. A saved path must be the label's own file and a plain file we own.
export function noticeFilter({ mode, dir, labels }) {
  const slugs = destinations(labels);
  const out = mode.startsWith("send");
  const seen = new Set();
  let left = labels.length + 2;
  const once = (key, notice) => {
    if (seen.has(key) || left <= 0) return null;
    seen.add(key);
    left--;
    return notice;
  };
  return (line) => {
    if (Buffer.byteLength(line) > LINE_MAX) return null;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return null;
    }
    if (!e || typeof e !== "object") return null;
    const i = typeof e.label === "string" ? labels.indexOf(e.label) : -1;
    if (e.event === "saved" && !out && i >= 0 && typeof e.path === "string") {
      const file = join(dir, slugs[i]);
      const ext = mode === "receive-file" ? /^(\.[a-z0-9]{1,10})?$/ : /^$/;
      if (!e.path.startsWith(file) || !ext.test(e.path.slice(file.length))) return null;
      return once("label:" + e.label, plainFile(e.path)
        ? [titles[mode], e.label + " was saved to " + e.path + "."]
        : ["Check received file", e.label + " arrived, but the saved file is not a plain file you own. Do not open it."]);
    }
    if (e.event === "collected" && out && i >= 0)
      return once("label:" + e.label, [titles[mode], e.label + " was collected."]);
    if (e.event === "locked")
      return once("locked", ["Transfer locked", "Five wrong PINs. The link is now closed."]);
    if (e.event === "error")
      return once("error", ["Transfer failed", "The transfer stopped after an error. Start a new one."]);
    return null;
  };
}
// A regular file owned by this user with one link: not a symlink, FIFO or hard link planted by the server.
function plainFile(path) {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.uid === process.getuid() && st.nlink === 1;
  } catch {
    return false;
  }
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

// One live transfer per outbox folder: DIR/outbox-NAME.lock holds the owning ID. A lock whose
// unit is no longer running is stale and replaced. A fresh one covers a start still launching.
const LOCK_FRESH_MS = 30000;
const lockPath = (dir, name) => join(dir, "outbox-" + outboxName(name) + ".lock");
function lockOwner(path) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    const buf = Buffer.alloc(16);
    const id = buf.toString("utf8", 0, st.isFile() ? readSync(fd, buf, 0, 16, 0) : 0);
    return { id: valid(id) ? id : null, fresh: Date.now() - st.mtimeMs < LOCK_FRESH_MS };
  } catch (e) {
    return e.code === "ENOENT" ? undefined : { id: null, fresh: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
export function acquireOutboxLock(dir, name, id, isActive) {
  const path = lockPath(dir, name);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(
        path,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeSync(fd, id);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const owner = lockOwner(path);
    if (owner === undefined) continue; // Released meanwhile.
    if (owner.id && (owner.fresh || isActive(owner.id)))
      throw Error("Outbox " + name + " is in use by transfer " + owner.id + ".");
    // Stale. Re-check just before removing, so a lock taken meanwhile is kept.
    if (lockOwner(path)?.id === owner.id)
      try {
        unlinkSync(path);
      } catch {}
  }
  throw Error("Outbox " + name + " is busy. Try again.");
}
export function releaseOutboxLock(dir, name, id) {
  const path = lockPath(dir, name);
  if (lockOwner(path)?.id === id)
    try {
      unlinkSync(path);
    } catch {}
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
    "PrivatePIDs=yes",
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
function launch(id, mode, rawArgs, expires, from, labels) {
  const recipient =
    process.env.HANDOFF_RECIPIENT ||
    execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim();
  if (!recipient) throw Error("Set HANDOFF_RECIPIENT to a display name.");
  const cloud = realpathSync(binary("cloudflared")),
    notify = binary("notify-send");
  const self = realpathSync(import.meta.filename);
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
      ...(from ? ["--from", from] : []),
      ...labels, // Validated labels start with a letter or digit, so never look like options.
    ]);
  } catch (e) {
    try {
      stop(id);
    } catch {} // Report the launch error, not the cleanup one.
    throw e;
  }
}
// Runs unsandboxed in handoff-ID-notify.service until the main unit stops.
// Argv: ID NOTIFYBIN MODE [--from NAME] LABEL...
function notifier(id, notify, mode, ...rest) {
  if (!valid(id) || !MODES.includes(mode)) throw Error("Invalid notifier.");
  let from;
  if (rest[0] === "--from") {
    from = outboxName(rest[1]);
    rest = rest.slice(2);
  }
  const labels = rest;
  if (mode.startsWith("send") !== (from !== undefined)) throw Error("Invalid notifier.");
  if (mode.endsWith("-file") && labels.length !== 1) throw Error("Invalid notifier.");
  const next = noticeFilter({ mode, dir: join(root, id), labels });
  // Read-write, so a writer always exists and the reader never sees EOF between events.
  const fd = openSync(
    fifo(id),
    fsConstants.O_RDWR | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW,
  );
  if (!fstatSync(fd).isFIFO()) throw Error("Not a FIFO.");
  const stream = new Socket({ fd, readable: true, writable: false });
  // One notify-send at a time. The filter caps the queue at labels + 2.
  const queue = [];
  let buf = Buffer.alloc(0),
    skipping = false,
    busy = false,
    exiting = false;
  const pump = () => {
    if (busy) return;
    const notice = queue.shift();
    if (!notice) {
      if (exiting) process.exit(0);
      return;
    }
    busy = true;
    notifyUser(notify, ...notice, () => {
      busy = false;
      pump();
    });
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
      const notice = next(line.toString("utf8"));
      if (notice) queue.push(notice);
    }
    if (buf.length > LINE_MAX) {
      buf = Buffer.alloc(0);
      skipping = true;
    }
    pump();
  });
  function cleanup() {
    if (exiting) return;
    exiting = true;
    stream.destroy();
    removeRuntime(id);
    // Inside the sandbox the transfer folder is a mount point, so an empty one is removed here.
    // ENOTEMPTY: undelivered or received files stay. ENOENT: already gone.
    try {
      rmdirSync(from ? join(root, "outbox", from) : join(root, id));
    } catch {}
    if (from) releaseOutboxLock(join(runtime, "handoff"), from, id);
    pump();
    setTimeout(() => process.exit(0), 3000 * (queue.length + 1)).unref();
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
// Any state but inactive/failed means the unit may still be serving or shredding.
function isLive(u) {
  const r = spawnSync("systemctl", ["--user", "is-active", u], { encoding: "utf8" });
  return !["inactive", "failed", ""].includes((r.stdout ?? "").trim());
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
  if (action === "_notify") return notifier(...args);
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
    const handoffRun = join(runtime, "handoff");
    mkdirSync(handoffRun, { mode: 0o700, recursive: true });
    ownedDir(handoffRun, true);
    // Two live transfers must never serve (and shred) the same outbox folder.
    if (from) acquireOutboxLock(handoffRun, from, id, (owner) => isLive(unit(owner)));
    // Undo what start set up; the notifier does the same when a launched transfer stops.
    const undo = () => {
      removeRuntime(id);
      try {
        rmdirSync(join(root, id)); // Empty only; ENOENT for outbound.
      } catch {}
      if (from) releaseOutboxLock(handoffRun, from, id);
    };
    try {
      // The sandbox binds the transfer folder, so it must exist before the launch.
      if (!from) mkdirSync(join(root, id), { mode: 0o700 });
      // Pass the original Label=FILENAME items; serve re-maps them into the outbox.
      launch(
        id,
        mode,
        from ? ["--from", from, ...rawArgs] : rawArgs,
        expires,
        from,
        parsed.map((i) => i.label),
      );
    } catch (e) {
      undo();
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
    undo();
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
