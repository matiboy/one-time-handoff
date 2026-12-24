// Opt-in integration tests for the systemd sandbox. They need a systemd user session and
// never contact Cloudflare: the end-to-end check uses a fake cloudflared script.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
  writeSync,
  constants,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { emitEvent, eventNotice, installDir, sandboxProperties } from "./handoff.mjs";

const repo = import.meta.dirname;
const root = join(homedir(), ".local/state/one-time-handoff");
const runtime = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
const session = spawnSync("systemctl", ["--user", "is-system-running"], { encoding: "utf8" });
const skip =
  session.status === 0 || session.stdout.trim() === "degraded"
    ? false
    : "needs a systemd user session";

test("event lines map to the fixed titles and bodies", () => {
  const ctx = { mode: "receive", dir: "/s/ID" };
  assert.deepEqual(
    eventNotice('{"event":"saved","label":"Example token","path":"/s/ID/example-token"}', ctx),
    ["Secret received", "Example token was saved to /s/ID/example-token."],
  );
  assert.deepEqual(eventNotice('{"event":"collected","label":"Demo"}', { mode: "send-file" }), [
    "File downloaded",
    "Demo was collected.",
  ]);
  assert.deepEqual(eventNotice('{"event":"locked"}', ctx), [
    "Transfer locked",
    "Five wrong PINs. The link is now closed.",
  ]);
  assert.deepEqual(eventNotice('{"event":"error"}', ctx), [
    "Transfer failed",
    "The transfer stopped after an error. Start a new one.",
  ]);
  for (const bad of [
    "not json",
    '{"event":"other"}',
    '{"event":"saved","label":"x"}',
    '{"event":"saved","label":"x","path":"/elsewhere/x"}',
    '{"event":"saved","label":"x","path":"/s/ID/../x"}',
    '{"event":"collected"}',
    '{"event":"collected","label":"' + "a".repeat(5000) + '"}',
    "null",
  ])
    assert.equal(eventNotice(bad, ctx), null, bad);
  // Collected is outbound only, saved is inbound only.
  assert.equal(eventNotice('{"event":"collected","label":"x"}', ctx), null);
});

test("emitEvent never blocks or throws without a reader", () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-fifo-"));
  try {
    const fifo = join(dir, "events.fifo");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    assert.equal(emitEvent(fifo, { event: "locked" }), false); // ENXIO: no reader
    assert.equal(emitEvent(join(dir, "missing"), { event: "locked" }), false);
    const rd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      assert.equal(emitEvent(fifo, { event: "error" }), true);
      const buf = Buffer.alloc(100);
      assert.equal(buf.toString("utf8", 0, readSync(rd, buf)), '{"event":"error"}\n');
      // Fill the pipe: later events are dropped (EAGAIN), never blocking.
      let sent = 0;
      while (emitEvent(fifo, { event: "collected", label: "x".repeat(3000) })) sent++;
      assert.ok(sent > 0);
      assert.equal(emitEvent(fifo, { event: "collected", label: "x".repeat(3000) }), false);
      assert.equal(emitEvent(fifo, { event: "collected", label: "x".repeat(5000) }), false);
    } finally {
      closeSync(rd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notifier relays valid lines via execFile and cleans up on stop", async () => {
  const base = mkdtempSync(join(tmpdir(), "handoff-notify-"));
  try {
    const id = randomBytes(8).toString("hex");
    const run = join(base, "run", "handoff", id);
    const outbox = join(base, "home", ".local/state/one-time-handoff/outbox/demo");
    mkdirSync(run, { recursive: true, mode: 0o700 });
    mkdirSync(outbox, { recursive: true, mode: 0o700 });
    const events = join(run, "events.fifo");
    execFileSync("mkfifo", ["-m", "600", events]);
    const log = join(base, "log");
    const bin = join(base, "notify-send");
    // Prints each argument on its own line; unquoted in a shell, "(1)" would be a syntax error.
    writeFileSync(bin, '#!/bin/sh\nfor a; do printf "%s\\n" "$a"; done >> "$LOG"\n', {
      mode: 0o700,
    });
    const child = spawn(
      process.execPath,
      [join(repo, "handoff.mjs"), "_notify", id, bin, "send", "demo"],
      {
        env: { PATH: "/usr/bin:/bin", HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), LOG: log },
        stdio: "ignore",
      },
    );
    const exited = new Promise((r) => child.on("exit", r));
    for (let i = 0; i < 40 && !emitEvent(events, { event: "locked" }); i++)
      await new Promise((r) => setTimeout(r, 50));
    const w = openSync(events, constants.O_WRONLY);
    writeSync(w, "x".repeat(5000) + '{"event":"error"}\nnot json\n{"event":"saved","label":"A","path":"/x"}\n');
    writeSync(w, '{"event":"collected","label":"Demo (1)"}\n');
    closeSync(w);
    for (let i = 0; i < 40 && (!existsSync(log) || !readFileSync(log, "utf8").includes("Demo")); i++)
      await new Promise((r) => setTimeout(r, 50));
    child.kill("SIGTERM");
    await exited;
    assert.equal(
      readFileSync(log, "utf8"),
      [
        "--app-name=One-time transfer", "--urgency=critical", "--expire-time=0",
        "Transfer locked", "Five wrong PINs. The link is now closed.",
        "--app-name=One-time transfer", "--urgency=critical", "--expire-time=0",
        "Secret collected", "Demo (1) was collected.",
        "",
      ].join("\n"),
    );
    assert.ok(!existsSync(run), "runtime folder removed");
    assert.ok(!existsSync(outbox), "empty outbox folder removed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("sandbox sees only its bound folders", { skip }, () => {
  const base = mkdtempSync(join(tmpdir(), "handoff-sandbox-"));
  try {
    const a = join(base, "a"),
      b = join(base, "b"),
      r = join(base, "r");
    for (const d of [a, b, r]) mkdirSync(d, { mode: 0o700 });
    const props = sandboxProperties({
      transferDir: a,
      runtimeDir: r,
      repoDir: repo,
      nodeDir: installDir(process.execPath),
      cloudDir: "/usr/bin/true",
    });
    const res = spawnSync(
      "systemd-run",
      [
        "--user",
        "--wait",
        "--pipe",
        "--quiet",
        "--collect",
        ...props,
        "--setenv=A=" + a,
        "--setenv=B=" + b,
        "--setenv=R=" + r,
        "--setenv=REPO=" + repo,
        "--setenv=HOME_REAL=" + homedir(),
        "--setenv=XDG_RUNTIME_DIR=" + runtime,
        "/bin/sh",
        "-c",
        'test -e "$A" && test -e "$R" && test -e "$REPO/handoff.mjs" && test ! -e "$B" ' +
          '&& test ! -e "$HOME_REAL/.ssh" && test ! -e "$HOME_REAL/.local/state" ' +
          '&& test ! -e "$XDG_RUNTIME_DIR/bus" && touch "$A/w" && ! touch "$REPO/w" 2>/dev/null',
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(join(a, "w")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("end to end with a fake cloudflared", { skip, timeout: 90000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "handoff-fake-"));
  const fake = join(scratch, "cloudflared");
  writeFileSync(
    fake,
    "#!/bin/sh\necho 'INF https://fake-test.trycloudflare.com' >&2\nexec sleep 120\n",
    { mode: 0o700 },
  );
  const name = "test-" + randomBytes(4).toString("hex");
  const outbox = join(root, "outbox");
  const hadOutbox = existsSync(outbox);
  const folder = join(outbox, name);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const source = join(folder, "demo.txt");
  writeFileSync(source, "dummy value\n", { mode: 0o600 });
  let id;
  const run = (...args) =>
    spawnSync(join(repo, "handoff.mjs"), args, {
      encoding: "utf8",
      env: { ...process.env, HANDOFF_CLOUDFLARED: fake, HANDOFF_RECIPIENT: "Test" },
    });
  const active = (u) =>
    spawnSync("systemctl", ["--user", "is-active", u], { encoding: "utf8" }).stdout.trim();
  t.after(() => {
    if (id) spawnSync(join(repo, "handoff.mjs"), ["stop", id]);
    rmSync(folder, { recursive: true, force: true });
    if (!hadOutbox) rmdirSync(outbox);
    rmSync(scratch, { recursive: true, force: true });
  });
  const until = new Date(Date.now() + 120000).toISOString().replace(/\.\d+Z$/, "Z");
  const started = run("start", "--until", until, "send", "--from", name, "Demo=demo.txt");
  assert.equal(started.status, 0, started.stderr);
  ({ id } = JSON.parse(started.stdout));
  assert.match(id, /^[0-9a-f]{16}$/);
  const shown = run("show", id);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /"mode": "send"/);
  assert.equal(active("handoff-" + id + ".service"), "active");
  assert.equal(active("handoff-" + id + "-notify.service"), "active");
  const pid = execFileSync(
    "systemctl",
    ["--user", "show", "-p", "MainPID", "--value", "handoff-" + id + ".service"],
    { encoding: "utf8" },
  ).trim();
  assert.doesNotMatch(readFileSync("/proc/" + pid + "/environ", "latin1"), /DBUS/);
  assert.ok(!existsSync("/proc/" + pid + "/root" + homedir() + "/.ssh"));
  assert.ok(existsSync("/proc/" + pid + "/root" + source));
  const stopped = run("stop", id);
  assert.equal(stopped.status, 0, stopped.stderr);
  for (let i = 0; i < 20 && active("handoff-" + id + ".service") !== "inactive"; i++)
    await new Promise((r) => setTimeout(r, 250));
  assert.notEqual(active("handoff-" + id + ".service"), "active");
  assert.notEqual(active("handoff-" + id + "-notify.service"), "active");
  assert.ok(existsSync(source), "undelivered source must be kept");
  // The notifier removes the runtime folder when it stops.
  for (let i = 0; i < 20 && existsSync(join(runtime, "handoff", id)); i++)
    await new Promise((r) => setTimeout(r, 250));
  assert.ok(!existsSync(join(runtime, "handoff", id)), "runtime folder removed");
  id = undefined;
});

test("end to end inbound with a fake cloudflared", { skip, timeout: 90000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "handoff-fake-"));
  const fake = join(scratch, "cloudflared");
  writeFileSync(
    fake,
    "#!/bin/sh\necho 'INF https://fake-test.trycloudflare.com' >&2\nexec sleep 120\n",
    { mode: 0o700 },
  );
  let id, dir;
  const env = { ...process.env, HANDOFF_CLOUDFLARED: fake, HANDOFF_RECIPIENT: "Test" };
  t.after(() => {
    if (id) spawnSync(join(repo, "handoff.mjs"), ["stop", id]);
    if (dir) rmdirSync(dir); // Empty: nothing was received.
    rmSync(scratch, { recursive: true, force: true });
  });
  const until = new Date(Date.now() + 120000).toISOString().replace(/\.\d+Z$/, "Z");
  const started = spawnSync(
    join(repo, "handoff.mjs"),
    ["start", "--until", until, "receive", "Example token"],
    { encoding: "utf8", env },
  );
  assert.equal(started.status, 0, started.stderr);
  const status = JSON.parse(started.stdout);
  ({ id } = status);
  dir = join(root, id);
  assert.equal(status.mode, "receive");
  assert.equal(status.slots[0].file, join(dir, "example-token"));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(runtime, "handoff", id)).mode & 0o777, 0o700);
  for (const u of ["handoff-" + id + ".service", "handoff-" + id + "-notify.service"])
    assert.equal(
      spawnSync("systemctl", ["--user", "is-active", u], { encoding: "utf8" }).stdout.trim(),
      "active",
    );
  assert.equal(spawnSync(join(repo, "handoff.mjs"), ["stop", id]).status, 0);
  id = undefined;
});
