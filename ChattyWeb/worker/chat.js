// Everything people can do in Chatty: accounts, servers, channels, roles,
// messages, friends and calls. This file knows nothing about Cloudflare, so
// dev/preview.mjs can run exactly the same code on your own computer.

import { Buffer } from "node:buffer";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS servers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  owner_id INTEGER NOT NULL REFERENCES users(id),
  public INTEGER NOT NULL DEFAULT 0,
  invite TEXT NOT NULL UNIQUE,
  antispam INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS members(
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  muted_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(server_id,user_id)
);
CREATE INDEX IF NOT EXISTS members_by_user ON members(user_id);

CREATE TABLE IF NOT EXISTS roles(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  perms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS member_roles(
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY(user_id,role_id)
);

CREATE TABLE IF NOT EXISTS bans(
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(server_id,user_id)
);

-- kind is 'text', 'voice' or 'dm'. A dm has no server; its name is '' for two
-- people and 'group' for a group. role_id limits who can see the channel.
CREATE TABLE IF NOT EXISTS channels(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER REFERENCES servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  role_id INTEGER
);
CREATE INDEX IF NOT EXISTS channels_by_server ON channels(server_id);

CREATE TABLE IF NOT EXISTS dm_members(
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(channel_id,user_id)
);
CREATE INDEX IF NOT EXISTS dm_by_user ON dm_members(user_id);

-- One row per pair of people. accepted is 0 while the request is waiting.
CREATE TABLE IF NOT EXISTS friends(
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  accepted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(from_id,to_id)
);
CREATE INDEX IF NOT EXISTS friends_by_to ON friends(to_id);

CREATE TABLE IF NOT EXISTS blocks(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(user_id,blocked_id)
);

CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created INTEGER NOT NULL,
  edited INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_by_channel ON messages(channel_id,id);

CREATE TABLE IF NOT EXISTS reads(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  last_id INTEGER NOT NULL,
  PRIMARY KEY(user_id,channel_id)
);

-- Pictures. used is 0 until a message, profile or server shows the picture.
CREATE TABLE IF NOT EXISTS files(
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  w INTEGER NOT NULL,
  h INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS files_unused ON files(created) WHERE used=0;

CREATE TABLE IF NOT EXISTS meta(version INTEGER NOT NULL);
`;

// Changes to tables that may already hold people's data. Each group runs once,
// in order. Add new groups at the end and never edit one that has been published.
const UPGRADES = [[
  "ALTER TABLE users ADD COLUMN display TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE users ADD COLUMN banner TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE users ADD COLUMN created INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE servers ADD COLUMN icon TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE servers ADD COLUMN banner TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE servers ADD COLUMN created INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE messages ADD COLUMN image TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE reads ADD COLUMN mentions INTEGER NOT NULL DEFAULT 0",
], [
  "ALTER TABLE channels ADD COLUMN category TEXT NOT NULL DEFAULT ''",
]];

const MAX_PICTURE = 1500000;       // bytes
const MAX_DATABASE = 900000000;    // Cloudflare's free plan stops at 1 GB

const SESSION_DAYS = 30;
// Keep the permission bits in step with web/app.js. Roles can only give GIVABLE
// (manage server, manage channels). Moderation and roles belong to the owner.
const ALL = 127, OWNER = 128, GIVABLE = 1 | 2;

/** A problem the person can act on. Its message is shown to them. */
class Oops extends Error {}
const no = (message) => { throw new Oops(message); };
const code = (n) => randomBytes(n).toString("hex").slice(0, n);
const text = (d, key, label, max) => {
  const value = String(d[key] ?? "").trim();
  if (!value) no(`${label} can't be empty.`);
  if ([...value].length > max) no(`${label} can be up to ${max} characters.`);
  return value;
};
/** Text that may be empty, without characters that could garble the page around it. */
const loose = (value, label, max) => {
  const clean = String(value ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if ([...clean].length > max) no(`${label} can be up to ${max} characters.`);
  return clean;
};
const bannerColor = (value) => (/^#[0-9a-f]{6}$/i.test(value) ? value : "");
/** Works out what a picture really is from its first bytes. */
function pictureType(buffer) {
  const start = Buffer.from(buffer.slice(0, 12)).toString("latin1");
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(start)) return "image/gif";
  if (start.startsWith("RIFF") && start.slice(8) === "WEBP") return "image/webp";
  return "";
}
const color = (d) => (/^#[0-9a-f]{6}$/i.test(d.color) ? d.color : "#5b7a99");

/**
 * sql(text, values) runs one query and returns its rows.
 * transact(work) runs work, undoing its database changes if it throws.
 * size() is how many bytes the database uses.
 */
export function createChat({ sql, transact, size , relay = async () => null}) {
  const conns = new Map(); // id -> { id, user, name, write }
  const STUN = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
  const voice = new Map(); // channel -> people in the call
  const recent = new Map();
  let outbox = null;       // events wait here until the database work succeeds
  // Based on the clock so ids stay unique after Cloudflare puts Chatty to sleep.
  let nextConn = Date.now() * 1000;

  // Queries use ?1, ?2 for readability; this turns them into plain ? marks.
  const rows = (query, ...args) => {
    const values = [];
    const plain = query.replace(/\?(\d)/g, (_, n) => {
      const value = args[n - 1] ?? null;
      values.push(typeof value === "boolean" ? Number(value) : value);
      return "?";
    });
    return sql(plain, values);
  };
  const one = (query, ...args) => rows(query, ...args)[0];
  const run = (query, ...args) => { rows(query, ...args); };
  const insert = (query, ...args) => rows(query, ...args)[0].id;

  for (let version = one("SELECT MAX(version) AS v FROM meta").v ?? 0; version < UPGRADES.length; version++) {
    transact(() => {
      UPGRADES[version].forEach((change) => run(change));
      run("INSERT INTO meta(version) VALUES(?1)", version + 1);
    });
  }

  const allow = (key, max, window) => {
    if (recent.size > 5000) recent.clear();
    const times = (recent.get(key) || []).filter((t) => Date.now() - t < window);
    recent.set(key, times);
    return times.length < max && Boolean(times.push(Date.now()));
  };
  const deliver = (c, event) => { outbox ? outbox.push([c, event]) : c.write(JSON.stringify(event)); };

  const channelName = (d, kind) => {
    const name = text(d, "name", "The channel name", 40);
    return kind === "voice" ? name : name.toLowerCase().split(/\s+/).join("-");
  };
  const emit = (users, event) => {
    for (const c of conns.values()) if (users.includes(c.user)) c.send(event);
  };
  const online = (user) => [...conns.values()].some((c) => c.user === user);

  function perms(sid, user) {
    const row = one("SELECT s.owner_id FROM servers s JOIN members m ON m.server_id=s.id WHERE s.id=?1 AND m.user_id=?2", sid, user) ?? no("That person isn't in this server.");
    if (row.owner_id === user) return ALL | OWNER;
    return rows("SELECT r.perms FROM member_roles mr JOIN roles r ON r.id=mr.role_id WHERE mr.server_id=?1 AND mr.user_id=?2", sid, user).reduce((sum, r) => sum | r.perms, 0) & GIVABLE;
  }
  function need(sid, user, bit) {
    const p = perms(sid, user);
    return p & bit ? p : no(bit & GIVABLE ? "Your roles don't allow that here." : "Only the server's owner can do that.");
  }
  /** Stops anyone but the owner, and stops the owner doing it to themself. */
  function moderate(sid, user, bit, target) {
    need(sid, user, bit);
    if (perms(sid, target) & OWNER) no("Nobody can do that to the server owner.");
  }
  const audience = (ch) => (ch.server_id === null
    ? rows("SELECT user_id FROM dm_members WHERE channel_id=?1", ch.id)
    : rows("SELECT m.user_id FROM members m JOIN servers s ON s.id=m.server_id WHERE m.server_id=?1 AND (?2 IS NULL OR s.owner_id=m.user_id OR EXISTS(SELECT 1 FROM member_roles mr JOIN roles r ON r.id=mr.role_id WHERE mr.user_id=m.user_id AND r.server_id=?1 AND (r.id=?2 OR (r.perms & 2)<>0)))", ch.server_id, ch.role_id)).map((r) => r.user_id);
  const CHANNEL = "SELECT id,server_id,name,kind,role_id,category FROM channels WHERE id=?1";
  function channel(id, user) {
    const ch = one(CHANNEL, id);
    return ch && audience(ch).includes(user) ? ch : no("You can't open that channel.");
  }
  function canTalk(ch, user) {
    if (ch.server_id === null) {
      if (!ch.name && one("SELECT 1 AS yes FROM blocks b JOIN dm_members x ON x.channel_id=?1 AND x.user_id=b.user_id JOIN dm_members y ON y.channel_id=?1 AND y.user_id=b.blocked_id", ch.id)) no("You can't message this person.");
    } else if (one("SELECT 1 AS yes FROM members WHERE server_id=?1 AND user_id=?2 AND muted_until>?3", ch.server_id, user, Date.now())) no("You're muted in this server.");
  }
  const voiceList = (id) => (voice.get(id) || []).map(({ conn, user, name, muted, video }) => ({ conn, id: user, name, muted, video }));

  function serverBase(sid) {
    const base = one("SELECT id,name,description,owner_id,public,invite,antispam,icon,banner,created FROM servers WHERE id=?1", sid) ?? no("That server no longer exists.");
    const given = rows("SELECT user_id,role_id FROM member_roles WHERE server_id=?1 ORDER BY role_id", sid);
    base.members = rows("SELECT u.id,u.name,u.display,u.avatar,u.status,m.muted_until FROM members m JOIN users u ON u.id=m.user_id WHERE m.server_id=?1 ORDER BY u.name", sid).map((m) => ({
      ...m, online: online(m.id), roles: given.filter((r) => r.user_id === m.id).map((r) => r.role_id),
    }));
    base.roles = rows("SELECT id,name,color,perms FROM roles WHERE server_id=?1 ORDER BY id", sid).map((r) => ({ ...r, perms: r.perms & GIVABLE }));
    return base;
  }
  function serverFor(sid, user, base) {
    const p = perms(sid, user);
    const channels = rows("SELECT c.id,c.name,c.kind,c.role_id,c.category,(SELECT COALESCE(MAX(m.id),0) FROM messages m WHERE m.channel_id=c.id) AS last_id,COALESCE((SELECT r.last_id FROM reads r WHERE r.channel_id=c.id AND r.user_id=?2),0) AS read_id,COALESCE((SELECT r.mentions FROM reads r WHERE r.channel_id=c.id AND r.user_id=?2),0) AS mentions FROM channels c WHERE c.server_id=?1 AND (c.role_id IS NULL OR ?3 OR EXISTS(SELECT 1 FROM member_roles mr WHERE mr.user_id=?2 AND mr.role_id=c.role_id)) ORDER BY c.kind,c.id", sid, user, Boolean(p & 2));
    return { ...base, perms: p, channels: channels.map((c) => ({ ...c, voice: voiceList(c.id) })) };
  }
  function syncServer(sid) {
    const base = serverBase(sid);
    const members = base.members.map((m) => m.id);
    for (const user of new Set([...conns.values()].map((c) => c.user).filter((u) => members.includes(u)))) {
      emit([user], { ev: "server", server: serverFor(sid, user, base) });
    }
    voiceAudit();
  }
  function dmFor(id, user) {
    const dm = one("SELECT c.id,c.name,(SELECT COALESCE(MAX(m.id),0) FROM messages m WHERE m.channel_id=c.id) AS last_id,COALESCE((SELECT r.last_id FROM reads r WHERE r.channel_id=c.id AND r.user_id=?2),0) AS read_id,COALESCE((SELECT r.mentions FROM reads r WHERE r.channel_id=c.id AND r.user_id=?2),0) AS mentions FROM channels c WHERE c.id=?1", id, user) ?? no("That conversation no longer exists.");
    return { ...dm, group: Boolean(dm.name), voice: voiceList(id),
      members: rows("SELECT u.id,u.name,u.display,u.avatar,u.status FROM dm_members d JOIN users u ON u.id=d.user_id WHERE d.channel_id=?1 ORDER BY u.name", id).map((m) => ({ ...m, online: online(m.id) })) };
  }
  function syncDm(id) {
    for (const { user_id } of rows("SELECT user_id FROM dm_members WHERE channel_id=?1", id)) {
      emit([user_id], { ev: "dm", dm: dmFor(id, user_id) });
    }
  }
  const dropFile = (id) => { if (id) run("DELETE FROM files WHERE id=?1", id); };
  /** Puts an uploaded picture to use in place of an old one. "" means no picture. */
  function usePicture(id, user, old = "") {
    if (!id) id = "";
    if (id === old) return old;
    if (id && !rows("UPDATE files SET used=1 WHERE id=?1 AND user_id=?2 AND used=0 RETURNING used", String(id), user).length) no("That picture didn't upload. Try again.");
    dropFile(old);
    return id;
  }
  function dropChannel(id) {
    run("DELETE FROM files WHERE id IN (SELECT image FROM messages WHERE channel_id=?1 AND image<>'')", id);
    for (const table of ["messages", "reads", "dm_members"]) run(`DELETE FROM ${table} WHERE channel_id=?1`, id);
    run("DELETE FROM channels WHERE id=?1", id);
  }
  function voicePush(id) {
    const ch = one(CHANNEL, id);
    if (ch) emit(audience(ch), { ev: "voice", channel: id, users: voiceList(id) });
  }
  const friendsOf = (user) => rows("SELECT u.id,u.name,u.display,u.avatar,u.status,f.accepted,f.from_id FROM friends f JOIN users u ON u.id=(CASE WHEN f.from_id=?1 THEN f.to_id ELSE f.from_id END) WHERE f.from_id=?1 OR f.to_id=?1 ORDER BY u.name", user).map((f) => ({
    ...f, state: f.accepted ? "friend" : f.from_id === user ? "out" : "in", status: f.accepted ? f.status : undefined, online: Boolean(f.accepted) && online(f.id),
  }));
  const syncFriends = (...people) => people.forEach((user) => emit([user], { ev: "friends", friends: friendsOf(user) }));
  function unfriend(a, b) {
    run("DELETE FROM friends WHERE (from_id=?1 AND to_id=?2) OR (from_id=?2 AND to_id=?1)", a, b);
    syncFriends(a, b);
  }
  const roomOf = (conn) => [...voice].find(([, room]) => room.some((s) => s.conn === conn))?.[0];
  function voiceDrop(conn) {
    const id = roomOf(conn);
    if (id === undefined) return;
    voice.set(id, voice.get(id).filter((s) => s.conn !== conn));
    const over = !voice.get(id).length;
    if (over) voice.delete(id);
    voicePush(id);
    if (over) endCallNote(id);
  }
  function voiceAudit() {
    for (const [id, room] of [...voice]) for (const s of [...room]) {
      try { canTalk(channel(id, s.user), s.user); } catch {
        voiceDrop(s.conn);
        conns.get(s.conn)?.send({ ev: "voice.removed" });
      }
    }
  }
  /** Writes how long a direct call lasted into its "started a call" line. */
  function endCallNote(id) {
    const ch = one(CHANNEL, id);
    if (!ch || ch.server_id !== null) return;
    const note = one("SELECT id,created FROM messages WHERE channel_id=?1 AND kind='call' AND body='' ORDER BY id DESC LIMIT 1", id);
    if (!note) return;
    run("UPDATE messages SET body=?2 WHERE id=?1", note.id, String(Math.max(1, Math.round((Date.now() - note.created) / 1000))));
    announce(ch, note.id);
  }
  /** Everyone who can see this person somewhere. */
  const circle = (user) => rows("SELECT user_id FROM members WHERE server_id IN (SELECT server_id FROM members WHERE user_id=?1) UNION SELECT user_id FROM dm_members WHERE channel_id IN (SELECT channel_id FROM dm_members WHERE user_id=?1) UNION SELECT CASE WHEN from_id=?1 THEN to_id ELSE from_id END FROM friends WHERE accepted=1 AND (from_id=?1 OR to_id=?1)", user).map((r) => r.user_id);
  const presence = (user, on) => emit(circle(user), { ev: "presence", user, online: on });
  const PROFILE = "SELECT id,name,display,avatar,status,banner,bio,created FROM users WHERE id=?1";
  const MESSAGES = "SELECT m.id,m.channel_id,m.user_id,u.name,u.display,u.avatar,m.body,m.created,m.edited,m.kind,m.image,f.w,f.h FROM messages m JOIN users u ON u.id=m.user_id LEFT JOIN files f ON f.id=m.image";
  const MESSAGE = `${MESSAGES} WHERE m.id=?1`;
  const announce = (ch, id, mentions = []) => emit(audience(ch), { ev: "msg", msg: one(MESSAGE, id), mentions });

  /** Counts a new message for the people it is meant for, and returns their ids. */
  function callOut(ch, user, body) {
    let hits = audience(ch).filter((u) => u !== user);
    if (ch.server_id !== null && !(/(?<![\w@])@everyone\b/.test(body) && perms(ch.server_id, user) & 1)) {
      const names = new Set([...body.matchAll(/(?<![\w@])@([\w.-]{2,24})/g)].flatMap(([, n]) => [n, n.replace(/[.-]+$/, "")]));
      const ids = [...names].slice(0, 20).map((n) => one("SELECT id FROM users WHERE name=?1", n)?.id);
      hits = hits.filter((u) => ids.includes(u));
    }
    if (hits.length) {
      const deaf = rows("SELECT user_id FROM blocks WHERE blocked_id=?1", user).map((r) => r.user_id);
      hits = hits.filter((u) => !deaf.includes(u));
    }
    for (const u of hits) run("INSERT INTO reads(user_id,channel_id,last_id,mentions) VALUES(?1,?2,0,1) ON CONFLICT(user_id,channel_id) DO UPDATE SET mentions=mentions+1", u, ch.id);
    return hits;
  }
  function post(ch, user, body, { kind = "", image = "" } = {}) {
    const id = insert("INSERT INTO messages(channel_id,user_id,body,created,kind,image) VALUES(?1,?2,?3,?4,?5,?6) RETURNING id", ch.id, user, body, Date.now(), kind, image);
    announce(ch, id, callOut(ch, user, body));
    return id;
  }
  const markRead = (user, id) => run("INSERT OR REPLACE INTO reads(user_id,channel_id,last_id) SELECT ?1,?2,COALESCE(MAX(id),0) FROM messages WHERE channel_id=?2", user, id);

  // Spam scoring: shouting, long runs of one letter, walls of links and repeats.
  function isSpam(body, repeats) {
    const upper = (body.match(/[A-Z]/g) || []).length, letters = (body.match(/[A-Za-z]/g) || []).length;
    const links = (body.match(/https?:\/\//g) || []).length;
    let score = letters >= 20 && upper * 10 >= letters * 8 ? 50 : 0;
    if (/(.)\1{24}/s.test(body)) score += 60;
    score += links >= 5 ? 100 : links >= 3 ? 50 : 0;
    return score + (repeats >= 3 ? 100 : repeats === 2 ? 40 : 0) >= 100;
  }
  function checkSpam(ch, user, body) {
    if (!one("SELECT 1 AS yes FROM servers WHERE id=?1 AND antispam=1", ch.server_id)) return;
    const { n } = one("SELECT COUNT(*) AS n FROM (SELECT user_id,body,created FROM messages WHERE channel_id=?1 ORDER BY id DESC LIMIT 30) WHERE user_id=?2 AND body=?3 AND created>?4", ch.id, user, body, Date.now() - 60000);
    if (isSpam(body, n)) no("That message looks like spam, so it wasn't sent.");
  }

  function join(sid, user) {
    if (one("SELECT 1 AS yes FROM bans WHERE server_id=?1 AND user_id=?2", sid, user)) no("You're banned from that server.");
    if (!rows("INSERT OR IGNORE INTO members(server_id,user_id) VALUES(?1,?2) RETURNING user_id", sid, user).length) return { server: sid };
    for (const c of rows("SELECT id FROM channels WHERE server_id=?1", sid)) markRead(user, c.id);
    syncServer(sid);
    return { server: sid };
  }
  function removeMember(sid, user, why) {
    run("DELETE FROM member_roles WHERE server_id=?1 AND user_id=?2", sid, user);
    run("DELETE FROM members WHERE server_id=?1 AND user_id=?2", sid, user);
    emit([user], { ev: "server.gone", id: sid, why });
    syncServer(sid);
  }
  /** The server a role belongs to, if this person may change it. */
  function role(id, user) {
    const r = one("SELECT server_id FROM roles WHERE id=?1", id) ?? no("That role no longer exists.");
    need(r.server_id, user, 4);
    return r.server_id;
  }
  function channelRole(d, sid) {
    if (d.role == null) return null;
    return one("SELECT id FROM roles WHERE id=?1 AND server_id=?2", d.role, sid) ? d.role : no("That role no longer exists.");
  }

  const category = (value) => loose(value, "The category", 40).replace(/\s+/g, " ");

  const ROLES = [{ name: "Admin", color: "#c2410c", perms: GIVABLE }, { name: "VIP", color: "#0f766e", perms: 0 }];
  const CHANNELS = [{ name: "general", kind: "text" }, { name: "memes", kind: "text" }, { name: "Lounge", kind: "voice" }];
  /** Adds roles and channels, except ones that were already there. A channel's role is a place in the list of roles. */
  function addLayout(sid, roles, channels) {
    const oldRoles = new Map(rows("SELECT id,name FROM roles WHERE server_id=?1", sid).map((r) => [r.name, r.id]));
    const label = (name, kind, group) => JSON.stringify([name, kind, group]);
    const oldChannels = new Set(rows("SELECT name,kind,category FROM channels WHERE server_id=?1", sid).map((ch) => label(ch.name, ch.kind, ch.category)));
    const ids = roles.map((r) => {
      const name = text(r, "name", "A role name", 30);
      return oldRoles.get(name) ?? insert("INSERT INTO roles(server_id,name,color,perms) VALUES(?1,?2,?3,?4) RETURNING id", sid, name, color(r), r.perms & GIVABLE);
    });
    for (const ch of channels) {
      const kind = ch.kind === "voice" ? "voice" : "text", name = channelName(ch, kind), group = category(ch.category);
      // A private channel must never turn public because its role went missing.
      const only = ch.role == null ? null : ids[ch.role] ?? no("That server couldn't be copied. Try again.");
      if (!oldChannels.has(label(name, kind, group))) run("INSERT INTO channels(server_id,name,kind,role_id,category) VALUES(?1,?2,?3,?4,?5)", sid, name, kind, only, group);
    }
  }
  /** Clears what a new server starts with, but only what nobody has used. */
  function dropStarters(sid) {
    for (const { name, kind } of CHANNELS) {
      for (const { id } of rows("SELECT id FROM channels WHERE server_id=?1 AND name=?2 AND kind=?3 AND category='' AND role_id IS NULL AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.channel_id=channels.id)", sid, name, kind)) {
        if (!voice.has(id)) dropChannel(id);
      }
    }
    for (const r of ROLES) run("DELETE FROM roles WHERE server_id=?1 AND name=?2 AND color=?3 AND NOT EXISTS(SELECT 1 FROM member_roles mr WHERE mr.role_id=roles.id) AND NOT EXISTS(SELECT 1 FROM channels c WHERE c.role_id=roles.id)", sid, r.name, r.color);
  }
  function layoutFrom(d) {
    const list = (value, max) => (value === undefined ? [] : Array.isArray(value) && value.length <= max && value.every((x) => x && typeof x === "object") ? value : no("That server is too big to copy."));
    return [list(d.roles, 251), list(d.channels, 500)];
  }

  /** Makes a server owned by this person. */
  function makeServer(c, d, roles, channels) {
    if (!allow(`create:${c.user}`, 10, 3600000)) no("You've made a lot of servers. Try again in an hour.");
    const sid = insert("INSERT INTO servers(name,owner_id,public,invite,created) VALUES(?1,?2,?3,?4,?5) RETURNING id", text(d, "name", "The server name", 50), c.user, Boolean(d.public), code(16), Date.now());
    run("INSERT INTO members(server_id,user_id) VALUES(?1,?2)", sid, c.user);
    addLayout(sid, roles, channels);
    return sid;
  }

  const ops = {
    "server.create"(c, d) {
      const sid = makeServer(c, d, ROLES, CHANNELS);
      syncServer(sid);
      return { server: sid };
    },
    /** A new server laid out like one on Discord. The page reads Discord and sends the plan. */
    "server.copy"(c, d) {
      const [roles, channels] = layoutFrom(d);
      const sid = makeServer(c, { name: d.name }, roles.length ? roles : ROLES, channels.length ? channels : CHANNELS);
      run("UPDATE servers SET description=?2,icon=?3 WHERE id=?1", sid, loose(d.description, "The description", 200), usePicture(d.icon, c.user));
      syncServer(sid);
      return { server: sid };
    },
    /** Brings a Discord server's channels and roles into a server that already exists. */
    "server.fill"(c, d) {
      need(d.server, c.user, OWNER);
      if (!allow(`create:${c.user}`, 10, 3600000)) no("You've copied a lot of servers. Try again in an hour.");
      const [roles, channels] = layoutFrom(d);
      if (!channels.length) no("That template has no channels to copy.");
      dropStarters(d.server);
      addLayout(d.server, roles, channels);
      if (one("SELECT COUNT(*) AS n FROM channels WHERE server_id=?1", d.server).n > 500) no("That would be more than 500 channels.");
      syncServer(d.server);
      return { server: d.server };
    },
    "server.join": (c, d) => join((one("SELECT id FROM servers WHERE invite=?1", text(d, "invite", "The invite", 200)) ?? no("That invite doesn't work. Ask for a new one.")).id, c.user),
    "server.join_public": (c, d) => join((one("SELECT id FROM servers WHERE id=?1 AND public=1", d.server) ?? no("That server isn't public any more.")).id, c.user),
    "server.browse": (c, d) => rows("SELECT s.id,s.name,s.description,s.icon,s.banner,(SELECT COUNT(*) FROM members m WHERE m.server_id=s.id) AS people FROM servers s WHERE s.public=1 AND instr(lower(s.name||' '||s.description),lower(?1))>0 ORDER BY people DESC,s.id LIMIT 50", String(d.q ?? "").trim()),
    "server.update"(c, d) {
      need(d.server, c.user, 1);
      const old = one("SELECT icon,banner FROM servers WHERE id=?1", d.server);
      run("UPDATE servers SET name=?2,description=?3,public=?4,antispam=?5,icon=?6,banner=?7 WHERE id=?1", d.server, text(d, "name", "The server name", 50), loose(d.description, "The description", 200), Boolean(d.public), Boolean(d.antispam),
        d.icon === undefined ? old.icon : usePicture(d.icon, c.user, old.icon), d.banner === undefined ? old.banner : bannerColor(d.banner));
      syncServer(d.server);
    },
    "server.new_invite"(c, d) {
      need(d.server, c.user, 1);
      const invite = code(16);
      run("UPDATE servers SET invite=?2 WHERE id=?1", d.server, invite);
      syncServer(d.server);
      return { invite };
    },
    "server.leave"(c, d) {
      if (perms(d.server, c.user) & OWNER) no("You own this server. Delete it instead.");
      removeMember(d.server, c.user, "");
    },
    "server.delete"(c, d) {
      need(d.server, c.user, OWNER);
      for (const ch of rows("SELECT id FROM channels WHERE server_id=?1", d.server)) dropChannel(ch.id);
      dropFile(one("SELECT icon FROM servers WHERE id=?1", d.server).icon);
      const members = rows("SELECT user_id FROM members WHERE server_id=?1", d.server).map((m) => m.user_id);
      for (const table of ["member_roles", "members", "bans", "roles"]) run(`DELETE FROM ${table} WHERE server_id=?1`, d.server);
      run("DELETE FROM servers WHERE id=?1", d.server);
      emit(members, { ev: "server.gone", id: d.server, why: "The server was deleted." });
      voiceAudit();
    },
    "channel.create"(c, d) {
      need(d.server, c.user, 2);
      const kind = d.kind === "voice" ? "voice" : "text";
      if (one("SELECT COUNT(*) AS n FROM channels WHERE server_id=?1", d.server).n >= 100) no("A server can have up to 100 channels.");
      const id = insert("INSERT INTO channels(server_id,name,kind,role_id,category) VALUES(?1,?2,?3,?4,?5) RETURNING id", d.server, channelName(d, kind), kind, channelRole(d, d.server), category(d.category));
      syncServer(d.server);
      return { channel: id };
    },
    "channel.update"(c, d) {
      const ch = channel(d.channel, c.user);
      need(ch.server_id, c.user, 2);
      run("UPDATE channels SET name=?2,role_id=?3,category=?4 WHERE id=?1", ch.id, channelName(d, ch.kind), channelRole(d, ch.server_id), d.category === undefined ? ch.category : category(d.category));
      syncServer(ch.server_id);
    },
    "channel.delete"(c, d) {
      const ch = channel(d.channel, c.user);
      need(ch.server_id, c.user, 2);
      dropChannel(ch.id);
      syncServer(ch.server_id);
    },
    "role.create"(c, d) {
      need(d.server, c.user, 4);
      run("INSERT INTO roles(server_id,name,color,perms) VALUES(?1,?2,?3,?4)", d.server, text(d, "name", "The role name", 30), color(d), d.perms & GIVABLE);
      syncServer(d.server);
    },
    "role.update"(c, d) {
      const sid = role(d.role, c.user);
      run("UPDATE roles SET name=?2,color=?3,perms=?4 WHERE id=?1", d.role, text(d, "name", "The role name", 30), color(d), d.perms & GIVABLE);
      syncServer(sid);
    },
    "role.delete"(c, d) {
      const sid = role(d.role, c.user);
      const used = one("SELECT name FROM channels WHERE role_id=?1", d.role);
      if (used) no(`${used.name} is limited to this role. Change that channel first.`);
      run("DELETE FROM member_roles WHERE role_id=?1", d.role);
      run("DELETE FROM roles WHERE id=?1", d.role);
      syncServer(sid);
    },
    "role.set"(c, d) {
      const sid = role(d.role, c.user);
      perms(sid, d.user); // they have to be in the server
      if (d.on) run("INSERT OR IGNORE INTO member_roles(server_id,user_id,role_id) VALUES(?1,?2,?3)", sid, d.user, d.role);
      else run("DELETE FROM member_roles WHERE user_id=?1 AND role_id=?2", d.user, d.role);
      syncServer(sid);
    },
    "member.mute"(c, d) {
      moderate(d.server, c.user, 16, d.user);
      run("UPDATE members SET muted_until=?3 WHERE server_id=?1 AND user_id=?2", d.server, d.user, d.minutes > 0 ? Date.now() + Math.min(d.minutes, 40320) * 60000 : 0);
      syncServer(d.server);
    },
    "member.kick"(c, d) {
      moderate(d.server, c.user, 32, d.user);
      removeMember(d.server, d.user, "You were kicked from the server.");
    },
    "member.ban"(c, d) {
      moderate(d.server, c.user, 64, d.user);
      run("INSERT OR IGNORE INTO bans(server_id,user_id) VALUES(?1,?2)", d.server, d.user);
      removeMember(d.server, d.user, "You were banned from the server.");
    },
    "ban.list"(c, d) { need(d.server, c.user, 64); return rows("SELECT u.id,u.name,u.display,u.avatar FROM bans b JOIN users u ON u.id=b.user_id WHERE b.server_id=?1 ORDER BY u.name", d.server); },
    "ban.remove"(c, d) { need(d.server, c.user, 64); run("DELETE FROM bans WHERE server_id=?1 AND user_id=?2", d.server, d.user); },
    "msg.history"(c, d) {
      const ch = channel(d.channel, c.user);
      return rows(`${MESSAGES} WHERE m.channel_id=?1 AND m.id<?2 ORDER BY m.id DESC LIMIT 50`, ch.id, d.before ?? Number.MAX_SAFE_INTEGER).reverse();
    },
    "msg.send"(c, d) {
      const ch = channel(d.channel, c.user);
      if (ch.kind === "voice") no("Voice channels don't take text messages.");
      canTalk(ch, c.user);
      const body = d.image ? loose(d.body, "The message", 2000) : text(d, "body", "The message", 2000);
      if (!allow(`msg:${c.user}`, 8, 5000)) no("You're sending messages too fast. Wait a few seconds.");
      checkSpam(ch, c.user, body);
      const id = post(ch, c.user, body, { image: usePicture(d.image, c.user) });
      markRead(c.user, ch.id);
      return { id };
    },
    "msg.edit"(c, d) {
      const m = one(MESSAGE, d.id) ?? no("That message is already gone.");
      const ch = channel(m.channel_id, c.user);
      if (m.user_id !== c.user || m.kind) no("You can only edit your own messages.");
      canTalk(ch, c.user);
      const body = m.image ? loose(d.body, "The message", 2000) : text(d, "body", "The message", 2000);
      checkSpam(ch, c.user, body);
      run("UPDATE messages SET body=?2,edited=1 WHERE id=?1", d.id, body);
      announce(ch, d.id);
    },
    "msg.delete"(c, d) {
      const m = one(MESSAGE, d.id) ?? no("That message is already gone.");
      const ch = channel(m.channel_id, c.user);
      if (m.kind) no("Call history can't be deleted.");
      if (m.user_id !== c.user) {
        if (ch.server_id === null) no("You can only delete your own messages here.");
        need(ch.server_id, c.user, 8);
      }
      run("DELETE FROM messages WHERE id=?1", d.id);
      dropFile(m.image);
      emit(audience(ch), { ev: "msg.gone", channel: ch.id, id: d.id });
    },
    read(c, d) { markRead(c.user, channel(d.channel, c.user).id); },
    typing(c, d) {
      const ch = channel(d.channel, c.user);
      canTalk(ch, c.user);
      emit(audience(ch).filter((u) => u !== c.user), { ev: "typing", channel: ch.id, user: c.user, name: c.name });
    },
    "profile.get"(c, d) {
      const seen = d.user === c.user || circle(d.user).includes(c.user) || friendsOf(c.user).some((f) => f.id === d.user);
      return (seen && one(PROFILE, d.user)) || no("You can't see that profile.");
    },
    "profile.update"(c, d) {
      if (!allow(`profile:${c.user}`, 20, 600000)) no("You've changed your profile a lot. Wait ten minutes and try again.");
      const old = one(PROFILE, c.user);
      const line = (value, label, max) => loose(value, label, max).replace(/\s+/g, " ");
      run("UPDATE users SET display=?2,status=?3,bio=?4,banner=?5,avatar=?6 WHERE id=?1", c.user,
        line(d.display, "Your display name", 32), line(d.status, "Your status", 60), loose(d.bio, "Your bio", 190), bannerColor(d.banner), usePicture(d.avatar, c.user, old.avatar));
      const profile = one(PROFILE, c.user);
      emit([...circle(c.user), c.user], { ev: "profile", user: { id: c.user, name: profile.name, display: profile.display, avatar: profile.avatar, status: profile.status } });
      emit([c.user], { ev: "me", me: profile });
    },
    "friend.add"(c, d) {
      const wanted = text(d, "name", "The username", 24);
      if (!allow(`friend:${c.user}`, 30, 600000)) no("You've tried a lot of usernames. Wait ten minutes and try again.");
      const { id, name } = one("SELECT id,name FROM users WHERE name=?1", wanted) ?? no(`User "${wanted}" doesn't exist. Check the spelling.`);
      if (id === c.user) no("You can't add yourself.");
      if (one("SELECT 1 AS yes FROM blocks WHERE (user_id=?1 AND blocked_id=?2) OR (user_id=?2 AND blocked_id=?1)", c.user, id)) no(`You can't add ${name}.`);
      const pair = one("SELECT from_id,accepted FROM friends WHERE (from_id=?1 AND to_id=?2) OR (from_id=?2 AND to_id=?1)", c.user, id);
      if (pair?.accepted) no(`You're already friends with ${name}.`);
      if (pair?.from_id === c.user) no(`You've already sent ${name} a request.`);
      if (pair) run("UPDATE friends SET accepted=1 WHERE from_id=?1 AND to_id=?2", id, c.user);
      else run("INSERT INTO friends(from_id,to_id) VALUES(?1,?2)", c.user, id);
      syncFriends(c.user, id);
      return { name, accepted: Boolean(pair) };
    },
    "friend.accept"(c, d) {
      if (!rows("UPDATE friends SET accepted=1 WHERE from_id=?1 AND to_id=?2 RETURNING from_id", d.user, c.user).length) no("That request was cancelled.");
      syncFriends(c.user, d.user);
    },
    "friend.remove"(c, d) { unfriend(c.user, d.user); },
    "dm.open"(c, d) {
      const people = [c.user];
      if (!Array.isArray(d.names) || d.names.length > 20) no("A group can have up to 10 people.");
      for (const name of d.names.map(String)) {
        const { id } = one("SELECT id FROM users WHERE name=?1", name.trim()) ?? no(`User "${name.trim()}" doesn't exist. Check the spelling.`);
        if (one("SELECT 1 AS yes FROM blocks WHERE (user_id=?1 AND blocked_id=?2) OR (user_id=?2 AND blocked_id=?1)", c.user, id)) no(`You can't message ${name}.`);
        if (!people.includes(id)) people.push(id);
        if (people.length > 10) no("A group can have up to 10 people.");
      }
      if (people.length < 2) no("Enter the username of someone else.");
      const existing = people.length === 2 && one("SELECT c.id FROM channels c JOIN dm_members a ON a.channel_id=c.id AND a.user_id=?1 JOIN dm_members b ON b.channel_id=c.id AND b.user_id=?2 WHERE c.kind='dm' AND c.name=''", ...people);
      if (existing) return { channel: existing.id };
      if (!allow(`dm:${c.user}`, 20, 3600000)) no("You've started a lot of conversations. Try again later.");
      const id = insert("INSERT INTO channels(name,kind) VALUES(?1,'dm') RETURNING id", people.length === 2 ? "" : "group");
      for (const person of people) run("INSERT INTO dm_members(channel_id,user_id) VALUES(?1,?2)", id, person);
      syncDm(id);
      return { channel: id };
    },
    "dm.add"(c, d) {
      const ch = channel(d.channel, c.user);
      if (ch.kind !== "dm" || !ch.name) no("You can only add people to groups.");
      const wanted = text(d, "name", "The username", 24);
      const { id, name } = one("SELECT id,name FROM users WHERE name=?1", wanted) ?? no(`User "${wanted}" doesn't exist. Check the spelling.`);
      if (one("SELECT 1 AS yes FROM blocks WHERE (user_id=?1 AND blocked_id=?2) OR (user_id=?2 AND blocked_id=?1)", c.user, id)) no(`You can't add ${name}.`);
      const people = audience(ch);
      if (people.includes(id)) no(`${name} is already in this group.`);
      if (people.length >= 10) no("A group can have up to 10 people.");
      if (!allow(`dm:${c.user}`, 20, 3600000)) no("You've started a lot of conversations. Try again later.");
      run("INSERT INTO dm_members(channel_id,user_id) VALUES(?1,?2)", ch.id, id);
      markRead(id, ch.id);
      syncDm(ch.id);
      return { name };
    },
    "dm.leave"(c, d) {
      const ch = channel(d.channel, c.user);
      if (ch.kind !== "dm" || !ch.name) no("You can only leave group conversations.");
      run("DELETE FROM dm_members WHERE channel_id=?1 AND user_id=?2", ch.id, c.user);
      if (!audience(ch).length) dropChannel(ch.id);
      emit([c.user], { ev: "dm.gone", id: ch.id });
      syncDm(ch.id);
      voiceAudit();
    },
    block(c, d) {
      if (d.user === c.user) no("You can't block that account.");
      run(d.on ? "INSERT OR IGNORE INTO blocks(user_id,blocked_id) SELECT ?1,id FROM users WHERE id=?2" : "DELETE FROM blocks WHERE user_id=?1 AND blocked_id=?2", c.user, d.user);
      if (d.on) unfriend(c.user, d.user);
      voiceAudit();
      emit([c.user], { ev: "blocked", user: d.user, on: Boolean(d.on) });
    },
    "voice.join"(c, d) {
      const ch = channel(d.channel, c.user);
      if (ch.kind === "text") no("That's a text channel.");
      canTalk(ch, c.user);
      for (const s of [...voice.values()].flat().filter((x) => x.user === c.user)) {
        voiceDrop(s.conn);
        if (s.conn !== c.id) conns.get(s.conn)?.send({ ev: "voice.removed" });
      }
      const room = voice.get(ch.id) || [];
      if (room.length >= 10) no("This room is full (10 people).");
      const peers = room.map((s) => s.conn);
      room.push({ conn: c.id, user: c.user, name: c.name, muted: Boolean(d.muted), video: false, since: Date.now() });
      voice.set(ch.id, room);
      voicePush(ch.id);
      if (ch.server_id === null && !peers.length) { post(ch, c.user, "", { kind: "call" }); markRead(c.user, ch.id); }
      return { peers };
    },
    "voice.leave"(c) { voiceDrop(c.id); },
    "voice.state"(c, d) {
      const id = roomOf(c.id);
      if (id === undefined) return;
      Object.assign(voice.get(id).find((s) => s.conn === c.id), { muted: Boolean(d.muted), video: Boolean(d.video) });
      voicePush(id);
    },
    "voice.signal"(c, d) {
      const id = roomOf(c.id);
      if (id !== undefined && id === roomOf(d.to)) conns.get(d.to).send({ ev: "signal", from: c.id, data: d.data });
    },
  };

  // ---- connections ---------------------------------------------------------

  function addConn(id, user, name, write) {
    const c = { id, user, name, write };
    c.send = (event) => deliver(c, event);
    conns.set(id, c);
    return c;
  }

  function connect(user, write) {
    const first = !online(user.id);
    const c = addConn(nextConn++, user.id, user.name, write);
    c.send({
      ev: "ready", conn: c.id, me: user,
      servers: rows("SELECT server_id FROM members WHERE user_id=?1 ORDER BY server_id", c.user).map((m) => serverFor(m.server_id, c.user, serverBase(m.server_id))),
      dms: rows("SELECT channel_id FROM dm_members WHERE user_id=?1", c.user).map((m) => dmFor(m.channel_id, c.user)),
      friends: friendsOf(c.user),
      blocked: rows("SELECT blocked_id FROM blocks WHERE user_id=?1", c.user).map((b) => b.blocked_id),
      ice: STUN,
    });
    if (first) presence(c.user, true);
    return c;
  }

  function disconnect(c) {
    if (!conns.delete(c.id)) return;
    voiceDrop(c.id);
    if (!online(c.user)) presence(c.user, false);
  }

  /** What to remember about a connection while Chatty sleeps. */
  function save(c) {
    const room = roomOf(c.id);
    const seat = room === undefined ? null : voice.get(room).find((s) => s.conn === c.id);
    return { id: c.id, user: c.user, name: c.name, room: room ?? null, seat };
  }

  /** Brings a connection back after Chatty wakes up. */
  function restore({ id, user, name, room, seat }, write) {
    if (seat) voice.set(room, [...(voice.get(room) || []), seat].sort((a, b) => a.since - b.since));
    return addConn(id, user, name, write);
  }

  const NUMBERS = ["server", "channel", "role", "user", "id", "before", "to", "minutes", "perms"];

  function message(c, raw) {
    if (raw === "ping") return c.write("pong");
    let re = 0, op, reply;
    outbox = [];
    try {
      const data = JSON.parse(raw);
      ({ re, op } = data);
      const d = data.d ?? {};
      if (!Object.hasOwn(ops, op)) no("Unknown request. Reload the page.");
      for (const key of NUMBERS) if (d[key] != null && !Number.isSafeInteger(d[key])) no("Bad request. Reload the page.");
      reply = { re, ok: transact(() => ops[op](c, d)) ?? true };
    } catch (error) {
      outbox = [];
      if (!(error instanceof Oops)) console.error(op, error);
      reply = { re, error: error instanceof Oops ? error.message : "Something went wrong on the server. Try again." };
    }
    const events = outbox;
    outbox = null;
    c.send(reply);
    for (const [to, event] of events) to.send(event);
  }

  /** Passes call sound to people in the same call whose direct link is closed. */
  function relaySound(c, message) {
    const count = message.byteLength && new DataView(message).getUint8(0);
    const start = 1 + count * 8;
    if (!count || count > 9 || message.byteLength < start || message.byteLength > start + 1500) return;
    const second = Math.floor(Date.now() / 1000);
    if (c.second !== second) { c.second = second; c.pieces = 0; }
    if (++c.pieces > 40) return;
    const room = voice.get(roomOf(c.id));
    if (!room) return;
    const out = new Uint8Array(8 + message.byteLength - start);
    new DataView(out.buffer).setFloat64(0, c.id);
    out.set(new Uint8Array(message, start), 8);
    const view = new DataView(message);
    for (let i = 0; i < count; i++) {
      const to = view.getFloat64(1 + i * 8);
      if (to !== c.id && room.some((s) => s.conn === to)) conns.get(to)?.write(out.buffer);
    }
  }

  // ---- accounts ------------------------------------------------------------

  const fingerprint = (token) => createHash("sha256").update(token).digest("hex");
  const tokenOf = (request) => /(?:^|; *)chatty=([^;]+)/.exec(request.headers.get("cookie") || "")?.[1] ?? "";
  const json = (status, body, headers = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

  function userOf(request) {
    const token = tokenOf(request);
    return token && one("SELECT u.id,u.name,u.display,u.avatar,u.status,u.banner,u.bio,u.created FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?1 AND s.expires>?2", fingerprint(token), Date.now());
  }

  /** Other websites must not be able to act as someone who is logged in here. */
  function sameSite(request) {
    const origin = request.headers.get("origin");
    return Boolean(origin) && URL.canParse(origin) && new URL(origin).host === new URL(request.url).host;
  }

  function cookie(request, token, seconds) {
    const secure = request.url.startsWith("https:") ? "; Secure" : "";
    return { "set-cookie": `chatty=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${seconds}${secure}` };
  }

  function startSession(request, user) {
    const token = randomBytes(32).toString("hex");
    run("DELETE FROM sessions WHERE expires<?1", Date.now());
    run("INSERT INTO sessions(token,user_id,expires) VALUES(?1,?2,?3)", fingerprint(token), user, Date.now() + SESSION_DAYS * 86400000);
    return json(200, { ok: true }, cookie(request, token, SESSION_DAYS * 86400));
  }

  /** Pictures are only shown to people who are logged in. */
  function picture(request, id) {
    const found = userOf(request) && one("SELECT type,data FROM files WHERE id=?1", id);
    if (!found) return json(404, { error: "Not found." });
    return new Response(found.data, { headers: {
      "content-type": found.type, "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
    } });
  }

  async function upload(request) {
    const user = userOf(request);
    if (!user) return json(401, { error: "Log in again to send pictures." });
    if (!allow(`upload:${user.id}`, 30, 600000)) return json(429, { error: "You've sent a lot of pictures. Wait ten minutes and try again." });
    const tooBig = () => json(413, { error: "That picture is too big. Use one under 1.5 MB." });
    if (Number(request.headers.get("content-length")) > MAX_PICTURE) return tooBig();
    const data = await request.arrayBuffer();
    if (data.byteLength > MAX_PICTURE) return tooBig();
    const type = pictureType(data);
    if (!type) return json(400, { error: "Chatty can send PNG, JPEG, GIF and WebP pictures." });
    run("DELETE FROM files WHERE used=0 AND created<?1", Date.now() - 86400000);
    if (size() > MAX_DATABASE) return json(507, { error: "Chatty is out of space for pictures." });
    const query = new URL(request.url).searchParams;
    const side = (key) => Math.min(Math.max(Math.round(Number(query.get(key))) || 1, 1), 10000);
    const id = randomBytes(16).toString("hex");
    run("INSERT INTO files(id,user_id,type,w,h,created,data) VALUES(?1,?2,?3,?4,?5,?6,?7)", id, user.id, type, side("w"), side("h"), Date.now(), data);
    return json(200, { id });
  }

  /** How browsers can reach each other in a call. The relay helps when a network blocks direct calls. */
  async function callServers(request) {
    const user = userOf(request);
    if (!user) return json(401, { error: "Not signed in." });
    if (!allow(`ice:${user.id}`, 30, 600000)) return json(429, { error: "Too many calls. Wait a few minutes." });
    return json(200, { ice: (await relay().catch((error) => { console.error("relay", error); })) ?? STUN });
  }

  async function api(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/me") {
      const user = userOf(request);
      return user ? json(200, user) : json(401, { error: "Not signed in." });
    }
    if (request.method === "GET" && path.startsWith("/files/")) return picture(request, path.slice(7));
    if (request.method !== "POST" || !["/api/register", "/api/login", "/api/logout", "/api/upload", "/api/ice"].includes(path)) return json(404, { error: "Not found." });
    if (!sameSite(request)) return json(403, { error: "Wrong origin." });
    if (path === "/api/upload") return upload(request);
    if (path === "/api/ice") return callServers(request);
    if (path === "/api/logout") {
      run("DELETE FROM sessions WHERE token=?1", fingerprint(tokenOf(request)));
      return json(200, { ok: true }, cookie(request, "", 0));
    }

    const body = await request.json().catch(() => null);
    const name = String(body?.name ?? "").trim();
    const password = String(body?.password ?? "");
    const creating = path === "/api/register";
    if (creating && !/^[A-Za-z0-9_.-]{2,24}$/.test(name)) return json(400, { error: "Usernames are 2 to 24 letters, numbers, dots, dashes or underscores." });
    if (creating && (password.length < 8 || password.length > 128)) return json(400, { error: "Use a password with 8 to 128 characters." });
    if (name.length > 24 || password.length > 128) return json(401, { error: "Wrong username or password." });
    const address = request.headers.get("cf-connecting-ip") ?? "local";
    if (!allow(`ip:${address}`, 30, 600000) || !allow(`name:${name.toLowerCase()}`, 10, 600000)) {
      return json(429, { error: "Too many tries. Wait ten minutes and try again." });
    }

    if (creating) {
      const salt = randomBytes(16).toString("hex");
      const added = one("INSERT OR IGNORE INTO users(name,pass,created) VALUES(?1,?2,?3) RETURNING id", name, `${salt}:${scryptSync(password, salt, 32).toString("hex")}`, Date.now());
      return added ? startSession(request, added.id) : json(409, { error: "That username is taken." });
    }
    const found = one("SELECT id,pass FROM users WHERE name=?1", name);
    const [salt, hash] = (found?.pass ?? "").split(":");
    if (!found || !timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(hash, "hex"))) return json(401, { error: "Wrong username or password." });
    return startSession(request, found.id);
  }

  return { api, userOf, sameSite, connect, disconnect, message, relaySound, save, restore };
}
