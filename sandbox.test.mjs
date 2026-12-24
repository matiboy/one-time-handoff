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
  linkSync,
  readdirSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOutboxLock,
  emitEvent,
  installDir,
  noticeFilter,
  releaseOutboxLock,
  sandboxProperties,
} from "./handoff.mjs";

const repo = import.meta.dirname;
const root = join(homedir(), ".local/state/one-time-handoff");
const runtime = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
const session = spawnSync("systemctl", ["--user", "is-system-running"], { encoding: "utf8" });
// No systemctl (spawn error, null stdout) or no user session: skip, never throw at import.
const skip =
  !session.error && (session.status === 0 || session.stdout?.trim() === "degraded")
    ? false
    : "needs a systemd user session";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOTIFY_FLAGS = ["--app-name=One-time transfer", "--urgency=critical", "--expire-time=0"];

test("event lines map to the fixed titles and bodies", () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-notice-"));
  try {
    writeFileSync(join(dir, "example-token"), "x", { mode: 0o600 });
    const next = noticeFilter({ mode: "receive", dir, labels: ["Example token"] });
    assert.deepEqual(
      next(JSON.stringify({ event: "saved", label: "Example token", path: join(dir, "example-token") })),
      ["Secret received", "Example token was saved to " + join(dir, "example-token") + "."],
    );
    assert.deepEqual(noticeFilter({ mode: "send-file", labels: ["Demo"] })('{"event":"collected","label":"Demo"}'), [
      "File downloaded",
      "Demo was collected.",
    ]);
    assert.deepEqual(next('{"event":"locked"}'), ["Transfer locked", "Five wrong PINs. The link is now closed."]);
    assert.deepEqual(next('{"event":"error"}'), [
      "Transfer failed",
      "The transfer stopped after an error. Start a new one.",
    ]);
    const fresh = () => noticeFilter({ mode: "receive", dir, labels: ["x"] });
    for (const bad of [
      "not json",
      '{"event":"other"}',
      '{"event":"saved","label":"x"}',
      '{"event":"saved","label":"x","path":"/elsewhere/x"}',
      JSON.stringify({ event: "saved", label: "x", path: dir + "/../x" }),
      JSON.stringify({ event: "saved", label: "x", path: dir + "/x.json" }), // No extension in receive.
      '{"event":"collected"}',
      '{"event":"collected","label":"' + "a".repeat(5000) + '"}',
      '{"event":"collected","label":"x"}', // Collected is outbound only, saved is inbound only.
      "null",
    ])
      assert.equal(fresh()(bad), null, bad);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M2: only known labels, each once; argv labels must be valid", () => {
  assert.throws(() => noticeFilter({ mode: "send", labels: ["--evil"] }));
  assert.throws(() => noticeFilter({ mode: "send", labels: [] }));
  const next = noticeFilter({ mode: "send", labels: ["Alpha", "Beta"] });
  assert.equal(next('{"event":"collected","label":"Gamma"}'), null, "unknown label");
  assert.deepEqual(next('{"event":"collected","label":"Alpha"}'), ["Secret collected", "Alpha was collected."]);
  assert.equal(next('{"event":"collected","label":"Alpha"}'), null, "each label once");
  assert.deepEqual(next('{"event":"collected","label":"Beta"}'), ["Secret collected", "Beta was collected."]);
  // receive-file: the label's own file, with or without one sanitised extension.
  const dir = mkdtempSync(join(tmpdir(), "handoff-notice-"));
  try {
    writeFileSync(join(dir, "fixture.json"), "x", { mode: 0o600 });
    writeFileSync(join(dir, "other.json"), "x", { mode: 0o600 });
    const file = noticeFilter({ mode: "receive-file", dir, labels: ["Fixture"] });
    assert.equal(file(JSON.stringify({ event: "saved", label: "Fixture", path: join(dir, "other.json") })), null);
    assert.equal(file(JSON.stringify({ event: "saved", label: "Fixture", path: join(dir, "fixture.JSON") })), null);
    assert.deepEqual(file(JSON.stringify({ event: "saved", label: "Fixture", path: join(dir, "fixture.json") })), [
      "File received",
      "Fixture was saved to " + join(dir, "fixture.json") + ".",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receive-file announces a file saved without an extension", () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-notice-"));
  try {
    writeFileSync(join(dir, "fixture"), "x", { mode: 0o600 });
    writeFileSync(join(dir, "other"), "x", { mode: 0o600 });
    const next = noticeFilter({ mode: "receive-file", dir, labels: ["Fixture"] });
    // Another label's file is still refused.
    assert.equal(next(JSON.stringify({ event: "saved", label: "Fixture", path: join(dir, "other") })), null);
    assert.deepEqual(next(JSON.stringify({ event: "saved", label: "Fixture", path: join(dir, "fixture") })), [
      "File received",
      "Fixture was saved to " + join(dir, "fixture") + ".",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1: at most labels + 2 notices, locked and error once each", () => {
  const next = noticeFilter({ mode: "send", labels: ["Alpha"] });
  const lines = [];
  for (let i = 0; i < 50; i++)
    lines.push('{"event":"locked"}', '{"event":"error"}', '{"event":"collected","label":"Alpha"}');
  const notices = lines.map(next).filter(Boolean);
  assert.deepEqual(
    notices.map((n) => n[0]),
    ["Transfer locked", "Transfer failed", "Secret collected"],
  );
});

test("M4: a saved path that is not a plain file we own gets a warning without the path", () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-notice-"));
  try {
    const labels = ["Link", "Hard", "Pipe", "Gone"];
    const next = noticeFilter({ mode: "receive", dir, labels });
    symlinkSync(join(homedir(), ".ssh/id_ed25519"), join(dir, "link"));
    writeFileSync(join(dir, "hard"), "x", { mode: 0o600 });
    linkSync(join(dir, "hard"), join(dir, "hard-copy"));
    execFileSync("mkfifo", ["-m", "600", join(dir, "pipe")]);
    for (const label of labels) {
      const path = join(dir, label.toLowerCase());
      const notice = next(JSON.stringify({ event: "saved", label, path }));
      assert.equal(notice[0], "Check received file", label);
      assert.ok(!notice[1].includes(dir), "no path echoed: " + notice[1]);
      assert.ok(notice[1].startsWith(label + " arrived"), notice[1]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M3: the outbox lock admits one live transfer and replaces stale ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-lock-"));
  try {
    const lock = join(dir, "outbox-demo.lock");
    const a = "a".repeat(16),
      b = "b".repeat(16);
    const old = (p) => utimesSync(p, new Date(0), new Date(0));
    acquireOutboxLock(dir, "demo", a, () => assert.fail("no check for a free lock"));
    assert.equal(readFileSync(lock, "utf8"), a);
    assert.equal(statSync(lock).mode & 0o777, 0o600);
    // A fresh lock covers a start that is still launching, whatever the unit says.
    assert.throws(() => acquireOutboxLock(dir, "demo", b, () => false), /in use by transfer a{16}/);
    old(lock);
    assert.throws(() => acquireOutboxLock(dir, "demo", b, (id) => id === a), /in use/);
    // Stale: the owner's unit is not active.
    let asked;
    acquireOutboxLock(dir, "demo", b, (id) => ((asked = id), false));
    assert.equal(asked, a);
    assert.equal(readFileSync(lock, "utf8"), b);
    // Only the owner releases it.
    releaseOutboxLock(dir, "demo", a);
    assert.ok(existsSync(lock));
    releaseOutboxLock(dir, "demo", b);
    assert.ok(!existsSync(lock));
    // Garbage or a symlink, once old, is stale too.
    writeFileSync(lock, "junk");
    old(lock);
    acquireOutboxLock(dir, "demo", a, () => true);
    assert.equal(readFileSync(lock, "utf8"), a);
    releaseOutboxLock(dir, "demo", a);
    symlinkSync(join(dir, "elsewhere"), lock);
    acquireOutboxLock(dir, "demo", a, () => true);
    assert.ok(!existsSync(join(dir, "elsewhere")), "symlink not followed");
    assert.equal(readFileSync(lock, "utf8"), a);
    assert.throws(() => acquireOutboxLock(dir, "../x", a, () => false));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

// Runs the real notifier with a fake notify-send and a fake HOME/XDG_RUNTIME_DIR.
async function withNotifier({ mode, labels, from, prepare }, body) {
  const base = mkdtempSync(join(tmpdir(), "handoff-notify-"));
  try {
    const id = randomBytes(8).toString("hex");
    const home = join(base, "home");
    const state = join(home, ".local/state/one-time-handoff");
    const run = join(base, "run", "handoff", id);
    mkdirSync(run, { recursive: true, mode: 0o700 });
    const events = join(run, "events.fifo");
    execFileSync("mkfifo", ["-m", "600", events]);
    const log = join(base, "log");
    const bin = join(base, "notify-send");
    // Logs "begin", each argument on its own line, then "end" after a pause, so overlapping
    // children would interleave. Unquoted in a shell, "(1)" would be a syntax error.
    writeFileSync(
      bin,
      '#!/bin/sh\necho begin >> "$LOG"\nfor a; do printf "%s\\n" "$a"; done >> "$LOG"\nsleep 0.1\necho end >> "$LOG"\n',
      { mode: 0o700 },
    );
    const ctx = { id, base, home, state, run, events, log };
    prepare?.(ctx);
    const child = spawn(
      process.execPath,
      [join(repo, "handoff.mjs"), "_notify", id, bin, mode, ...(from ? ["--from", from] : []), ...labels],
      {
        env: { PATH: "/usr/bin:/bin", HOME: home, XDG_RUNTIME_DIR: join(base, "run"), LOG: log },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    ctx.exited = new Promise((r) => child.on("exit", (code) => r({ code, stderr })));
    ctx.child = child;
    // Wait until the notifier holds the FIFO open.
    ctx.ready = async () => {
      for (let i = 0; i < 40; i++) {
        try {
          closeSync(openSync(events, constants.O_WRONLY | constants.O_NONBLOCK));
          return;
        } catch {
          await sleep(50);
        }
      }
      throw Error("notifier not ready: " + stderr);
    };
    ctx.notices = () =>
      existsSync(log)
        ? readFileSync(log, "utf8").split("begin\n").slice(1).map((n) => n.split("\n").slice(0, -1))
        : [];
    await body(ctx);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test("notifier relays valid lines via execFile and cleans up on stop", async () => {
  await withNotifier(
    {
      mode: "send",
      from: "demo",
      labels: ["Demo (1)"],
      prepare: ({ state, base, id }) => {
        mkdirSync(join(state, "outbox/demo"), { recursive: true, mode: 0o700 });
        // The lock belongs to this notifier's ID: it removes it on stop.
        writeFileSync(join(base, "run/handoff/outbox-demo.lock"), id);
      },
    },
    async (ctx) => {
      await ctx.ready();
      const w = openSync(ctx.events, constants.O_WRONLY);
      writeSync(w, '{"event":"locked"}\n');
      writeSync(w, "x".repeat(5000) + '{"event":"error"}\nnot json\n{"event":"saved","label":"Demo (1)","path":"/x"}\n');
      writeSync(w, '{"event":"collected","label":"Demo (1)"}\n');
      closeSync(w);
      for (let i = 0; i < 40 && ctx.notices().length < 2; i++) await sleep(50);
      await sleep(150);
      ctx.child.kill("SIGTERM");
      await ctx.exited;
      assert.deepEqual(ctx.notices(), [
        [...NOTIFY_FLAGS, "Transfer locked", "Five wrong PINs. The link is now closed.", "end"],
        [...NOTIFY_FLAGS, "Secret collected", "Demo (1) was collected.", "end"],
      ]);
      assert.ok(!existsSync(ctx.run), "runtime folder removed");
      assert.ok(!existsSync(join(ctx.state, "outbox/demo")), "empty outbox folder removed");
      assert.ok(!existsSync(join(ctx.base, "run/handoff/outbox-demo.lock")), "outbox lock removed");
    },
  );
});

test("M1: notifier runs one notify-send at a time and caps a flood at labels + 2", async () => {
  await withNotifier({ mode: "send", from: "demo", labels: ["Alpha", "Beta"] }, async (ctx) => {
    await ctx.ready();
    const w = openSync(ctx.events, constants.O_WRONLY);
    for (let i = 0; i < 100; i++)
      writeSync(
        w,
        '{"event":"locked"}\n{"event":"error"}\n{"event":"collected","label":"Alpha"}\n' +
          '{"event":"collected","label":"Gamma"}\n{"event":"collected","label":"Beta"}\n',
      );
    closeSync(w);
    // Four notices at 0.1 s each, strictly one after another.
    for (let i = 0; i < 60 && ctx.notices().length < 4; i++) await sleep(50);
    await sleep(400);
    const log = readFileSync(ctx.log, "utf8").split("\n").filter((l) => l === "begin" || l === "end");
    assert.deepEqual(log, ["begin", "end", "begin", "end", "begin", "end", "begin", "end"], "never overlapping");
    assert.deepEqual(
      ctx.notices().map((n) => n[3]),
      ["Transfer locked", "Transfer failed", "Secret collected", "Secret collected"],
    );
    ctx.child.kill("SIGTERM");
    await ctx.exited;
  });
});

test("M2: notifier refuses invalid argv", async () => {
  for (const [mode, from, labels] of [
    ["send", "demo", ["-x"]],
    ["send", undefined, ["Alpha"]],
    ["receive", "demo", ["Alpha"]],
    ["receive-file", undefined, ["A", "B"]],
    ["receive", undefined, []],
  ])
    await withNotifier({ mode, from, labels }, async (ctx) => {
      const { code } = await ctx.exited;
      assert.notEqual(code, 0, JSON.stringify([mode, from, labels]));
    });
});

test("M4: notifier warns about a symlink planted at a saved path", async () => {
  await withNotifier(
    {
      mode: "receive",
      labels: ["Example token"],
      prepare: ({ state, id }) => {
        mkdirSync(join(state, id), { recursive: true, mode: 0o700 });
        symlinkSync("/etc/passwd", join(state, id, "example-token"));
      },
    },
    async (ctx) => {
      await ctx.ready();
      const path = join(ctx.state, ctx.id, "example-token");
      const w = openSync(ctx.events, constants.O_WRONLY);
      writeSync(w, JSON.stringify({ event: "saved", label: "Example token", path }) + "\n");
      closeSync(w);
      for (let i = 0; i < 40 && ctx.notices().length < 1; i++) await sleep(50);
      await sleep(150);
      ctx.child.kill("SIGTERM");
      await ctx.exited;
      const [notice] = ctx.notices();
      assert.equal(notice[3], "Check received file");
      assert.ok(!notice[4].includes(ctx.state), notice[4]);
      assert.ok(existsSync(join(ctx.state, ctx.id)), "non-empty inbound folder kept");
    },
  );
});

test("M7: notifier removes an empty inbound folder on stop", async () => {
  await withNotifier(
    {
      mode: "receive",
      labels: ["Example token"],
      prepare: ({ state, id }) => mkdirSync(join(state, id), { recursive: true, mode: 0o700 }),
    },
    async (ctx) => {
      await ctx.ready();
      ctx.child.kill("SIGTERM");
      const { code } = await ctx.exited;
      assert.equal(code, 0);
      assert.ok(!existsSync(join(ctx.state, ctx.id)), "empty inbound folder removed");
      assert.ok(existsSync(ctx.state), "state folder kept");
    },
  );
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
          '&& test ! -e "$XDG_RUNTIME_DIR/bus" && touch "$A/w" && ! touch "$REPO/w" 2>/dev/null ' +
          '&& ls /proc | grep -c "^[0-9]"',
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(join(a, "w")));
    // PrivatePIDs=yes: only the unit's own processes are visible.
    const pids = Number(res.stdout.trim());
    assert.ok(pids > 0 && pids < 10, "visible PIDs: " + res.stdout);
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
  // M3: a second live transfer cannot use the same outbox folder.
  const lock = join(runtime, "handoff", "outbox-" + name + ".lock");
  assert.equal(readFileSync(lock, "utf8"), id);
  const second = run("start", "--until", until, "send", "--from", name, "Demo=demo.txt");
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, new RegExp("in use by transfer " + id));
  assert.equal(readFileSync(lock, "utf8"), id, "lock kept by the live transfer");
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
  assert.ok(!existsSync(lock), "outbox lock removed");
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
    if (dir) rmSync(dir, { recursive: true, force: true });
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
  // M7: nothing was received, so the notifier removes the empty folder.
  for (let i = 0; i < 20 && existsSync(dir); i++) await sleep(250);
  assert.ok(!existsSync(dir), "empty inbound folder removed");
});

test("M7/M3: a failed launch leaves no folder, runtime folder or lock behind", { skip }, (t) => {
  // A path with a space is refused for the sandbox, so launch fails after start set things up.
  const scratch = mkdtempSync(join(tmpdir(), "handoff fake "));
  const fake = join(scratch, "cloudflared");
  writeFileSync(fake, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const name = "test-" + randomBytes(4).toString("hex");
  const outbox = join(root, "outbox");
  const hadOutbox = existsSync(outbox);
  const folder = join(outbox, name);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "demo.txt"), "dummy value\n", { mode: 0o600 });
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
    if (!hadOutbox) rmdirSync(outbox);
    rmSync(scratch, { recursive: true, force: true });
  });
  const env = { ...process.env, HANDOFF_CLOUDFLARED: fake, HANDOFF_RECIPIENT: "Test" };
  const until = new Date(Date.now() + 120000).toISOString().replace(/\.\d+Z$/, "Z");
  const listing = (d) => (existsSync(d) ? readdirSync(d).sort() : []);
  const before = [listing(root), listing(join(runtime, "handoff"))];
  for (const args of [["receive", "Example token"], ["send", "--from", name, "Demo=demo.txt"]]) {
    const r = spawnSync(join(repo, "handoff.mjs"), ["start", "--until", until, ...args], {
      encoding: "utf8",
      env,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Unsupported path for the sandbox/);
  }
  assert.deepEqual([listing(root), listing(join(runtime, "handoff"))], before);
  assert.ok(existsSync(join(folder, "demo.txt")), "source kept");
});
