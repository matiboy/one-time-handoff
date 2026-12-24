import { createServer } from "node:http";
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  privateDecrypt,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  openSync,
  linkSync,
  fstatSync,
  writeSync,
  readSync,
  unlinkSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isUtf8 } from "node:buffer";
import { basename, join } from "node:path";

const page = readFileSync(new URL("./page.html", import.meta.url), "utf8");
const same = (a, b) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const MODES = ["receive", "send", "receive-file", "send-file"];
export const SECRET_MAX = 16384,
  FILE_MAX = 1048576;
const outbound = (mode) => mode.startsWith("send");

export function sanitiseExt(ext) {
  const e = typeof ext === "string" ? ext.toLowerCase() : "";
  return /^[a-z0-9]{1,10}$/.test(e) ? e : "";
}

export function destinations(labels) {
  if (!labels.length || labels.length > 5)
    throw Error("Provide 1 to 5 labels.");
  const names = labels.map((label) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,79}$/.test(label))
      throw Error(
        "Use short descriptive labels with letters, digits, spaces, dots, parentheses, +, - or _.",
      );
    return label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-$/, "");
  });
  if (new Set(names).size !== names.length)
    throw Error("Each label needs a distinct filename.");
  return names;
}

export function outboxName(name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name))
    throw Error("Use an outbox name of 1 to 40 characters: a-z, 0-9 and -.");
  return name;
}

function outboxFile(name) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(name))
    throw Error("Use a bare file name inside the outbox folder.");
  return name;
}

export function parseItems(mode, args, { from, root } = {}) {
  if (!MODES.includes(mode)) throw Error("Unknown mode.");
  if (mode.endsWith("-file") && args.length !== 1)
    throw Error("File modes take exactly one item.");
  if (outbound(mode)) {
    if (from === undefined) throw Error("Outbound modes need --from NAME.");
    outboxName(from);
  } else if (from !== undefined) throw Error("--from is only for send and send-file.");
  const items = args.map((arg) => {
    if (!outbound(mode)) return { label: arg };
    const at = arg.indexOf("=");
    if (at < 0 || at === arg.length - 1)
      throw Error("Use Label=filename for each item.");
    return {
      label: arg.slice(0, at),
      path: join(root, "outbox", from, outboxFile(arg.slice(at + 1))),
    };
  });
  destinations(items.map((i) => i.label));
  if (outbound(mode) && new Set(items.map((i) => i.path)).size !== items.length)
    throw Error("Each item needs a different file.");
  return items;
}

export function shredFile(path) {
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1)
      throw Error("Refusing to shred a non-regular or hard-linked file.");
    let left = st.size;
    while (left > 0) {
      const chunk = randomBytes(Math.min(left, 65536));
      let off = 0;
      while (off < chunk.length) off += writeSync(fd, chunk, off, chunk.length - off, null);
      left -= chunk.length;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  unlinkSync(path);
}

export function loadSource(path, mode) {
  const cap = mode === "send-file" ? FILE_MAX : SECRET_MAX;
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (e) {
    throw Error(
      (e.code === "ELOOP" ? "Symlinks are not allowed: " : "Cannot open: ") +
        path,
    );
  }
  let data,
    buf;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid())
      throw Error("Not a regular file you own: " + path);
    if (st.size < 1 || st.size > cap)
      throw Error("File is empty or larger than " + cap + " bytes: " + path);
    buf = Buffer.alloc(cap + 1);
    let n = 0,
      r;
    while (n < buf.length && (r = readSync(fd, buf, n, buf.length - n, null)) > 0)
      n += r;
    if (n < 1 || n > cap)
      throw Error("File is empty or larger than " + cap + " bytes: " + path);
    let end = n;
    if (mode === "send") {
      if (!isUtf8(buf.subarray(0, n)))
        throw Error("Not valid UTF-8 text: " + path);
      if (buf[end - 1] === 0x0a) {
        end--;
        if (end > 0 && buf[end - 1] === 0x0d) end--;
      }
      // Blank check on bytes: only ASCII whitespace.
      if (!buf.subarray(0, end).some((c) => c !== 32 && (c < 9 || c > 13)))
        throw Error("File is blank: " + path);
    }
    data = Buffer.from(buf.subarray(0, end));
  } finally {
    buf?.fill(0);
    closeSync(fd);
  }
  return { data, name: basename(path) };
}

export function createTransfer({
  dir,
  mode,
  items,
  expires,
  recipient,
  onDelivered = () => {},
  onSave = () => {},
  onEnd = () => {},
}) {
  if (!MODES.includes(mode)) throw Error("Unknown mode.");
  const out = outbound(mode);
  const paths = destinations(items.map((i) => i.label));
  const base = "/" + randomBytes(16).toString("hex") + "/";
  const pins = new Set();
  const slots = items.map(({ label, data, name, path }, i) => {
    let pin;
    do {
      pin = String(out ? randomInt(100000, 1000000) : randomInt(1000, 10000));
    } while (pins.has(pin));
    pins.add(pin);
    return {
      label,
      pin,
      ...(out ? { data, name, path } : { file: join(dir, paths[i]) }),
      saved: false,
      ticket: randomBytes(32).toString("hex"),
    };
  });
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 3072,
  });
  const key = publicKey.export({ format: "jwk" });
  let failures = 0,
    origin,
    closed = false;
  const snapshot = () => ({
    mode,
    url: origin && origin + base,
    expires,
    locked: failures >= 5,
    slots: slots.map(({ label, file, pin, saved }) => ({
      label,
      file,
      saved,
      pin: saved ? undefined : pin,
    })),
  });
  // Shared finish: mark closed, reply, notify. `respond` runs after `closed` is set.
  const finish = (slot, respond) => {
    closed = slots.every((s) => s.saved);
    respond();
    if (out)
      try {
        onDelivered(slot);
      } catch {}
    try {
      onSave(slot.label, mode, slot.file);
    } finally {
      if (closed) onEnd("done");
    }
  };
  const server = createServer(
    { requestTimeout: mode === "receive-file" ? 60000 : 15000, headersTimeout: 10000, maxHeaderSize: 8192 },
    async (req, res) => {
      const nonce = randomBytes(18).toString("base64");
      const reply = (code, body = "", type = "text/plain") => {
        res.writeHead(code, {
          "Content-Type": type + "; charset=utf-8",
          "Cache-Control": "no-store, private, max-age=0",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "X-Robots-Tag": "noindex, nofollow, noarchive",
          "Content-Security-Policy":
            "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" +
            nonce +
            "'; style-src 'nonce-" +
            nonce +
            "'",
          "X-Frame-Options": "DENY",
          Connection: "close",
        });
        res.end(body);
      };
      const json = (body) =>
        reply(200, JSON.stringify(body), "application/json");
      try {
        if (closed || Date.now() >= expires) return reply(410);
        if (!origin || new URL(origin).host !== req.headers.host)
          return reply(404);
        if (req.url === base && req.method === "GET")
          return reply(
            200,
            page.replaceAll("CSPNONCE", nonce).replaceAll("MODEPLACEHOLDER", mode),
            "text/html",
          );
        if (
          req.method !== "POST" ||
          ![base + "unlock", base + "send"].includes(req.url)
        )
          return reply(404);
        if (
          req.headers.origin !== origin ||
          req.headers["content-type"] !== "application/json"
        )
          return reply(403);
        const send = req.url === base + "send";
        if (send && out) return reply(404);
        const slot =
          send && slots.find((s) => same(req.headers["x-upload"], s.ticket));
        if (send && !slot) return reply(403);
        let body = "";
        for await (const chunk of req) {
          body += chunk.toString("latin1");
          if (body.length > (send ? (mode === "receive-file" ? 1500000 : 32768) : 1024))
            return reply(413);
        }
        // Check after the last await. Only one request can claim a slot.
        if (closed || Date.now() >= expires || slot?.saved) return reply(410);
        const data = JSON.parse(body);
        if (!send) {
          const match = slots.find((s) => !s.saved && same(data.pin, s.pin));
          if (!match) {
            // A retry of a spent PIN (e.g. after a lost reply) is not a wrong guess.
            if (slots.some((s) => s.saved && same(data.pin, s.pin)))
              return reply(410, JSON.stringify({ used: true }), "application/json");
            if (++failures < 5) return reply(403);
            closed = true;
            reply(429);
            onEnd("locked");
            return;
          }
          if (out) {
            let peer;
            try {
              peer = createPublicKey({ key: data.pub, format: "jwk" });
              if (peer.asymmetricKeyDetails?.namedCurve !== "prime256v1")
                return reply(400);
            } catch {
              return reply(400);
            }
            // No await from here to the reply: one request wins the slot.
            match.saved = true;
            let shared, aes, payload;
            try {
              const eph = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
              shared = diffieHellman({ privateKey: eph.privateKey, publicKey: peer });
              aes = Buffer.from(
                hkdfSync("sha256", shared, Buffer.alloc(32), "one-time-handoff v1", 32),
              );
              const iv = randomBytes(12);
              const cipher = createCipheriv("aes-256-gcm", aes, iv);
              const ct = Buffer.concat([cipher.update(match.data), cipher.final(), cipher.getAuthTag()]);
              payload = {
                label: match.label,
                sender: recipient,
                epk: eph.publicKey.export({ format: "jwk" }),
                iv: iv.toString("base64"),
                ct: ct.toString("base64"),
                ...(mode === "send-file" ? { name: match.name } : {}),
              };
            } catch {
              closed = true;
              reply(500);
              onEnd("error");
              return;
            } finally {
              shared?.fill(0);
              aes?.fill(0);
              match.data?.fill(0);
            }
            finish(match, () => json(payload));
            return;
          }
          return json({
            key,
            ticket: match.ticket,
            label: match.label,
            recipient,
          });
        }
        const raw = privateDecrypt(
          {
            key: privateKey,
            oaepHash: "sha256",
            padding: constants.RSA_PKCS1_OAEP_PADDING,
          },
          Buffer.from(data.wrap, "base64"),
        );
        const iv = Buffer.from(data.iv, "base64"),
          ct = Buffer.from(data.ct, "base64");
        if (
          raw.length !== 32 ||
          iv.length !== 12 ||
          ct.length <= 16 ||
          ct.length > (mode === "receive-file" ? FILE_MAX : SECRET_MAX) + 16
        )
          return reply(400);
        const dec = createDecipheriv("aes-256-gcm", raw, iv);
        raw.fill(0);
        dec.setAuthTag(ct.subarray(-16));
        let dest;
        const secret = Buffer.concat([
          dec.update(ct.subarray(0, -16)),
          dec.final(),
        ]);
        try {
          if (mode === "receive-file" ? !secret.length : !secret.toString("utf8").trim())
            return reply(400);
          const ext = mode === "receive-file" ? sanitiseExt(data.ext) : "";
          dest = slot.file + (ext ? "." + ext : "");
          // Publish a complete file only. A hard link also refuses to replace an existing destination.
          const temp = join(
            dir,
            "." + randomBytes(12).toString("hex") + ".part",
          );
          const fd = openSync(temp, "wx", 0o600);
          try {
            try {
              writeFileSync(fd, secret);
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
            linkSync(temp, dest);
          } finally {
            unlinkSync(temp);
          }
        } catch {
          closed = true;
          reply(500);
          onEnd("error");
          return;
        } finally {
          secret.fill(0);
        }
        slot.saved = true;
        slot.file = dest;
        finish(slot, () =>
          reply(
            201,
            JSON.stringify({ saved: true, more: !closed }),
            "application/json",
          ),
        );
      } catch {
        if (!res.headersSent) reply(400);
      }
    },
  );
  server.setTimeout(mode === "receive-file" ? 60000 : 15000, (s) => s.destroy());
  return {
    server,
    snapshot,
    wipe() {
      for (const s of slots) s.data?.fill(0);
    },
    activate(url) {
      if (origin) throw Error("Already active");
      origin = url;
    },
  };
}
