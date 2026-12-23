// Runs Chatty on this computer, for trying things before you publish.
// Run: node dev/preview.mjs
//
// It uses the same worker/ and web/ files as Cloudflare, with small stand-ins
// for Cloudflare's own parts. Everything is kept in memory, so stopping it
// erases all accounts and messages.

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const PORT = Number(process.env.PORT || 8080);

// ---- stand-ins for Cloudflare ----------------------------------------------

registerHooks({
  resolve: (name, context, next) => name === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true }
    : next(name, context),
});
globalThis.WebSocketRequestResponsePair = class {};
globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = new Socket(); } };

/** The server's end of a connection. */
class Socket {
  send(text) { this.raw ? this.raw.write(frame(1, Buffer.from(text))) : (this.early ??= []).push(text); }
  close() { this.raw?.end(); }
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return this.attachment ?? null; }
}

const db = new DatabaseSync(":memory:");
const sockets = new Set();
const ctx = {
  storage: {
    sql: {
      exec(text, ...values) {
        if (!values.length && text.includes(";")) { db.exec(text); return { toArray: () => [] }; }
        const found = db.prepare(text).all(...values).map((r) => ({ ...r }));
        return { toArray: () => found };
      },
    },
    transactionSync(work) {
      db.exec("BEGIN");
      try { const result = work(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  },
  acceptWebSocket: (ws) => sockets.add(ws),
  getWebSockets: () => [...sockets],
  setWebSocketAutoResponse() {},
};

const { Chatty } = await import("../worker/index.js");
let chatty = new Chatty(ctx, {});

// ---- pages and connections -------------------------------------------------

const toRequest = (req, body) => new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body });

const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/dev/sleep" && req.method === "POST") {
    chatty = new Chatty(ctx, {}); // what Cloudflare does when nobody is talking
    return res.end("ok");
  }
  if (path.startsWith("/api/")) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = await chatty.fetch(toRequest(req, chunks.length ? Buffer.concat(chunks) : undefined));
    return res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
  }
  const page = { "/": ["index.html", "text/html"], "/style.css": ["style.css", "text/css"], "/app.js": ["app.js", "text/javascript"] }[path.startsWith("/invite/") ? "/" : path];
  if (!page) return res.writeHead(404).end("Not found");
  const extra = Object.fromEntries([...file("web/_headers").matchAll(/^ +([\w-]+): (.+)$/gm)].map((m) => [m[1], m[2].trim()]));
  res.writeHead(200, { "content-type": `${page[1]}; charset=utf-8`, "cache-control": "no-cache", ...extra }).end(file(`web/${page[0]}`));
});

function frame(opcode, data) {
  const n = data.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n])
    : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0]), Buffer.from(Uint32Array.of(n).buffer).reverse()]);
  return Buffer.concat([head, data]);
}

// Node can't build a 101 response, so catch the one the Worker makes.
const PlainResponse = Response;
globalThis.Response = class extends PlainResponse {
  constructor(body, init) {
    super(body, init?.status === 101 ? {} : init);
    if (init?.status === 101) this.upgraded = true;
  }
};

server.on("upgrade", async (req, raw) => {
  raw.on("error", () => {});
  const before = new Set(sockets);
  const reply = await chatty.fetch(toRequest(req));
  if (!reply.upgraded) return raw.end(`HTTP/1.1 ${reply.status} Refused\r\n\r\n`);
  const ws = [...sockets].find((s) => !before.has(s));
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  raw.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  ws.raw = raw;
  ws.early?.forEach((text) => ws.send(text));

  let buffer = Buffer.alloc(0), parts = [];
  raw.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 6) {
      let size = buffer[1] & 127, at = 2;
      if (size === 126) { size = buffer.readUInt16BE(2); at = 4; }
      else if (size === 127) { if (buffer.length < 14) return; size = Number(buffer.readBigUInt64BE(2)); at = 10; }
      if (buffer.length < at + 4 + size) return;
      const mask = buffer.subarray(at, at + 4);
      const data = Buffer.from(buffer.subarray(at + 4, at + 4 + size)).map((b, i) => b ^ mask[i & 3]);
      const opcode = buffer[0] & 15, last = buffer[0] & 128;
      buffer = buffer.subarray(at + 4 + size);
      if (opcode === 8) return raw.end();
      if (opcode > 2) continue;
      parts.push(data);
      if (last) { const whole = Buffer.concat(parts).toString(); parts = []; chatty.webSocketMessage(ws, whole); }
    }
  });
  raw.on("close", () => { sockets.delete(ws); chatty.webSocketClose(ws); });
});

server.listen(PORT, "127.0.0.1", () => console.log(`Preview on http://localhost:${PORT} (data is erased when this stops)`));
