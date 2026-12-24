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

export class Chatty extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const { storage } = ctx;
    storage.sql.exec(SCHEMA);
    this.chat = createChat({
      sql: (text, values) => storage.sql.exec(text, ...values).toArray(),
      transact: (work) => storage.transactionSync(work),
      size: () => storage.sql.databaseSize,
    });
    this.people = new Map(); // socket -> connection
    for (const ws of ctx.getWebSockets()) {
      const saved = ws.deserializeAttachment();
      if (saved) this.people.set(ws, this.chat.restore(saved, this.writer(ws)));
    }
    // Answers the page's "ping" without waking Chatty up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  writer(ws) {
    return (text) => {
      try { ws.send(text); } catch { /* already closed */ }
    };
  }

  /** Remembers who is connected, and to which call, for after a sleep. */
  remember() {
    for (const [ws, person] of this.people) {
      const state = this.chat.save(person);
      const text = JSON.stringify(state);
      if (person.saved === text) continue;
      person.saved = text;
      try { ws.serializeAttachment(state); } catch { /* already closed */ }
    }
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== "/ws") return this.chat.api(request);
    if (request.headers.get("upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const user = this.chat.userOf(request);
    if (!user || !this.chat.sameSite(request)) return new Response("Not signed in", { status: 401 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    this.people.set(server, this.chat.connect(user, this.writer(server)));
    this.remember();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const person = this.people.get(ws);
    if (!person || typeof message !== "string" || message.length > 131072) return ws.close(1008, "Bad message");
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
