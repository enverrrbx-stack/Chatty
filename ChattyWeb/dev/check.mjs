// Checks a running Chatty server from the outside with four made-up users.
// Run: node dev/check.mjs [http://localhost:8080]
// It creates accounts and a server, so point it at a test copy, not the real site.

const base = process.argv[2] || "http://localhost:8080";
const tag = Math.random().toString(36).slice(2, 7);
let failures = 0;
const check = (label, ok) => { if (!ok) failures++; console.log(`${ok ? "ok  " : "FAIL"} ${label}`); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function person(name) {
  const response = await fetch(`${base}/api/register`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, password: `${tag}-test-only` }),
  });
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, origin: base } });
  const p = { name, events: [], n: 0, open: new Map() };
  const ready = new Promise((resolve) => {
    socket.onmessage = ({ data }) => {
      if (data === "pong") return p.pong?.(true);
      const m = JSON.parse(data);
      if (m.re) { p.open.get(m.re)(m); return; }
      p.events.push(m);
      if (m.ev === "ready") { p.ready = m; p.id = m.me.id; p.conn = m.conn; resolve(); }
    };
  });
  p.raw = (op, d = {}) => new Promise((resolve) => { p.open.set(++p.n, resolve); socket.send(JSON.stringify({ re: p.n, op, d })); });
  p.do = async (op, d) => { const m = await p.raw(op, d); if (m.error) throw new Error(`${op}: ${m.error}`); return m.ok; };
  p.fails = async (op, d) => Boolean((await p.raw(op, d)).error);
  p.last = (ev) => p.events.findLast((e) => e.ev === ev);
  p.ping = () => new Promise((resolve) => { p.pong = resolve; setTimeout(resolve, 1000, false); socket.send("ping"); });
  p.close = () => socket.close();
  await ready;
  return p;
}

const [owner, mod, guest, outsider] = await Promise.all(["own", "mod", "gst", "out"].map((n) => person(`${n}_${tag}`)));

// Joining
const { server } = await owner.do("server.create", { name: `Test ${tag}`, public: true });
await pause(50);
let s = owner.last("server").server;
check("new accounts are in no servers or groups", [owner, mod, guest, outsider].every((p) => !p.ready.servers.length && !p.ready.dms.length));
check("new server has channels, roles and only its owner", s.channels.length === 3 && s.roles.length === 2 && s.members.length === 1);
await mod.do("server.join", { invite: s.invite });
await guest.do("server.join_public", { server });
await pause(50);
check("everyone sees new members", owner.last("server").server.members.length === 3);
check("bad invite is refused", await outsider.fails("server.join", { invite: "nope" }));
check("public servers can be browsed", (await outsider.do("server.browse", { q: tag.toUpperCase() })).length === 1);

// Messages
const general = s.channels.find((c) => c.name === "general").id;
const { id } = await guest.do("msg.send", { channel: general, body: "hello <b>there</b>" });
await pause(50);
check("messages reach other people live", owner.events.some((e) => e.msg?.id === id));
check("messages are saved", (await mod.do("msg.history", { channel: general })).some((m) => m.id === id));
check("outsiders can't read or send", await outsider.fails("msg.history", { channel: general }) && await outsider.fails("msg.send", { channel: general, body: "x" }));
check("only the author can edit", await mod.fails("msg.edit", { id, body: "x" }));
check("spam filter blocks a wall of links", await guest.fails("msg.send", { channel: general, body: "http://a ".repeat(6) }));

// Roles
const role = (name) => s.roles.find((r) => r.name === name).id;
check("members can't delete others' messages", await mod.fails("msg.delete", { id }));
check("members can't give themselves roles", await guest.fails("role.set", { role: role("Admin"), user: guest.id, on: true }));
await owner.do("role.set", { role: role("Moderator"), user: mod.id, on: true });
check("moderators still can't hand out roles", await mod.fails("role.set", { role: role("Admin"), user: mod.id, on: true }));
await mod.do("msg.delete", { id });
await pause(50);
check("moderators can delete messages", guest.last("msg.gone")?.id === id);
check("nobody can act on the owner", await mod.fails("member.kick", { server, user: owner.id }));

// Private channels
const { channel: secret } = await owner.do("channel.create", { server, name: "Staff Only", kind: "text", role: role("Moderator") });
await pause(50);
check("private channel is hidden from members", !guest.last("server").server.channels.some((c) => c.id === secret) && mod.last("server").server.channels.some((c) => c.id === secret));
check("private channel can't be opened by id", await guest.fails("msg.history", { channel: secret }));
await owner.do("msg.send", { channel: secret, body: "secret" });
await pause(50);
check("private messages don't leak", !guest.events.some((e) => e.msg?.channel_id === secret));
check("a role in use can't be deleted", await owner.fails("role.delete", { role: role("Moderator") }));

// Voice
const lounge = s.channels.find((c) => c.kind === "voice").id;
await owner.do("voice.join", { channel: lounge });
const joined = await guest.do("voice.join", { channel: lounge });
check("joining voice lists who is there", joined.peers.length === 1 && joined.peers[0] === owner.conn);
await guest.do("voice.signal", { to: owner.conn, data: { hi: 1 } });
await outsider.do("voice.signal", { to: owner.conn, data: { hi: 2 } });
await pause(50);
const signals = owner.events.filter((e) => e.ev === "signal");
check("call signals stay inside the room", signals.length === 1 && signals[0].data.hi === 1);

// Only the local preview can be told to sleep.
if ((await fetch(`${base}/dev/sleep`, { method: "POST" })).ok) {
  await guest.do("voice.signal", { to: owner.conn, data: { hi: 3 } });
  await pause(50);
  check("connections and calls survive the server sleeping", owner.last("signal").data.hi === 3);
}
check("a connection can be kept open", await owner.ping());

// Moderation
await mod.do("member.mute", { server, user: guest.id, minutes: 10 });
await pause(50);
check("muting stops messages and voice", await guest.fails("msg.send", { channel: general, body: "hi" }) && Boolean(guest.last("voice.removed")));
await mod.do("member.mute", { server, user: guest.id, minutes: 0 });
await guest.do("msg.send", { channel: general, body: "back" });
await mod.do("member.ban", { server, user: guest.id });
await pause(50);
check("banned people are out and can't return", guest.last("server.gone")?.id === server && await guest.fails("server.join", { invite: s.invite }));
await mod.do("ban.remove", { server, user: guest.id });
await guest.do("server.join", { invite: s.invite });

// Friends
const error = async (p, op, d) => (await p.raw(op, d)).error ?? "";
check("a misspelled username doesn't exist", (await error(owner, "friend.add", { name: guest.name.slice(0, -1) })).includes("doesn't exist"));
check("you can't add yourself", await owner.fails("friend.add", { name: owner.name }));
await owner.do("friend.add", { name: guest.name.toUpperCase() });
await pause(50);
const friendOf = (p, other) => p.last("friends")?.friends.find((f) => f.id === other.id);
check("requests wait to be accepted", friendOf(guest, owner).state === "in" && friendOf(owner, guest).state === "out");
check("requests don't reveal who is online", !friendOf(owner, guest).online);
check("the same request can't be sent twice", await owner.fails("friend.add", { name: guest.name }));
check("you can't accept your own request", await owner.fails("friend.accept", { user: guest.id }));
await guest.do("friend.accept", { user: owner.id });
await pause(50);
check("accepting makes both people friends", friendOf(guest, owner).state === "friend" && friendOf(owner, guest).online);
await owner.do("friend.remove", { user: guest.id });
await mod.do("friend.add", { name: guest.name });
await guest.do("friend.add", { name: mod.name });
await pause(50);
check("adding each other makes you friends, and removing works", !friendOf(owner, guest) && friendOf(mod, guest).state === "friend");
await guest.do("block", { user: mod.id, on: true });
await pause(50);
check("blocking ends the friendship", !friendOf(mod, guest) && await mod.fails("friend.add", { name: guest.name }));
await guest.do("block", { user: mod.id, on: false });

// Direct messages
const { channel: dm } = await guest.do("dm.open", { names: [outsider.name] });
check("reopening a chat finds the same one", (await outsider.do("dm.open", { names: [guest.name] })).channel === dm);
await outsider.do("msg.send", { channel: dm, body: "psst" });
check("others can't read a direct message", await owner.fails("msg.history", { channel: dm }));
await guest.do("block", { user: outsider.id, on: true });
check("blocking stops messages", await outsider.fails("msg.send", { channel: dm, body: "hey" }));
const { channel: crew } = await owner.do("dm.open", { names: [mod.name, guest.name] });
await guest.do("dm.leave", { channel: crew });
await pause(50);
check("people can leave groups", owner.last("dm").dm.members.length === 2 && await guest.fails("msg.history", { channel: crew }));

// Limits and cleanup
let limited = false;
for (let i = 0; i < 12; i++) limited ||= await mod.fails("msg.send", { channel: general, body: `m${i}` });
check("fast senders are slowed down", limited);
check("only the owner can delete the server", await mod.fails("server.delete", { server }));
await owner.do("server.delete", { server });
await pause(50);
check("deleting a server removes it for everyone", mod.last("server.gone")?.id === server);

[owner, mod, guest, outsider].forEach((p) => p.close());
console.log(failures ? `\n${failures} failed` : "\nAll passed");
process.exitCode = failures ? 1 : 0;
