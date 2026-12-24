// Runs Chatty on Cloudflare. Cloudflare serves the files in web/ by itself and
// sends everything else here. One Durable Object holds the database and the
// live connections, and sleeps when nobody is talking.

import { DurableObject } from "cloudflare:workers";
import { createChat, SCHEMA } from "./chat.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/files/") || url.pathname === "/ws") {
      return env.CHATTY.get(env.CHATTY.idFromName("chatty")).fetch(request);
    }
    // Invite links open the normal page, which then joins the server.
    if (url.pathname.startsWith("/invite/")) return env.ASSETS.fetch(new Request(new URL("/", url), request));
    return new Response("Not found", { status: 404 });
  },
};

/** Asks Cloudflare's relay for a one-day pass. Does nothing until the two secrets are set. */
async function relay({ TURN_KEY_ID, TURN_KEY_API_TOKEN }) {
  if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) return null;
  const reply = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
    method: "POST",
    headers: { authorization: `Bearer ${TURN_KEY_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ ttl: 86400 }),
    signal: AbortSignal.timeout(4000),
  });
  if (!reply.ok) throw new Error(`The relay answered ${reply.status}`);
  return (await reply.json()).iceServers;
}

const GONE_AFTER = 150000; // pages say "ping" every 30 seconds, or 60 in the background

export class Chatty extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const { storage } = ctx;
    storage.sql.exec(SCHEMA);
    this.chat = createChat({
      sql: (text, values) => storage.sql.exec(text, ...values).toArray(),
      transact: (work) => storage.transactionSync(work),
      size: () => storage.sql.databaseSize,
      relay: () => relay(env),
    });
    this.people = new Map(); // socket -> connection
    for (const ws of ctx.getWebSockets()) {
      const saved = ws.deserializeAttachment();
      if (!saved) continue;
      const person = this.chat.restore(saved, this.writer(ws));
      person.seen = person.since = saved.since ?? Date.now();
      this.people.set(ws, person);
    }
    // Answers the page's "ping" without waking Chatty up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  writer(ws) {
    return (data) => {
      try { ws.send(data); } catch { /* already closed */ }
    };
  }

  /** Remembers who is connected, and to which call, for after a sleep. */
  remember() {
    for (const [ws, person] of this.people) {
      const state = { ...this.chat.save(person), since: person.since };
      const text = JSON.stringify(state);
      if (person.saved === text) continue;
      person.saved = text;
      try { ws.serializeAttachment(state); } catch { /* already closed */ }
    }
  }

  /** Drops people whose browser vanished without saying goodbye. */
  sweep() {
    for (const [ws, person] of [...this.people]) {
      const ping = this.ctx.getWebSocketAutoResponseTimestamp?.(ws)?.getTime() ?? 0;
      if (Date.now() - Math.max(ping, person.seen) > GONE_AFTER) this.webSocketClose(ws);
    }
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== "/ws") return this.chat.api(request);
    if (request.headers.get("upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const user = this.chat.userOf(request);
    if (!user || !this.chat.sameSite(request)) return new Response("Not signed in", { status: 401 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    this.sweep();
    const person = this.chat.connect(user, this.writer(server));
    person.seen = person.since = Date.now();
    this.people.set(server, person);
    this.remember();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const person = this.people.get(ws);
    if (person && message instanceof ArrayBuffer) {
      person.seen = Date.now();
      return this.chat.relaySound(person, message);
    }
    if (!person || typeof message !== "string" || message.length > 131072) return ws.close(1008, "Bad message");
    person.seen = Date.now();
    this.sweep();
    this.chat.message(person, message);
    this.remember();
  }

  webSocketClose(ws) {
    const person = this.people.get(ws);
    this.people.delete(ws);
    if (person) this.chat.disconnect(person);
    this.remember();
    try { ws.close(); } catch { /* already closed */ }
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}
