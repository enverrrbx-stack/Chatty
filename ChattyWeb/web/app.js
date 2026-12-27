"use strict";
// The browser side of Chatty. Browsers only allow live connections, the
// microphone and the camera through JavaScript, so this file connects the HTML
// to the server and to other people's browsers during calls.

const $ = (id) => document.getElementById(id);

// Names, pictures and statuses of everyone this page has heard about, so one
// change shows up everywhere at once.
const known = new Map();
function learn(people) {
  for (const p of people) {
    if (p.display === undefined) continue;
    const { name, display, avatar } = p;
    known.set(p.id, { ...known.get(p.id), name, display, avatar, ...(p.status !== undefined && { status: p.status }) });
  }
}
/** The name to show for someone: their display name, or else their username. */
const called = (p) => known.get(p.id)?.display || known.get(p.id)?.name || p.name;
const statusOf = (p) => known.get(p.id)?.status || "";

/** Builds an element. Text is always inserted as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "key") el.$key = value;
    else if (key === "fresh") el.$fresh = value;
    else if (key.startsWith("on")) {
      (el.$on ??= {})[key.slice(2)] = value;
      el.addEventListener(key.slice(2), relayEvent);
    }
    else if (key === "class") el.className = value;
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat(Infinity).filter((c) => typeof c === "string" || c instanceof Node));
  return el;
}

// Handlers are looked up when the event happens, so patch() can swap them.
function relayEvent(event) { return this.$on[event.type]?.call(this, event); }

/**
 * Like replaceChildren, but keeps the elements that are already there and only
 * changes what differs. That lets them animate, and never swallows a click.
 * Give items in a list a "key", so each one is followed when the order changes.
 */
function patch(parent, nodes, slide = false) {
  const olds = [...parent.childNodes];
  const fresh = nodes.flat(Infinity).filter((n) => n instanceof Node || (typeof n === "string" && n))
    .map((n) => typeof n === "string" ? document.createTextNode(n) : n);
  const staying = new Set(fresh);
  const keyed = new Map(), loose = [];
  for (const o of olds) if (!staying.has(o)) o.$key !== undefined ? keyed.set(o.$key, o) : loose.push(o);
  const was = slide && !calm.matches ? new Map(olds.filter((o) => o.$key !== undefined).map((o) => [o, o.offsetTop])) : null;

  const final = fresh.map((n) => {
    if (n.parentNode === parent) return n;
    let o;
    if (n.$key !== undefined) { o = keyed.get(n.$key); keyed.delete(n.$key); }
    else { const i = loose.findIndex((x) => alike(x, n)); if (i >= 0) [o] = loose.splice(i, 1); }
    if (!o || !alike(o, n)) return n;
    morph(o, n);
    return o;
  });
  const kept = new Set(final);
  for (const o of olds) if (!kept.has(o)) o.remove();
  final.forEach((n, i) => { if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] ?? null); });

  if (was) for (const n of final) {
    const by = was.has(n) ? was.get(n) - n.offsetTop : 0;
    if (by) n.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 380, easing: EASE });
  }
}
const kindOf = (el) => el.getAttribute?.("class")?.split(" ")[0] ?? "";
const alike = (a, b) => a.nodeName === b.nodeName && !a.$fresh && !b.$fresh && kindOf(a) === kindOf(b)
  && Object.keys(a.$on ?? {}).join() === Object.keys(b.$on ?? {}).join();
function morph(o, n) {
  if (o.$keep) return;
  if (o.nodeType === Node.TEXT_NODE) { if (o.data !== n.data) o.data = n.data; return; }
  for (const { name } of [...o.attributes]) if (!n.hasAttribute(name)) o.removeAttribute(name);
  for (const { name, value } of n.attributes) if (o.getAttribute(name) !== value) name === "style" ? o.style.cssText = value : o.setAttribute(name, value);
  o.$on = n.$on;
  patch(o, [...n.childNodes]);
}

// ---- motion ----------------------------------------------------------------
// Most movement is in style.css. These are the parts that need measuring.

const EASE = "cubic-bezier(.22, 1, .36, 1)";
const calm = matchMedia("(prefers-reduced-motion: reduce)");

/** Lets something settle into place after its contents changed. */
function settle(el, x = 0, y = 10) {
  if (calm.matches || document.hidden) return;
  el.animate([{ opacity: 0, transform: `translate(${x}px, ${y}px)` }, { opacity: 1, transform: "none" }], { duration: 380, easing: EASE });
}

const glider = (box) => box.$glider ?? "";

/** Moves the highlight behind the chosen item, sliding if it was already showing. */
function glide(box, chosen) {
  let glider = box.$glider;
  if (!glider) { glider = box.$glider = h("i", { class: "glider", "aria-hidden": "true" }); glider.$keep = true; }
  if (glider.parentNode !== box) box.prepend(glider);
  if (!chosen?.offsetWidth) { glider.classList.remove("on"); return; }
  let x = 0, y = 0;
  for (let el = chosen; el && el !== box; el = el.offsetParent) { x += el.offsetLeft; y += el.offsetTop; }
  const jump = !glider.classList.contains("on");
  if (jump) glider.style.transition = "none";
  glider.style.transform = `translate(${x}px, ${y}px)`;
  glider.style.width = `${chosen.offsetWidth}px`;
  glider.style.height = `${chosen.offsetHeight}px`;
  glider.classList.add("on");
  if (jump) { glider.offsetWidth; glider.style.transition = ""; }
}

let gliding = 0; // while the messages are scrolling by themselves
function toBottom(smooth) {
  const log = $("log");
  const move = smooth && !calm.matches && !document.hidden;
  if (move) gliding = Date.now() + 700;
  log.scrollTo({ top: log.scrollHeight, behavior: move ? "smooth" : "instant" });
}

function icon(name) {
  const space = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(space, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS(space, "use"));
  svg.firstChild.setAttribute("href", `#i-${name}`);
  return svg;
}

const iconButton = (name, label, onclick, extra = {}) =>
  h("button", { type: "button", class: "icon-button", title: label, "aria-label": label, onclick, ...extra }, icon(name));

// What a role can allow. Keep in step with the permission bits in worker/chat.js.
// Roles (4), deleting others' messages (8), muting (16), kicking (32) and
// banning (64) belong to the server's owner alone.
const PERMS = [[1, "Manage server"], [2, "Manage channels"]];
const OWNER = 128;

let me = null;
let myConn = 0;
let ice = [];
let servers = new Map();
let dms = new Map();
let blocked = new Set();
let friends = [];            // { id, name, online, state: "friend" | "in" | "out" }
let friendTab = "online";
let view = null;             // id of the server being shown, or null for direct messages
let current = null;          // id of the open channel
let messages = [];           // messages in the open channel
let hasOlder = false;
let editing = null;          // id of the message being edited
// On narrow screens the people list slides over the chat instead of beside it.
const narrow = matchMedia("(max-width: 1000px)");
let showPeople = !narrow.matches;
const drafts = new Map();
const lastIn = new Map();    // server id -> the channel last open there

// ---- sign in ---------------------------------------------------------------

let creating = false;

function setAuthMode(create) {
  creating = create;
  const form = $("auth-form");
  const invited = location.pathname.startsWith("/invite/");
  $("auth-title").textContent = create ? "Create an account" : "Welcome back";
  $("auth-text").textContent = invited
    ? "You've been invited to a server. Sign up or log in to join it."
    : create ? "Pick a username your friends will recognize." : "Log in to talk with your friends.";
  $("auth-submit").textContent = create ? "Sign up" : "Log in";
  $("auth-ask").textContent = create ? "Already have an account?" : "Need an account?";
  $("auth-switch").textContent = create ? "Log in" : "Sign up";
  $("auth-hint").hidden = $("auth-again").hidden = !create;
  form.again.required = create;
  form.password.autocomplete = create ? "new-password" : "current-password";
  $("auth-error").textContent = "";
}

$("auth-switch").onclick = () => { setAuthMode(!creating); settle($("auth-title"), creating ? 16 : -16, 0); settle($("auth-text"), creating ? 24 : -24, 0); };
$("auth-form").onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  $("auth-error").textContent = "";
  if (creating && form.password.value !== form.again.value) {
    $("auth-error").textContent = "The two passwords don't match.";
    return form.again.focus();
  }
  $("auth-submit").disabled = true;
  try {
    const response = await fetch(creating ? "/api/register" : "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: form.name.value, password: form.password.value }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    form.reset();
    await start();
  } catch (error) {
    $("auth-error").textContent = error instanceof TypeError
      ? "Can't reach Chatty. Check your connection and try again." : error.message;
  } finally {
    $("auth-submit").disabled = false;
  }
};

$("sign-out").onclick = async () => {
  await fetch("/api/logout", { method: "POST" });
  location.href = "/";
};

// ---- live connection -------------------------------------------------------

let socket = null;
let nextRequest = 1;
let retryDelay = 500;
const waiting = new Map();

const NO_SERVER = "Chatty's server isn't answering. Trying again…";

async function start() {
  let response;
  try {
    response = await fetch("/api/me");
  } catch {
    return retry();
  }
  if (response.status === 401) {
    $("app").hidden = true;
    $("auth").hidden = false;
    if ($("auth-error").textContent === NO_SERVER) $("auth-error").textContent = "";
    return;
  }
  if (!response.ok) return retry();
  socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) receiveSound(event.data);
    else if (event.data !== "pong") receive(JSON.parse(event.data));
  };
  socket.onclose = () => {
    for (const { reject } of waiting.values()) reject(new Error("The connection dropped. Try again."));
    waiting.clear();
    if (call) endCall("The connection dropped, so you left the call.");
    retry();
  };
}

function retry() {
  $("offline").hidden = false;
  if ($("app").hidden) {
    $("auth").hidden = false;
    $("auth-error").textContent = NO_SERVER;
  }
  setTimeout(start, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 10000);
}

// Hosts close connections that go quiet, so say something now and then.
setInterval(() => { if (socket?.readyState === WebSocket.OPEN) socket.send("ping"); }, 30000);

/** Sends a request and resolves with the server's reply. */
function ask(op, d = {}) {
  return new Promise((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return reject(new Error("You're offline. Wait for Chatty to reconnect."));
    }
    const re = nextRequest++;
    waiting.set(re, { resolve, reject });
    socket.send(JSON.stringify({ re, op, d }));
  });
}

/** Like ask, but shows any problem in a toast. */
const attempt = (op, d) => ask(op, d).catch((error) => { toast(error.message); });

function receive(data) {
  if (data.re !== undefined) {
    const request = waiting.get(data.re);
    waiting.delete(data.re);
    if (request) data.error ? request.reject(new Error(data.error)) : request.resolve(data.ok);
    return;
  }
  handlers[data.ev]?.(data);
}

const handlers = {
  ready(data) {
    me = data.me;
    learn([me, ...data.friends, ...data.dms.flatMap((d) => d.members), ...data.servers.flatMap((x) => x.members)]);
    myConn = data.conn;
    ice = data.ice;
    servers = new Map(data.servers.map((s) => [s.id, s]));
    dms = new Map(data.dms.map((d) => [d.id, d]));
    blocked = new Set(data.blocked);
    friends = data.friends;
    if (!friends.length) friendTab = "add";
    retryDelay = 500;
    $("offline").hidden = true;
    $("auth").hidden = true;
    $("app").hidden = false;
    const remembered = current ?? Number(localStorage.getItem("channel"));
    open(find(remembered) ? remembered : null, false);
    useInviteFromLink();
  },
  server({ server }) {
    learn(server.members);
    servers.set(server.id, server);
    if (current && !find(current)) view === server.id ? show(server.id) : open(null);
    render();
    if ($("d-server").open && settingsFor === server.id) drawRoles();
    if (settingsSaved === server.id) redrawSettings();
    if ($("d-member").open && memberShown?.server === server.id) drawMember();
    arrive();
  },
  "server.gone"({ id, why }) {
    const server = servers.get(id);
    servers.delete(id);
    if (view === id) view = null;
    if (why && server) toast(`${server.name}: ${why}`);
    if (settingsFor === id) $("d-server").close();
    if (memberShown?.server === id) $("d-member").close();
    if (current && !find(current)) open(null);
    render();
  },
  dm({ dm }) { learn(dm.members); dms.set(dm.id, dm); render(); arrive(); },
  "dm.gone"({ id }) {
    dms.delete(id);
    if (current === id) open(null);
    render();
  },
  friends(data) {
    const before = new Map(friends.map((f) => [f.id, f.state]));
    friends = data.friends;
    learn(friends);
    for (const f of friends) {
      if (f.state === "in" && !before.has(f.id)) toast(`${called(f)} sent you a friend request.`);
      if (f.state === "friend" && before.get(f.id) === "out") toast(`${called(f)} accepted your friend request.`);
    }
    render();
    if ($("d-member").open) drawMember();
  },
  profile({ user }) {
    learn([user]);
    render();
    if (current) drawMessages();
    if ($("d-member").open && memberShown?.user === user.id) memberDialog(user.id, memberShown.server);
  },
  me(data) { me = data.me; },
  blocked({ user, on }) { on ? blocked.add(user) : blocked.delete(user); render(); },
  presence({ user, online }) {
    for (const place of [...servers.values(), ...dms.values()]) {
      for (const m of place.members) if (m.id === user) m.online = online;
    }
    for (const f of friends) if (f.id === user && f.state === "friend") f.online = online;
    render();
  },
  msg({ msg, mentions }) {
    learn([{ ...msg, id: msg.user_id }]);
    const place = find(msg.channel_id);
    if (!place) return;
    const isNew = msg.id > place.channel.last_id;
    if (isNew) place.channel.last_id = msg.id;
    if (msg.channel_id === current) {
      const at = messages.findIndex((m) => m.id === msg.id);
      if (at >= 0) messages[at] = Object.assign(msg, { arrived: messages[at].arrived });
      else if (isNew) messages.push(Object.assign(msg, { arrived: true }));
      typing.delete(msg.user_id);
      drawTyping();
      drawMessages();
      if (isNew) markRead();
    } else if (isNew && msg.user_id === me.id) {
      place.channel.read_id = msg.id;
    }
    if (mentions.includes(me.id) && (msg.channel_id !== current || document.hidden)) place.channel.mentions++;
    renderTop();
    renderRail();
    renderTree();
  },
  "msg.gone"({ channel, id }) {
    if (channel !== current) return;
    messages = messages.filter((m) => m.id !== id);
    const row = [...$("log").children].find((el) => el.$key === id);
    if (!row || calm.matches || document.hidden) return drawMessages();
    row.style.overflow = "clip";
    const height = `${row.offsetHeight}px`;
    row.animate([{ opacity: 1, height }, { opacity: 0, height, transform: "translateX(-12px)", offset: 0.5 }, { opacity: 0, height: 0, margin: 0, padding: 0 }], { duration: 320, easing: EASE });
    setTimeout(drawMessages, 310); // a timer, since animations stop while the window is covered
  },
  typing({ channel, user }) {
    if (channel !== current) return;
    typing.set(user, Date.now() + 5000);
    drawTyping();
  },
  voice({ channel, users }) {
    const place = find(channel);
    if (!place) return;
    const started = !place.channel.voice.length && users.length;
    place.channel.voice = users;
    if (started && place.dm && users[0].id !== me.id) toast(`${called(users[0])} started a call.`);
    if (call?.channel === channel) {
      syncPeers(users);
      for (const u of users) call.ringing.delete(u.id);
    }
    render();
  },
  "voice.removed"() { if (call) endCall("You were removed from the call."); },
  signal({ from, data }) { onSignal(from, data); },
};

/** Finds a channel by id, along with the server or conversation it belongs to. */
function find(id) {
  if (!id) return null;
  if (dms.has(id)) return { channel: dms.get(id), dm: dms.get(id) };
  for (const server of servers.values()) {
    const channel = server.channels.find((c) => c.id === id);
    if (channel) return { channel, server };
  }
  return null;
}

const dmName = (dm) => dm.members.filter((m) => m.id !== me.id).map(called).join(", ") || "Just you";
const placeName = ({ channel, dm }) => dm ? dmName(dm) : channel.kind === "text" ? `#${channel.name}` : channel.name;

// ---- drawing ---------------------------------------------------------------

function render() {
  renderRail();
  renderTree();
  renderTop();
  renderFriends();
  renderPeople();
  renderStage();
  renderCallBar();
}

/** The color that stands for someone who has no picture. */
const toneOf = (id) => `hsl(${(id * 67) % 360} 46% 44%)`;

/** Someone's round picture, or their initials, with an optional online dot. */
function face(p, online) {
  const avatar = known.get(p.id)?.avatar;
  const el = h("span", { class: "face", "aria-hidden": "true" },
    avatar ? h("img", { src: `/files/${avatar}`, alt: "" }) : h("span", {}, [...called(p)].slice(0, 2).join("").toUpperCase()),
    online !== undefined && h("i", { class: `dot${online ? " on" : ""}` }));
  if (!avatar) el.firstChild.style.backgroundColor = toneOf(p.id);
  return el;
}
/** A server's picture, or the first letters of its name. */
const serverFace = (x) => x.icon ? h("img", { src: `/files/${x.icon}`, alt: "" }) : x.name.split(/\s+/).map((w) => [...w][0]).join("").slice(0, 3);
/** Paints a banner in a color that gets lighter towards the bottom. */
function banner(color, fallback = "#4a4d57") {
  const el = h("div", { class: "banner" });
  el.style.setProperty("--banner", color || fallback);
  return el;
}
function groupFace() {
  return h("span", { class: "face group", "aria-hidden": "true" }, h("span", {}, icon("people")));
}

const isUnread = (c) => c.kind !== "voice" && c.last_id > c.read_id && c.id !== current;

const mentionsIn = (channels) => channels.reduce((sum, c) => sum + (c.id === current && !document.hidden ? 0 : c.mentions), 0);

const requestsIn = () => friends.filter((f) => f.state === "in").length;

// The column of round buttons on the far left.
function renderRail() {
  const item = (key, label, selected, unread, onclick, content, count = 0, extra = "") => h("button", {
    key,
    class: `server${extra}`, title: label, "aria-label": count ? `${label}, ${count} new` : unread ? `${label}, unread messages` : label,
    "aria-current": String(selected), onclick,
  }, content, unread && h("i", { class: "unread-pill" }), count > 0 && h("span", { class: "number" }, count > 99 ? "99+" : String(count)));
  const chats = [...dms.values()];
  patch($("rail"), [
    item("home", "Direct messages", view === null, chats.some(isUnread), () => show(null), h("img", { src: "/icon-256.png", alt: "" }), requestsIn() + mentionsIn(chats), " pictured"),
    h("hr"),
    ...[...servers.values()].map((x) => item(x.id, x.name, view === x.id, x.channels.some(isUnread), () => show(x.id), serverFace(x), mentionsIn(x.channels), x.icon ? " pictured" : "")),
    item("add", "Add a server", false, false, () => openDialog("d-add"), icon("plus"), 0, " extra"),
    item("browse", "Browse public servers", false, false, browse, icon("compass"), 0, " extra")]);
}

/** Switches the channel column to a server, or to direct messages. */
function show(sid) {
  view = sid;
  const server = servers.get(sid);
  const id = server && (server.channels.find((c) => c.id === lastIn.get(sid)) ?? server.channels.find((c) => c.kind === "text"))?.id;
  open(id ?? null, false, true);
}

function heading(title, label, onclick) {
  return h("div", { class: "heading" }, h("h2", {}, title), onclick && iconButton("plus", label, onclick));
}

/** The names of a server's categories, in the order they were made. */
const categoriesOf = (server) => [...new Set([...server.channels].sort((a, b) => a.id - b.id).map((c) => c.category).filter(Boolean))];

let treeOf; // which server the channel column last showed
function renderTree() {
  drawTree();
  const tree = $("tree"), moved = treeOf !== view;
  if (moved) tree.$glider?.classList.remove("on");
  glide(tree, tree.querySelector('[aria-current="true"]'));
  if (moved && treeOf !== undefined) settle(tree, -14, 0);
  treeOf = view;
}
function drawTree() {
  const server = servers.get(view);
  if (!server) {
    patch($("panel-top"), [h("button", { class: "find", onclick: () => openDialog("d-dm") }, icon("search"), h("span", {}, "Find or start a conversation"))]);
    const list = [...dms.values()].sort((a, b) => b.last_id - a.last_id);
    const waiting = requestsIn();
    patch($("tree"), [glider($("tree")),
      h("button", { key: "friends", class: "chat nav", "aria-current": String(!current), onclick: () => open(null) },
        icon("friend"), h("span", { class: "two" }, "Friends"), waiting > 0 && h("span", { class: "number" }, String(waiting))),
      h("hr"),
      heading("Direct messages", "New message", () => openDialog("d-dm")),
      ...list.map((d) => {
        const other = d.members.find((m) => m.id !== me.id);
        const note = d.voice.length ? "In call" : d.group ? `${d.members.length} ${d.members.length === 1 ? "member" : "members"}` : statusOf(other);
        const count = mentionsIn([d]);
        return h("button", {
          key: d.id, class: `chat${isUnread(d) ? " unread" : ""}`, "aria-current": String(d.id === current), onclick: () => open(d.id),
        }, d.group ? groupFace() : face(other, other.online),
        h("span", { class: "two" }, h("span", {}, dmName(d)), note && h("small", { class: d.voice.length ? "live" : "" }, note)),
        count ? h("span", { class: "number", "aria-label": `${count} new` }, String(count)) : isUnread(d) && h("i", { class: "badge", role: "img", "aria-label": "Unread messages" }));
      }),
      list.length ? "" : h("p", { class: "empty" }, "No conversations yet. Start one with a friend's username.")], true);
    return;
  }

  patch($("panel-top"), [h("button", { class: "server-name", "aria-haspopup": "menu", "aria-expanded": String(!$("server-menu").hidden), onclick: toggleServerMenu }, h("span", {}, server.name), icon("down"))]);
  const manage = server.perms & 2;
  const row = (c) => [
    h("div", { key: c.id, class: "channel-row" },
      h("button", {
        class: `channel${isUnread(c) ? " unread" : ""}`, "aria-current": String(c.id === current), onclick: () => open(c.id),
      }, icon(c.role_id ? "lock" : c.kind === "text" ? "hash" : "speaker"), h("span", {}, c.name)),
      mentionsIn([c]) > 0 && h("span", { class: "number" }, String(mentionsIn([c]))),
      manage && iconButton("gear", `Edit ${c.name}`, () => channelDialog(server, c))),
    c.kind === "voice" && c.voice.map((v) => h("div", { key: `v${v.conn}`, class: "in-voice" }, face(v), h("span", {}, called(v)),
      v.video && icon("camera"), v.muted && icon("mic-off"))),
  ];
  const groups = categoriesOf(server);
  const loose = (kind, title, label) => {
    const list = server.channels.filter((c) => c.kind === kind && !c.category);
    return groups.length && !list.length ? [] : [heading(title, label, manage ? () => channelDialog(server, null, kind) : null), list.map(row)];
  };
  patch($("tree"), [glider($("tree")),
    loose("text", "Text channels", "New text channel"), loose("voice", "Voice channels", "New voice channel"),
    groups.map((name) => [heading(name, `New channel in ${name}`, manage ? () => channelDialog(server, null, "text", name) : null), server.channels.filter((c) => c.category === name).map(row)])], true);
}

function renderTop() {
  const place = find(current);
  const server = servers.get(view);
  const title = !place ? server?.name ?? "Friends" : place.dm ? dmName(place.dm) : place.channel.name;
  if ($("room-name").textContent !== title) { $("room-name").textContent = title; settle($("room-name"), -8, 0); }
  patch($("room-icon"), [!place ? icon(server ? "chat" : "friend") : place.dm ? place.dm.group ? icon("people") : icon("chat")
    : icon(place.channel.role_id ? "lock" : place.channel.kind === "text" ? "hash" : "speaker")]);
  const count = mentionsIn([...dms.values(), ...[...servers.values()].flatMap((x) => x.channels)]);
  document.title = `${count ? `(${count}) ` : ""}${place ? `${placeName(place)} · ` : ""}Chatty`;
  const actions = [];
  if (place) {
    if (place.dm && call?.channel !== current) {
      actions.push(iconButton("phone", place.channel.voice.length ? "Join call" : "Start call", () => joinCall(current),
        place.channel.voice.length ? { class: "icon-button live", key: "phone" } : { key: "phone" }));
    }
    if (place.dm) actions.push(iconButton("add-person", place.dm.group ? "Add someone to this group" : "Start a group", () => addPeople(place.dm), { key: "add" }));
    if (place.dm?.group) {
      actions.push(iconButton("exit", "Leave group", async () => {
        if (await confirmBox("Leave this group?", "You'll need someone to start a new group to get back in.", "Leave group")) attempt("dm.leave", { channel: current });
      }, { key: "exit" }));
    }
    actions.push(iconButton("people", showPeople ? "Hide people" : "Show people", () => { showPeople = !showPeople; render(); }, { key: "people", "aria-pressed": String(showPeople) }));
  }
  if (!place && !server) actions.push(iconButton("plus", "New group or message", () => openDialog("d-dm")));
  patch($("room-actions"), actions);

  const canType = place && (place.dm || place.channel.kind === "text");
  $("composer").hidden = $("typing").hidden = !canType;
  $("log").hidden = place ? !canType : !server;
  if (canType) $("draft").placeholder = `Message ${placeName(place)}`;
}

// The page shown when no conversation is open: friends, requests and adding people.
function renderFriends() {
  const home = !current && !servers.has(view);
  $("friends").hidden = $("friend-tabs").hidden = $("active").hidden = !home;
  if (!home) return;
  const waiting = requestsIn();
  $("pending-count").hidden = !waiting;
  $("pending-count").textContent = waiting;
  for (const tab of $("friend-tabs").children) tab.setAttribute("aria-pressed", String(tab.dataset.tab === friendTab));

  glide($("friend-tabs"), $("friend-tabs").querySelector('[aria-pressed="true"]:not(.primary)'));

  const adding = friendTab === "add";
  $("friend-form").hidden = !adding;
  const pending = friendTab === "pending";
  const all = friends.filter((f) => pending ? f.state !== "friend" : f.state === "friend" && (friendTab === "all" || f.online));
  $("friend-search").hidden = adding || !all.length;
  if (adding) {
    patch($("friend-list"), [h("div", { class: "elsewhere" },
      h("h2", {}, "Meet people in a server"),
      h("p", {}, "Make a server for your friends, or join a public one."),
      h("div", { class: "row" },
        h("button", { onclick: () => openDialog("d-add") }, "Add a server"),
        h("button", { onclick: browse }, "Browse public servers")))]);
  } else {
    const query = $("friend-query").value.trim().toLowerCase();
    const shown = all.filter((f) => `${f.name} ${called(f)}`.toLowerCase().includes(query));
    const title = { online: "Online", all: "All friends", pending: "Pending" }[friendTab];
    const empty = all.length ? "No one matches that search."
      : pending ? "There are no friend requests waiting."
      : friendTab === "all" || !friends.some((f) => f.state === "friend") ? "You haven't added any friends yet."
      : "None of your friends are online right now.";
    patch($("friend-list"), [
      all.length ? h("h2", {}, `${title} — ${shown.length}`) : "",
      ...shown.map(friendRow),
      shown.length ? "" : h("div", { class: "nobody" }, icon("bubble"), h("p", {}, empty),
        !all.length && !pending && h("button", { class: "primary", onclick: () => setFriendTab("add") }, "Add friend"))], true);
  }

  // Friends who are in a voice room or call that you can also see.
  const rooms = [...[...servers.values()].flatMap((s) => s.channels), ...dms.values()].filter((c) => c.voice.length);
  const active = friends.filter((f) => f.state === "friend").flatMap((f) => {
    const room = rooms.find((c) => c.voice.some((v) => v.id === f.id));
    return room ? [{ f, room, place: find(room.id) }] : [];
  });
  patch($("active-list"), [...active.map(({ f, room, place }) => h("button", { key: f.id, class: "card", onclick: () => open(room.id, false) },
    face(f, f.online),
    h("span", { class: "two" }, h("span", {}, called(f)), h("small", {}, place.dm ? "In a call" : `In ${room.name}, ${place.server.name}`)),
    icon("speaker"))),
  active.length ? "" : h("p", { class: "hint" }, "It's quiet for now. When a friend joins a voice channel you can see, they'll show up here.")], true);
}

function friendRow(f) {
  const note = f.state === "in" ? "Wants to be your friend" : f.state === "out" ? "Request sent" : statusOf(f) || (f.online ? "Online" : "Offline");
  const about = [face(f, f.state === "friend" ? f.online : undefined),
    h("span", { class: "two" }, h("span", {}, called(f), called(f) !== f.name && h("small", { class: "aka" }, f.name)), h("small", {}, note))];
  const remove = () => attempt("friend.remove", { user: f.id });
  return h("div", { key: f.id, class: "friend" },
    f.state === "friend" ? h("button", { class: "friend-main", onclick: () => startChat(f.name) }, about) : h("div", { class: "friend-main" }, about),
    f.state === "friend" ? [iconButton("chat", `Message ${f.name}`, () => startChat(f.name)), iconButton("dots", `More about ${f.name}`, () => memberDialog(f.id))]
      : f.state === "in" ? [iconButton("check", `Accept ${f.name}`, () => attempt("friend.accept", { user: f.id }), { class: "icon-button on" }), iconButton("cross", `Decline ${f.name}`, remove, { class: "icon-button off" })]
      : iconButton("cross", `Cancel request to ${f.name}`, remove));
}

async function startChat(name) {
  const made = await attempt("dm.open", { names: [name] });
  if (made) enterChat(made.channel);
}

function setFriendTab(tab) {
  friendTab = tab;
  $("friend-query").value = "";
  showResult("");
  renderFriends();
  settle($(tab === "add" ? "friend-form" : "friend-list"));
  if (tab === "add") $("friend-name").focus();
}
$("friend-tabs").onclick = (event) => {
  const tab = event.target.closest("[data-tab]");
  if (tab) setFriendTab(tab.dataset.tab);
};
$("friend-query").oninput = renderFriends;

function showResult(text, good) {
  $("friend-result").textContent = text;
  $("friend-result").className = good ? "good" : "error";
  $("friend-form").classList.toggle("wrong", Boolean(text) && !good);
}
$("friend-name").oninput = () => showResult("");
$("friend-form").onsubmit = async (event) => {
  event.preventDefault();
  try {
    const { name, accepted } = await ask("friend.add", { name: $("friend-name").value });
    $("friend-name").value = "";
    showResult(accepted ? `You and ${name} are now friends.` : `Friend request sent to ${name}.`, true);
  } catch (error) {
    showResult(error.message);
  }
};

function renderPeople() {
  const place = find(current);
  $("people").hidden = !place || !showPeople;
  drawScrim();
  if (!place || !showPeople) return;
  const { server } = place;
  const list = server ? server.members : place.dm.members;
  const topRole = (m) => server?.roles.find((r) => m.roles.includes(r.id));
  const person = (m) => {
    const role = topRole(m);
    const notes = [];
    if (statusOf(m)) notes.push(statusOf(m));
    if (m.muted_until > Date.now()) notes.push("Muted");
    if (blocked.has(m.id)) notes.push("Blocked");
    return h("button", { key: m.id, class: `person${m.online ? "" : " off"}`, onclick: () => memberDialog(m.id, server?.id) },
      face(m, m.online),
      h("span", { class: "two" }, h("span", {}, role && roleDot(role), called(m), server?.owner_id === m.id && h("span", { class: "crown", title: "Server owner" }, icon("crown"))), notes.length > 0 && h("small", {}, notes.join(", "))));
  };
  const section = (title, items) => items.length ? [h("h2", {}, `${title} — ${items.length}`), ...items.map(person)] : [];
  const parts = narrow.matches ? [h("button", { onclick: closeDrawers }, "Close")] : [];
  if (!server) parts.push(...section("Members", list), h("button", { class: "invite", onclick: () => addPeople(place.dm) }, icon("add-person"), place.dm.group ? "Invite to group" : "Start a group"));
  else {
    const online = list.filter((m) => m.online);
    for (const r of server.roles) parts.push(...section(r.name, online.filter((m) => topRole(m) === r)));
    parts.push(...section("Online", online.filter((m) => !topRole(m))), ...section("Offline", list.filter((m) => !m.online)));
  }
  patch($("people"), parts, true);
}

function roleDot(role) {
  const dot = h("i", { class: "role-dot" });
  dot.style.background = role.color;
  return dot;
}

// ---- opening a channel -----------------------------------------------------

function closeDrawers() {
  $("side").classList.remove("open");
  if (narrow.matches) showPeople = false;
  renderTop();
  renderPeople();
}
$("show-side").onclick = () => { $("side").classList.add("open"); drawScrim(); };
$("scrim").onclick = closeDrawers;
narrow.onchange = () => { if (me) { showPeople = !narrow.matches; closeDrawers(); } };
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
  if (!$("server-menu").hidden) { $("server-menu").hidden = true; renderTree(); $("panel-top").firstChild.focus(); }
  else if (!$("emoji").hidden) { $("emoji").hidden = true; $("draft").focus(); }
  else if (!$("scrim").hidden) closeDrawers();
});
function drawScrim() {
  $("scrim").hidden = !($("side").classList.contains("open") || (narrow.matches && !$("people").hidden));
}

/** Opens a channel. Voice is only joined on a click, never when a page loads. */
async function open(id, joinVoice = true, keepMenu = false) {
  if (current) drafts.set(current, $("draft").value);
  const place = find(id);
  current = place ? id : null;
  if (place) {
    view = place.server?.id ?? null;
    if (place.server) lastIn.set(view, id);
  }
  messages = [];
  editing = null;
  hasOlder = false;
  typing.clear();
  drawTyping();
  $("emoji").hidden = $("mentions").hidden = $("server-menu").hidden = true;
  attach(null);
  if (!keepMenu) closeDrawers();
  $("draft").value = drafts.get(current) || "";
  render();
  fitDraft();
  if (!place) {
    settle($("friends"));
    localStorage.removeItem("channel");
    return drawWelcome();
  }
  localStorage.setItem("channel", id);
  $("log").replaceChildren();
  if (place.server && place.channel.kind === "voice") {
    if (joinVoice && call?.channel !== id) joinCall(id);
    return;
  }
  try {
    const page = await ask("msg.history", { channel: id });
    if (current !== id) return;
    const newest = page.at(-1)?.id ?? 0;
    learn(page.map((m) => ({ ...m, id: m.user_id })));
    messages = [...page, ...messages.filter((m) => m.id > newest)];
    hasOlder = page.length === 50;
    drawMessages(true);
    settle($("log"), 0, 14);
    markRead();
    if (matchMedia("(hover: hover)").matches && !document.querySelector("dialog[open]")) $("draft").focus();
  } catch (error) {
    toast(error.message);
  }
}

function markRead() {
  const place = find(current);
  if (!place || document.hidden || (place.channel.read_id >= place.channel.last_id && !place.channel.mentions)) return;
  place.channel.read_id = place.channel.last_id;
  place.channel.mentions = 0;
  ask("read", { channel: current }).catch(() => {});
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && me) { markRead(); renderTop(); renderRail(); renderTree(); } });

function drawWelcome() {
  if (!servers.has(view)) return; // the friends page is showing instead
  $("log").replaceChildren(h("div", { class: "welcome" }, icon("bubble"),
    h("h2", {}, "No text channels here yet"),
    h("p", {}, "Someone who manages channels can add one.")));
}

// ---- messages --------------------------------------------------------------

/** Turns **bold**, *italic*, `code`, links and @mentions into elements. */
function format(text, place) {
  const people = place?.server?.members ?? place?.dm?.members ?? [];
  const out = [];
  const pattern = /`([^`\n]+)`|\*\*([^\n]+?)\*\*|\*([^*\n]+)\*|(https?:\/\/[^\s<>"]+)|(?<![\w@])@([\w.-]{2,24})/g;
  let from = 0;
  for (const m of text.matchAll(pattern)) {
    let person = null, tag = m[5];
    if (tag && tag !== "everyone") {
      const match = () => people.find((p) => p.name.toLowerCase() === tag.toLowerCase());
      person = match();
      if (!person) { tag = tag.replace(/[.-]+$/, ""); person = match(); }
      if (!person) continue;
    }
    out.push(text.slice(from, m.index));
    from = m.index + m[0].length;
    if (tag) {
      from = m.index + 1 + tag.length;
      out.push(person ? h("button", { class: "mention", onclick: () => memberDialog(person.id, place.server?.id) }, `@${called(person)}`) : h("span", { class: "mention" }, "@everyone"));
      continue;
    }
    if (m[1]) out.push(h("code", {}, m[1]));
    else if (m[2]) out.push(h("strong", {}, m[2]));
    else if (m[3]) out.push(h("em", {}, m[3]));
    else {
      const url = m[4].replace(/[.,;:!?)]+$/, "");
      from -= m[4].length - url.length;
      out.push(h("a", { href: url, target: "_blank", rel: "noopener noreferrer nofollow" }, url));
    }
  }
  out.push(text.slice(from));
  return out;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" });
const shortDay = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });
function when(date) {
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return clock.format(date);
  now.setDate(now.getDate() - 1);
  return date.toDateString() === now.toDateString() ? `Yesterday at ${clock.format(date)}` : `${shortDay.format(date)} ${clock.format(date)}`;
}
function lasted(seconds) {
  if (seconds < 45) return "a few seconds";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes < 2 ? "a minute" : `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours < 2 ? "an hour" : `${hours} hours`;
}
// Only emoji, and not many: show them large.
const onlyEmoji = (text) => text.length < 60 && /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\s]+$/u.test(text);

function drawMessages(toEnd = false) {
  const log = $("log");
  const place = find(current);
  if (!place) return;
  const atEnd = toEnd || Date.now() < gliding || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const editText = editing && log.querySelector(".edit textarea")?.value;
  const parts = [];
  if (hasOlder) parts.push(h("button", { key: "top", class: "older", onclick: loadOlder }, "Load older messages"));
  else parts.push(h("div", { key: "top", class: "start" }, icon("bubble"),
    h("h2", {}, placeName(place)),
    h("p", {}, place.dm ? "This is the start of your conversation. Messages aren't end-to-end encrypted." : "This is the start of the channel.")));

  let previous = null;
  for (const m of messages) {
    const date = new Date(m.created);
    const newDay = !previous || new Date(previous.created).toDateString() !== date.toDateString();
    if (newDay) parts.push(h("p", { key: `day ${date.toDateString()}`, class: "day" }, day.format(date)));
    const first = newDay || previous.kind || previous.user_id !== m.user_id || m.created - previous.created > 300000;
    parts.push(drawMessage(m, first, date, place, editText));
    previous = m;
  }
  const scroll = log.scrollTop;
  const last = messages.at(-1);
  const arrived = Boolean(last?.arrived && ![...log.children].some((el) => el.$key === last.id));
  patch(log, parts);
  if (atEnd) toBottom(!toEnd && (arrived || Date.now() < gliding));
  else log.scrollTop = scroll;
}

function drawMessage(m, first, date, place, editText) {
  const mine = m.user_id === me.id;
  const canDelete = mine || (place.server && place.server.perms & 8);
  const author = { id: m.user_id, name: m.name };
  const time = h("time", { datetime: date.toISOString() }, when(date));
  if (m.kind === "call") {
    return h("article", { key: m.id, class: `msg note${m.arrived ? " new" : ""}` }, icon("phone"), h("p", {}, h("b", {}, called(author)),
      m.body ? ` started a call that lasted ${lasted(Number(m.body))}. ` : " started a call. ", time));
  }
  const forMe = !mine && (new RegExp(`(?<![\\w@])@(${me.name.replace(/[.-]/g, "\\$&")}(?![\\w-])|everyone\\b)`, "i")).test(m.body);
  const row = h("article", { key: m.id, fresh: editing === m.id, class: `msg${first ? " first" : ""}${forMe ? " for-me" : ""}${m.arrived ? " new" : ""}` });
  if (first) {
    const member = place.server?.members.find((x) => x.id === m.user_id);
    const role = member && place.server.roles.find((r) => member.roles.includes(r.id));
    const profile = () => memberDialog(m.user_id, member && place.server.id);
    const name = h("button", { class: "name", onclick: profile }, called(author));
    if (role) name.style.color = `color-mix(in oklab, ${role.color} 60%, white)`;
    row.append(h("button", { class: "face-button", tabindex: "-1", "aria-label": `${called(author)}'s profile`, onclick: profile }, face(author)),
      h("div", { class: "who" }, name, time));
  }
  if (editing === m.id) {
    const box = h("textarea", { rows: 2, maxlength: "2000", "aria-label": "Edit message" });
    box.value = editText ?? m.body;
    const stop = () => { editing = null; drawMessages(); $("draft").focus(); };
    const save = async () => {
      try {
        await ask("msg.edit", { id: m.id, body: box.value });
        stop();
      } catch (error) { toast(error.message); }
    };
    box.onkeydown = (event) => {
      if (event.key === "Escape") stop();
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); save(); }
    };
    row.append(h("div", { class: "edit" }, box, h("div", { class: "row" },
      h("button", { class: "primary", onclick: save }, "Save"), h("button", { onclick: stop }, "Cancel"))));
    return row;
  }
  if (m.body || m.edited) row.append(h("div", { class: `body${onlyEmoji(m.body) ? " big" : ""}` }, format(m.body, place), m.edited ? h("span", { class: "edited" }, " (edited)") : ""));
  if (m.image) {
    const picture = h("img", { src: `/files/${m.image}`, alt: `Picture from ${called(author)}`, loading: "lazy" });
    const scale = Math.min(1, 480 / (m.w || 480), 340 / (m.h || 340));
    picture.width = Math.max(40, Math.round((m.w || 480) * scale));
    picture.height = Math.max(40, Math.round((m.h || 340) * scale));
    row.append(h("button", { class: "picture", title: "Open picture", onclick: () => {
      $("big-picture").src = picture.src;
      openDialog("d-picture");
    } }, picture));
  }
  if (mine || canDelete) {
    row.append(h("div", { class: "tools" },
      mine && iconButton("pencil", "Edit", () => { editing = m.id; drawMessages(); $("log").querySelector(".edit textarea")?.focus(); }),
      iconButton("trash", "Delete", async () => {
        if (await confirmBox("Delete this message?", "It will be removed for everyone.", "Delete message")) attempt("msg.delete", { id: m.id });
      })));
  }
  return row;
}

async function loadOlder(event) {
  const id = current;
  event.target.disabled = true;
  const page = await attempt("msg.history", { channel: id, before: messages[0]?.id });
  if (!page || current !== id) { event.target.disabled = false; return; }
  learn(page.map((m) => ({ ...m, id: m.user_id })));
  const log = $("log");
  const fromEnd = log.scrollHeight - log.scrollTop;
  messages = [...page, ...messages];
  hasOlder = page.length === 50;
  drawMessages();
  log.scrollTop = log.scrollHeight - fromEnd;
}

function fitDraft() {
  const box = $("draft");
  box.style.height = "auto";
  box.style.height = `${box.scrollHeight + 2}px`;
}
new ResizeObserver(() => {
  glide($("tree"), $("tree").querySelector('[aria-current="true"]'));
  glide($("friend-tabs"), $("friend-tabs").querySelector('[aria-pressed="true"]:not(.primary)'));
}).observe($("room"));
let draftWidth = 0;
new ResizeObserver(([box]) => {
  if (box.contentRect.width === draftWidth) return;
  draftWidth = box.contentRect.width;
  fitDraft();
}).observe($("draft"));

// The newest message stays in view while the space for messages changes size.
let following = true;
$("log").addEventListener("scroll", () => {
  const log = $("log");
  following = Date.now() < gliding || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
}, { passive: true });
new ResizeObserver(() => { if (following && Date.now() >= gliding) toBottom(false); }).observe($("log"));

let lastTyping = 0;
$("draft").oninput = () => {
  fitDraft();
  suggest();
  if ($("draft").value && Date.now() - lastTyping > 3000) {
    lastTyping = Date.now();
    ask("typing", { channel: current }).catch(() => {});
  }
};
$("draft").onkeydown = (event) => {
  if (!$("mentions").hidden && pickSuggestion(event)) return;
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
};
$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const channel = current;
  const body = $("draft").value;
  const picture = attached;
  if (sending || (!body.trim() && !picture)) return;
  $("draft").value = "";
  $("mentions").hidden = true;
  fitDraft();
  lastTyping = 0;
  try {
    let image;
    if (picture) {
      sending = true;
      $("composer").classList.add("busy");
      image = await upload(picture);
    }
    await ask("msg.send", { channel, body, image });
    if (attached === picture) attach(null);
    if (current === channel) toBottom(true);
  } catch (error) {
    toast(error.message);
    // Give the text back so nothing is lost.
    if (current === channel && !$("draft").value) { $("draft").value = body; fitDraft(); }
    else if (current !== channel) drafts.set(channel, body);
  } finally {
    sending = false;
    $("composer").classList.remove("busy");
  }
};

// ---- pictures --------------------------------------------------------------

/** Makes a picture small enough to send. Short GIFs are left alone so they keep moving. */
async function shrink(file, longest, square) {
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error("That file isn't a picture Chatty can open."); }
  const { width, height } = bitmap;
  if (file.type === "image/gif" && file.size < 1000000) return { blob: file, w: width, h: height };
  const side = Math.min(width, height);
  const [sw, sh] = square ? [side, side] : [width, height];
  const scale = Math.min(1, longest / Math.max(sw, sh));
  const canvas = h("canvas");
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  canvas.getContext("2d").drawImage(bitmap, (width - sw) / 2, (height - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  const save = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  let blob = await save("image/webp", 0.85);
  if (blob?.type !== "image/webp") blob = await save("image/jpeg", 0.85); // Safari
  if (!blob) throw new Error("That picture couldn't be read. Try another one.");
  return { blob, w: canvas.width, h: canvas.height };
}
async function upload({ blob, w, h: tall }) {
  let response;
  try { response = await fetch(`/api/upload?w=${w}&h=${tall}`, { method: "POST", body: blob }); } catch { throw new Error("The picture didn't upload. Check your connection and try again."); }
  const result = await response.json().catch(() => ({ error: "The picture didn't upload. Try again." }));
  if (!response.ok) throw new Error(result.error);
  return result.id;
}
/** Asks for a picture file. */
function choosePicture(then) {
  const input = h("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp" });
  input.onchange = () => { if (input.files[0]) then(input.files[0]); };
  input.click();
}

let attached = null; // the picture waiting to be sent
let sending = false;
function attach(picture) {
  if (attached) URL.revokeObjectURL(attached.url);
  attached = picture;
  if (picture) picture.url = URL.createObjectURL(picture.blob);
  $("attached").hidden = !picture;
  $("attached").replaceChildren(...(picture ? [h("img", { src: picture.url, alt: "Picture to send" }), iconButton("cross", "Remove picture", () => attach(null))] : []));
}
async function attachFile(file) {
  const channel = current;
  try {
    const picture = await shrink(file, 1600);
    if (current === channel) { attach(picture); $("draft").focus(); }
  } catch (error) { toast(error.message); }
}
$("attach").onclick = () => choosePicture(attachFile);
$("draft").onpaste = (event) => {
  const file = [...event.clipboardData.files].find((f) => f.type.startsWith("image/"));
  if (file) { event.preventDefault(); attachFile(file); }
};
$("room").ondragover = (event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); };
$("room").ondrop = (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  if (!$("composer").hidden) attachFile(event.dataTransfer.files[0]);
};

// ---- @mention suggestions --------------------------------------------------

let suggested = 0;
function suggest() {
  const box = $("draft"), place = find(current);
  const typed = /(?:^|[^\w@])@([\w.-]*)$/.exec(box.value.slice(0, box.selectionStart));
  const all = !typed || !place ? [] : (place.server?.members ?? place.dm.members).filter((p) => p.id !== me.id);
  const start = typed?.[1].toLowerCase();
  const found = all.filter((p) => p.name.toLowerCase().startsWith(start) || called(p).toLowerCase().includes(start)).slice(0, 6);
  if (typed && place?.server && place.server.perms & 1 && "everyone".startsWith(start)) found.push({ name: "everyone" });
  suggested = 0;
  $("mentions").hidden = !found.length;
  $("mentions").replaceChildren(...found.map((p, i) => h("button", {
    type: "button", role: "option", "aria-selected": String(!i), onmousedown: (event) => event.preventDefault(),
    onclick() {
      const end = box.selectionStart;
      box.setRangeText(`@${p.name} `, end - typed[1].length - 1, end, "end");
      $("mentions").hidden = true;
      box.focus();
      fitDraft();
    },
  }, p.id ? face(p, p.online) : icon("people"), h("span", {}, p.id ? called(p) : "@everyone"), h("small", {}, p.id ? p.name : "Notify the whole server"))));
}
/** Handles the keys that move through the suggestions. */
function pickSuggestion(event) {
  const options = [...$("mentions").children];
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    suggested = (suggested + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
    options.forEach((o, i) => o.setAttribute("aria-selected", String(i === suggested)));
  } else if ((event.key === "Enter" && !event.shiftKey && !event.isComposing) || event.key === "Tab") options[suggested].click();
  else if (event.key === "Escape") { $("mentions").hidden = true; event.stopPropagation(); }
  else return false;
  event.preventDefault();
  return true;
}
$("draft").onblur = () => { $("mentions").hidden = true; };

const EMOJI = [..."😀😂🤣😊😍😘😎🤔😅😭😡😱🥳😴🤯🙄👍👎👏🙏💪👋🤝👀🔥💯🎉🎮🎵⚽🍕☕💀👻🤖🐶🐱🐧🦆🌈⭐💙"];
$("emoji").append(...EMOJI.map((e) => h("button", {
  type: "button", "aria-label": e,
  onclick() {
    const box = $("draft");
    box.setRangeText(e, box.selectionStart, box.selectionEnd, "end");
    $("emoji").hidden = true;
    box.focus();
  },
}, e)));
$("emoji-button").onclick = () => { $("emoji").hidden = !$("emoji").hidden; };

const typing = new Map();
function drawTyping() {
  for (const [id, until] of typing) if (until < Date.now()) typing.delete(id);
  const names = [...typing.keys()].map((id) => called({ id, name: "Someone" }));
  const text = names.length === 1 ? `${names[0]} is typing`
    : names.length < 4 ? `${names.join(", ")} are typing` : "Several people are typing";
  patch($("typing"), names.length ? [h("span", { class: "dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), h("span", {}, text)] : []);
}
setInterval(drawTyping, 1000);

// ---- dialogs ---------------------------------------------------------------

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

function openDialog(id) {
  const dialog = $(id);
  closeDrawers();
  dialog.querySelectorAll(".error").forEach((e) => { e.textContent = ""; });
  dialog.querySelectorAll("form").forEach((f) => f.reset());
  if (!dialog.open) dialog.showModal();
  return dialog;
}
document.addEventListener("click", (event) => {
  if (event.target.matches("[data-close]")) event.target.closest("dialog").close();
});

function confirmBox(title, text, yes) {
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-yes").textContent = yes;
  const dialog = $("d-confirm");
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.querySelector("form").onsubmit = (event) => resolve(event.submitter?.value === "yes");
    dialog.oncancel = () => resolve(false); // the Escape key
  });
}

/** Connects a dialog form to an action, showing problems inside the form. */
function onForm(name, action) {
  const form = document.querySelector(`[data-do="${name}"]`);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const error = form.querySelector(".error");
    error.textContent = "";
    try {
      await action(form);
    } catch (problem) {
      error.textContent = problem.message;
    }
  };
}

const codeFrom = (text) => text.trim().split("/").filter(Boolean).pop() || "";

// A new server or chat may arrive just after the reply that names it, so this
// remembers where to go until it does.
let destination = null;
function goTo(lookUp) {
  destination = lookUp;
  arrive();
}
function arrive() {
  const id = destination?.();
  if (!id) return;
  destination = null;
  open(id);
}
const enterServer = (id) => goTo(() => servers.get(id)?.channels.find((c) => c.kind === "text")?.id);
const enterChat = (id) => goTo(() => dms.has(id) && id);

onForm("join", async (form) => {
  const { server } = await ask("server.join", { invite: codeFrom(form.invite.value) });
  $("d-add").close();
  enterServer(server);
});
onForm("create", async (form) => {
  const { server } = await ask("server.create", { name: form.name.value, public: form.public.checked });
  $("d-add").close();
  enterServer(server);
});
// ---- copying a server from Discord ------------------------------------------
// The page asks Discord itself, using only what Discord shows to anyone who has
// the links: an invite gives the name and picture, a template gives the rest.

async function fromDiscord(path, missing) {
  let reply;
  try {
    reply = await fetch(`https://discord.com/api/v10/${path}`, { credentials: "omit", signal: AbortSignal.timeout(12000) });
  } catch { throw new Error("Discord didn't answer. Check your connection and try again."); }
  if (reply.status === 404) throw new Error(missing);
  if (reply.status === 429) throw new Error("Discord is getting too many requests. Wait a minute and try again.");
  if (!reply.ok) throw new Error("Discord couldn't answer that. Try again in a minute.");
  return reply.json();
}
const TEMPLATE_LINK = /(?:discord\.new\/|discord(?:app)?\.com\/template\/)([\w-]+)/i;
function discordCode(value, kind) {
  const text = value.trim();
  if (kind === "invite" && TEMPLATE_LINK.test(text)) throw new Error("That's a template link. Paste an invite first, then the template link in the next step.");
  if (kind === "template" && /discord\.gg\/|\/invite\//i.test(text)) throw new Error("That's an invite. This box needs the template link, which starts with discord.new.");
  const found = kind === "template" ? TEMPLATE_LINK.exec(text)?.[1] : /(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)([\w-]+)/i.exec(text)?.[1];
  const code = found ?? text;
  if (!/^[\w-]{2,100}$/.test(code)) throw new Error(kind === "invite" ? "That doesn't look like a Discord invite. It should look like discord.gg/abc123." : "That doesn't look like a template link. It should look like discord.new/abc123.");
  return code;
}

/** Turns a Discord template into the roles and channels Chatty should make. */
function planFrom(guild) {
  const ADMIN = 8n, CHANNELS = 16n, SERVER = 32n, SEE = 1024n, JOIN = 1048576n;
  const cut = (value, max, fallback) => [...String(value ?? "").trim()].slice(0, max).join("").trim() || fallback;
  const bits = (value) => BigInt(value ?? 0);
  const everyone = guild.roles.find((r) => r.id === 0) ?? { id: 0, permissions: 0 };
  const ranked = guild.roles.filter((r) => r !== everyone).reverse(); // Discord lists the lowest first
  const roles = ranked.map((r) => {
    const p = bits(r.permissions);
    return {
      name: cut(r.name, 30, "Role"), color: r.color ? `#${r.color.toString(16).padStart(6, "0")}` : "#5b7a99",
      perms: p & ADMIN ? 3 : (p & SERVER ? 1 : 0) | (p & CHANNELS ? 2 : 0),
    };
  });
  /** Whether a role could use a channel on Discord. */
  const can = (channel, role, need) => {
    let p = bits(everyone.permissions) | bits(role.permissions);
    if (p & ADMIN) return true;
    for (const r of new Set([everyone, role])) {
      const rule = (channel.permission_overwrites ?? []).find((o) => o.id === r.id && Number(o.type) === 0);
      if (rule) p = (p & ~bits(rule.deny)) | bits(rule.allow);
    }
    return (p & need) === need;
  };
  const order = (a, b) => a.position - b.position || a.id - b.id;
  const groups = guild.channels.filter((c) => c.type === 4).sort(order);
  const KINDS = { 0: "text", 5: "text", 15: "text", 16: "text", 2: "voice", 13: "voice" };
  const usable = guild.channels.filter((c) => KINDS[c.type]).sort((a, b) => KINDS[a.type].localeCompare(KINDS[b.type]) || order(a, b));
  let hidden = -1;
  const channels = [null, ...groups].flatMap((group) => usable.filter((c) => (c.parent_id ?? null) === (group?.id ?? null)).map((c) => {
    const kind = KINDS[c.type], need = kind === "voice" ? SEE | JOIN : SEE;
    const made = { name: cut(c.name, 40, "channel"), kind, category: group ? cut(group.name, 40, "Channels") : "" };
    if (can(c, everyone, need)) return made;
    // Chatty limits a channel to one role, so use the lowest that could already get in.
    let role = ranked.findLastIndex((r) => can(c, r, need));
    if (role < 0) {
      if (hidden < 0) hidden = roles.push({ name: "Private", color: "#5b7a99", perms: 0 }) - 1;
      role = hidden;
    }
    return { ...made, role };
  }));
  return { roles, channels };
}

let copying = null; // the Discord server that was found, and its template
function resetCopy() {
  if (copying?.icon) URL.revokeObjectURL(copying.icon.url);
  copying = null;
  $("copy-found").hidden = $("copy-more").hidden = $("copy-less").hidden = true;
  $("copy-plan").replaceChildren();
  $("copy-go").textContent = "Find my server";
}
/** Opens the copy screen: for a new server, or to fill one that exists. */
function copyDialog(into = null) {
  openDialog("d-copy");
  resetCopy();
  $("copy-title").textContent = into ? `Bring channels into ${into.name}` : "Copy a Discord server";
  $("copy-invite").hidden = copyForm.invite.disabled = Boolean(into);
  if (!into) return copyForm.invite.focus();
  copying = { into: into.id };
  $("copy-more").hidden = false;
  $("copy-go").textContent = "Copy channels";
  copyForm.template.focus();
}
$("copy-open").onclick = () => { $("d-add").close(); copyDialog(); };

async function findDiscordServer(form) {
  const invite = form.invite.value;
  const { guild, approximate_member_count: people } = await fromDiscord(`invites/${discordCode(invite, "invite")}?with_counts=true`, "That Discord invite doesn't work. It may have expired, so make a new one and try again.");
  if (!guild) throw new Error("That invite is for a group chat, not a server.");
  let icon = null;
  if (/^\d+$/.test(guild.id) && /^(a_)?[0-9a-f]{32}$/.test(guild.icon ?? "")) {
    try {
      const reply = await fetch(`https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=256`, { credentials: "omit", signal: AbortSignal.timeout(12000) });
      if (reply.ok) { icon = await shrink(await reply.blob(), 256, true); icon.url = URL.createObjectURL(icon.blob); }
    } catch { /* it can still be copied without its picture */ }
  }
  if (form.invite.value !== invite) return; // changed while Discord was answering
  copying = { guild, icon };
  $("copy-found").replaceChildren(icon ? h("img", { src: icon.url, alt: "" }) : h("span", {}, serverFace({ name: guild.name })),
    h("div", {}, h("strong", {}, guild.name), h("small", {}, people ? `${people.toLocaleString()} ${people === 1 ? "member" : "members"} on Discord` : "On Discord")));
  $("copy-found").hidden = $("copy-more").hidden = $("copy-less").hidden = false;
  $("copy-go").textContent = "Copy server";
  settle($("copy-found"));
  settle($("copy-more"), 0, 16);
  form.template.focus();
}

async function readTemplate(form) {
  const link = form.template.value.trim(), mine = copying;
  if (mine.link === link) return;
  mine.plan = mine.link = null;
  $("copy-plan").replaceChildren();
  if (!link) return;
  const code = discordCode(link, "template");
  $("copy-plan").replaceChildren(h("p", { class: "hint" }, "Reading the template…"));
  try {
    const template = await fromDiscord(`guilds/templates/${code}`, "That template link doesn't work. Check it, or make a new one.");
    if (copying !== mine || form.template.value.trim() !== link) return;
    if (mine.guild && template.source_guild_id !== mine.guild.id) throw new Error("That template belongs to a different server than the invite.");
    mine.plan = planFrom(template.serialized_source_guild);
    mine.from = template.serialized_source_guild.name;
    mine.link = link;
  } finally { if (copying === mine && !mine.plan) $("copy-plan").replaceChildren(); }
  const { roles, channels } = mine.plan;
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const locked = channels.filter((c) => c.role !== undefined).length;
  const groups = [...new Set(channels.map((c) => c.category).filter(Boolean))];
  $("copy-plan").replaceChildren(
    h("p", {}, h("strong", {}, `Ready to copy ${groups.length} ${groups.length === 1 ? "category" : "categories"}, ${count(channels.length, "channel")} and ${count(roles.length, "role")}${mine.guild ? "" : ` from ${mine.from}`}.`)),
    groups.length ? h("p", { class: "hint" }, groups.slice(0, 8).join(", ") + (groups.length > 8 ? ` and ${groups.length - 8} more` : "")) : "",
    mine.into ? h("p", { class: "hint" }, "Channels you already have are kept. Starter channels and roles nobody has used are removed.") : "",
    locked ? h("p", { class: "hint" }, `${count(locked, "private channel")} will stay private, each open to one role. You can change that in the channel's settings.`) : "");
  settle($("copy-plan"));
}

const copyForm = document.querySelector('[data-do="copy"]');
copyForm.invite.oninput = () => { if (copying) resetCopy(); };
let templateTimer;
copyForm.template.oninput = () => {
  const error = copyForm.querySelector(".error"), link = copyForm.template.value;
  error.textContent = "";
  clearTimeout(templateTimer);
  if (link.trim() && !TEMPLATE_LINK.test(link)) return;
  templateTimer = setTimeout(async () => { // once the person stops typing
    try { if (copying) await readTemplate(copyForm); } catch (problem) { if (copyForm.template.value === link) error.textContent = problem.message; }
  }, 400);
};
let nameOnly = false;
$("copy-less").onclick = () => { copyForm.template.value = ""; nameOnly = true; copyForm.requestSubmit(); };
onForm("copy", async (form) => {
  const go = $("copy-go"), less = nameOnly;
  nameOnly = false;
  if (go.disabled) return;
  go.disabled = true;
  try {
    if (!copying) return await findDiscordServer(form);
    if (!less && !form.template.value.trim()) { form.template.focus(); throw new Error("Paste your server's template link to copy its categories and channels."); }
    await readTemplate(form);
    const mine = copying;
    if (!mine || (!less && !mine.plan)) return;
    if (mine.into) {
      const { server } = await ask("server.fill", { server: mine.into, ...mine.plan });
      $("d-copy").close();
      if (view !== server) show(server);
      return toast("Your categories, channels and roles are here.");
    }
    if (mine.icon) mine.icon.id ??= await upload(mine.icon);
    const fit = (value, max) => [...(value ?? "").trim()].slice(0, max).join("").trim();
    const { server } = await ask("server.copy", { name: fit(mine.guild.name, 50), description: fit(mine.guild.description, 200), icon: mine.icon?.id ?? "", ...mine.plan });
    $("d-copy").close();
    enterServer(server);
    toast("Your server is here. Invite your people from the server menu.");
  } finally { go.disabled = false; }
});

onForm("dm", async (form) => {
  const names = form.names.value.split(",").map((n) => n.trim()).filter(Boolean);
  const { channel } = await ask("dm.open", { names });
  $("d-dm").close();
  enterChat(channel);
});
onForm("browse", async (form) => {
  const found = await ask("server.browse", { q: form.q.value });
  $("browse-list").replaceChildren(...found.map((s) => h("div", { class: "listing" },
    h("span", { class: "server still" }, serverFace(s)),
    h("div", {}, h("strong", {}, s.name),
      h("div", { class: "hint" }, `${s.people} ${s.people === 1 ? "member" : "members"}`),
      s.description && h("div", {}, s.description)),
    h("button", {
      async onclick() {
        if (!servers.has(s.id) && !(await attempt("server.join_public", { server: s.id }))) return;
        $("d-browse").close();
        enterServer(s.id);
      },
    }, servers.has(s.id) ? "Open" : "Join"))));
  if (!found.length) {
    $("browse-list").append(h("p", { class: "hint" }, form.q.value
      ? "No public servers match that search." : "There are no public servers yet. Create the first one."));
  }
});

function browse() {
  openDialog("d-browse");
  document.querySelector('[data-do="browse"]').requestSubmit();
}

async function useInviteFromLink() {
  const match = location.pathname.match(/^\/invite\/([^/]+)/);
  if (!match) return;
  history.replaceState(null, "", "/");
  const joined = await attempt("server.join", { invite: match[1] });
  if (joined) enterServer(joined.server);
}

let channelEdit = null;
function channelDialog(server, channel, kind = "text", category = "") {
  channelEdit = { server: server.id, channel: channel?.id };
  const form = openDialog("d-channel").querySelector("form");
  $("channel-title").textContent = channel ? "Edit channel" : `New channel in ${server.name}`;
  $("channel-kind").hidden = Boolean(channel);
  $("channel-delete").hidden = !channel;
  form.role.replaceChildren(h("option", { value: "" }, "Everyone in the server"),
    ...server.roles.map((r) => h("option", { value: String(r.id) }, `Only ${r.name} and channel managers`)));
  form.kind.value = kind;
  $("categories").replaceChildren(...categoriesOf(server).map((name) => h("option", { value: name })));
  form.category.value = channel ? channel.category : category;
  if (channel) {
    form.name.value = channel.name;
    form.role.value = channel.role_id ?? "";
  }
}
onForm("channel", async (form) => {
  const role = form.role.value ? Number(form.role.value) : null;
  if (channelEdit.channel) await ask("channel.update", { channel: channelEdit.channel, name: form.name.value, role, category: form.category.value });
  else await ask("channel.create", { server: channelEdit.server, name: form.name.value, kind: form.kind.value, role, category: form.category.value });
  $("d-channel").close();
});
$("channel-delete").onclick = async () => {
  if (await confirmBox("Delete this channel?", "Every message in it will be deleted for good.", "Delete channel")) {
    if (await attempt("channel.delete", { channel: channelEdit.channel })) $("d-channel").close();
  }
};

function friendButton({ id, name }, act) {
  const state = friends.find((f) => f.id === id)?.state;
  if (state === "in") return h("button", { onclick: () => act("friend.accept", { user: id }) }, "Accept friend request");
  if (state === "out") return h("button", { onclick: () => act("friend.remove", { user: id }) }, "Cancel friend request");
  if (!state) return h("button", { onclick: () => act("friend.add", { name }) }, "Add friend");
  return h("button", {
    async onclick() {
      if (await confirmBox(`Remove ${name}?`, "You can add them again later.", "Remove friend")) act("friend.remove", { user: id });
    },
  }, "Remove friend");
}

// Adding people to a group. From a two-person chat this starts a new group.
let groupFor = null;
function addPeople(dm) {
  if (!dm.group) {
    const other = dm.members.find((m) => m.id !== me.id);
    const form = openDialog("d-dm").querySelector("form");
    form.names.value = other ? `${other.name}, ` : "";
    return form.names.focus();
  }
  groupFor = dm.id;
  openDialog("d-group");
}
onForm("group", async (form) => {
  const { name } = await ask("dm.add", { channel: groupFor, name: form.name.value });
  $("d-group").close();
  toast(`${name} was added to the group.`);
});

/** The card with someone's banner, picture and names. Used for profiles and previews. */
function profileCard(p, { avatar, online, extra } = {}) {
  const picture = face(p, online);
  if (avatar !== undefined) picture.firstChild.replaceWith(avatar ? h("img", { src: avatar, alt: "" }) : h("span", {}, [...(p.display || p.name)].slice(0, 2).join("").toUpperCase()));
  if (picture.firstChild.tagName === "SPAN") picture.firstChild.style.background = toneOf(p.id);
  const since = p.created ? [h("h3", {}, "Member since"), h("p", {}, day.format(new Date(p.created)))] : [];
  return h("div", { class: "profile" }, banner(p.banner, `hsl(${(p.id * 67) % 360} 30% 34%)`), picture,
    p.status && h("p", { class: "bubble" }, p.status),
    h("div", { class: "profile-text" }, h("h2", {}, p.display || p.name), h("p", { class: "hint" }, p.name), extra,
      p.bio && [h("h3", {}, "Bio"), h("p", { class: "bio" }, p.bio)], since));
}

// One person: profile, message, friend, block, roles and moderation.
let memberShown = null; // { user, server, profile }
function memberDialog(user, server) {
  const again = memberShown?.user === user;
  const shown = memberShown = { user, server, profile: again ? memberShown.profile : null };
  if (!$("d-member").open) openDialog("d-member");
  drawMember();
  ask("profile.get", { user }).then((profile) => {
    if (memberShown !== shown) return;
    shown.profile = profile;
    drawMember();
  }, () => {});
}
function drawMember() {
  const { user, server: sid, profile } = memberShown;
  const server = servers.get(sid);
  const member = server?.members.find((m) => m.id === user)
    ?? [...(find(current)?.dm?.members ?? []), ...friends].find((m) => m.id === user) ?? profile ?? (known.has(user) ? { id: user, ...known.get(user) } : null);
  if (!member) return $("d-member").close();
  const act = async (op, d) => {
    const error = $("d-member").querySelector(":scope > .error");
    error.textContent = "";
    try { await ask(op, d); if (memberShown) drawMember(); } catch (problem) { error.textContent = problem.message; if (memberShown) drawMember(); }
  };
  const isBlocked = blocked.has(user);
  const buttons = user === me.id
    ? h("div", { class: "row" }, h("button", { class: "primary", onclick() { $("d-member").close(); editProfile(); } }, "Edit profile"))
    : h("div", { class: "row" },
      h("button", { class: "primary", onclick() { $("d-member").close(); startChat(member.name); } }, "Message"),
      !isBlocked && friendButton(member, act),
      h("button", { onclick: () => act("block", { user, on: !isBlocked }) }, isBlocked ? "Unblock" : "Block"));
  const parts = [profileCard({ id: user, name: member.name, ...known.get(user), ...profile }, { online: member.online, extra: buttons })];
  if (server && member.roles) {
    const perms = server.perms;
    const roles = server.roles.filter((r) => perms & 4 || member.roles.includes(r.id));
    if (roles.length) parts.push(h("h3", {}, "Roles"));
    for (const r of roles) {
      parts.push(h("label", { class: "check" },
        h("input", {
          type: "checkbox", checked: member.roles.includes(r.id), disabled: !(perms & 4),
          onchange: (event) => act("role.set", { role: r.id, user, on: event.target.checked }),
        }), h("span", {}, roleDot(r), r.name)));
    }
    if (user !== me.id && user !== server.owner_id && perms & (16 | 32 | 64)) {
      const muted = member.muted_until > Date.now();
      parts.push(h("h3", {}, "Moderation"));
      if (muted) parts.push(h("p", {}, `Muted until ${new Date(member.muted_until).toLocaleString()}.`));
      const remove = (op, title, text, yes) => async () => {
        if (await confirmBox(title, text, yes)) act(op, { server: sid, user });
      };
      parts.push(h("div", { class: "row" },
        perms & 16 && !muted && [["10 minutes", 10], ["1 day", 1440]].map(([label, minutes]) =>
          h("button", { onclick: () => act("member.mute", { server: sid, user, minutes }) }, `Mute for ${label}`)),
        perms & 16 && muted && h("button", { onclick: () => act("member.mute", { server: sid, user, minutes: 0 }) }, "Unmute"),
        perms & 32 && h("button", { class: "danger", onclick: remove("member.kick", `Kick ${called(member)}?`, "They can come back with an invite.", "Kick") }, "Kick"),
        perms & 64 && h("button", { class: "danger", onclick: remove("member.ban", `Ban ${called(member)}?`, "They won't be able to come back until someone lifts the ban.", "Ban") }, "Ban")));
    }
  }
  $("member-body").replaceChildren(...parts);
}

/** A picture chooser for a form. value() uploads a new picture if there is one. */
function pictureField(label, old, size, onchange) {
  let picture = null, removed = false;
  const remove = h("button", { type: "button", class: "danger", onclick() { picture = null; removed = true; sync(); } }, `Remove ${label}`);
  const sync = () => { remove.hidden = !field.src(); onchange(); };
  const field = {
    src: () => picture?.url ?? (old && !removed ? `/files/${old}` : ""),
    async value() {
      if (picture) { picture.id ??= await upload(picture); return picture.id; }
      return removed ? "" : old;
    },
    el: h("div", { class: "row" }, h("button", { type: "button", onclick: () => choosePicture(async (file) => {
      try {
        picture = await shrink(file, size, true);
        picture.url = URL.createObjectURL(picture.blob);
        sync();
      } catch (error) { toast(error.message); }
    }) }, `Change ${label}`), remove),
  };
  remove.hidden = !old;
  return field;
}

// Your own profile, with a live preview beside it.
function editProfile() {
  openDialog("d-me");
  const form = document.querySelector('[data-do="me"]');
  const preview = () => $("me-preview").replaceChildren(profileCard({
    ...me, display: form.display.value.trim(), status: form.status.value.trim(), bio: form.bio.value.trim(), banner: form.banner.value,
  }, { avatar: avatar.src(), online: true }));
  const avatar = pictureField("picture", me.avatar, 256, preview);
  $("me-avatar").replaceChildren(avatar.el);
  form.display.placeholder = me.name;
  for (const key of ["display", "status", "bio"]) form[key].value = me[key];
  form.banner.value = me.banner || "#5b6b8c";
  form.oninput = preview;
  form.avatarField = avatar;
  preview();
}
onForm("me", async (form) => {
  await ask("profile.update", { display: form.display.value, status: form.status.value, bio: form.bio.value, banner: form.banner.value, avatar: await form.avatarField.value() });
  $("d-me").close();
  toast("Profile saved.");
});

// The menu under a server's name.
function toggleServerMenu() {
  const menu = $("server-menu"), server = servers.get(view);
  menu.hidden = !menu.hidden;
  renderTree();
  if (menu.hidden) return;
  const p = server.perms;
  const item = (name, label, action, extra = "") => h("button", { role: "menuitem", class: extra, onclick() { menu.hidden = true; renderTree(); action(); } }, h("span", {}, label), icon(name));
  menu.replaceChildren(...[
    item("add-person", "Invite people", () => inviteDialog(server.id)),
    p & (1 | 4 | 64) && item("gear", "Server settings", () => serverDialog(server.id)),
    p & 2 && item("plus", "Create channel", () => channelDialog(server, null, "text")),
    p & OWNER && item("hash", "Copy channels from Discord", () => copyDialog(server)),
    item("pencil", "Edit your profile", editProfile),
    item("check", "Mark as read", () => {
      for (const c of server.channels) if (c.kind === "text" && (c.last_id > c.read_id || c.mentions)) {
        c.read_id = c.last_id;
        c.mentions = 0;
        attempt("read", { channel: c.id });
      }
      render();
    }),
    h("hr"),
    p & OWNER ? item("trash", "Delete server", () => leaveServer(server), "bad") : item("exit", "Leave server", () => leaveServer(server), "bad"),
  ].filter(Boolean));
  menu.firstChild.focus();
}
document.addEventListener("click", (event) => {
  if ($("server-menu").hidden || event.target.closest("#server-menu, .server-name")) return;
  $("server-menu").hidden = true;
  if (servers.has(view)) renderTree();
});
$("server-menu").onkeydown = (event) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const items = [...$("server-menu").querySelectorAll("button")];
  items[(items.indexOf(document.activeElement) + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
};

async function leaveServer(server) {
  const owner = server.perms & OWNER;
  const sure = owner
    ? await confirmBox(`Delete ${server.name}?`, "All its channels and messages will be deleted for good.", "Delete server")
    : await confirmBox(`Leave ${server.name}?`, "You'll need an invite to come back unless it's public.", "Leave server");
  if (sure) attempt(owner ? "server.delete" : "server.leave", { server: server.id });
}

function inviteDialog(id) {
  const server = servers.get(id);
  openDialog("d-invite");
  $("invite-title").textContent = `Invite people to ${server.name}`;
  const link = h("input", { readonly: true, "aria-label": "Invite link", value: `${location.origin}/invite/${server.invite}`, onfocus: (e) => e.target.select() });
  $("invite-body").replaceChildren(h("div", { class: "row" }, link,
    h("button", {
      class: "primary",
      async onclick() {
        try { await navigator.clipboard.writeText(link.value); toast("Invite link copied."); }
        catch { link.focus(); toast("Press Ctrl+C to copy the link."); }
      },
    }, "Copy link")),
  server.perms & 1 ? h("div", {}, h("button", {
    async onclick() {
      if (!(await confirmBox("Make a new invite link?", "The old link will stop working.", "Make new link"))) return;
      const made = await attempt("server.new_invite", { server: id });
      if (made) link.value = `${location.origin}/invite/${made.invite}`;
    },
  }, "Make a new link")) : "");
}

// Server settings: a list of pages on the left, the chosen one on the right.
const BANNERS = [["#e08ac6", "Pink"], ["#ff1f9c", "Magenta"], ["#ee2222", "Red"], ["#f0761f", "Orange"], ["#e8c22e", "Yellow"], ["#73358c", "Purple"], ["#0a9cff", "Blue"], ["#4fe3c8", "Mint"], ["#456e02", "Green"], ["#2a2a2a", "Black"]];
let settingsFor = null;
let settingsSaved = null;
function redrawSettings() {
  const id = settingsSaved;
  settingsSaved = null;
  if ($("d-server").open && settingsFor === id && $("server-body").querySelector(".with-preview")) serverDialog(id, "profile");
}
function serverDialog(id, page) {
  const server = servers.get(id), p = server.perms;
  const pages = [p & 1 && ["profile", "Server profile"], p & 4 && ["roles", "Roles"], p & 64 && ["bans", "Bans"]].filter(Boolean);
  page ??= pages[0][0];
  settingsFor = id;
  if (!$("d-server").open) openDialog("d-server");
  $("server-title").textContent = server.name;
  $("server-pages").replaceChildren(...pages.map(([key, label]) => h("button", { "aria-current": String(key === page), onclick: () => { serverDialog(id, key); settle($("server-body")); } }, label)));
  $("server-pages").querySelector('[aria-current="true"]').focus();
  if (page === "roles") {
    $("server-body").replaceChildren(h("h3", {}, "Roles"), h("p", { class: "hint" }, "Give someone a role by clicking their name. Only you, the owner, can give roles, delete other people's messages, mute, kick or ban."), h("div", { id: "role-list" }));
    return drawRoles();
  }
  if (page === "bans") {
    $("server-body").replaceChildren(h("h3", {}, "Banned people"), h("div", { id: "ban-list" }));
    return drawBans();
  }

  const sample = h("div", { class: "preview" });
  const swatches = h("div", { class: "swatches", role: "radiogroup", "aria-label": "Banner color" }, BANNERS.map(([color, label]) => {
    const el = h("label", { title: label }, h("input", { type: "radio", name: "banner", value: color, "aria-label": label, checked: color === (server.banner || "#2a2a2a") }), banner(color));
    return el;
  }));
  const form = h("form", {
    async onsubmit(event) {
      event.preventDefault();
      try {
        await ask("server.update", {
          server: id, name: form.name.value, description: form.description.value, banner: form.banner.value,
          public: form.public.checked, antispam: form.antispam.checked, icon: await picture.value(),
        });
        toast("Settings saved.");
        // The new settings arrive just after this reply, so redraw when they do.
        settingsSaved = id;
        if (servers.get(id) !== server) redrawSettings();
      } catch (error) { toast(error.message); }
    },
  });
  const draw = () => {
    const online = server.members.filter((m) => m.online).length;
    sample.replaceChildren(h("div", { class: "profile" }, banner(form.banner.value),
      h("span", { class: "server still" }, picture.src() ? h("img", { src: picture.src(), alt: "" }) : serverFace({ name: form.name.value || "?" })),
      h("div", { class: "profile-text" }, h("h2", {}, form.name.value), h("p", { class: "hint" }, `${online} online, ${server.members.length} ${server.members.length === 1 ? "member" : "members"}`),
        server.created ? h("p", { class: "hint" }, `Made ${day.format(new Date(server.created))}`) : "", h("p", {}, form.description.value))));
  };
  const picture = pictureField("icon", server.icon, 256, draw);
  form.append(h("label", {}, "Name", h("input", { name: "name", required: true, maxlength: "50", value: server.name })),
    h("div", { class: "part" }, h("h3", {}, "Icon"), picture.el),
    h("div", { class: "part" }, h("h3", {}, "Banner"), swatches),
    h("label", {}, "Description", h("textarea", { name: "description", maxlength: "200", rows: 2, placeholder: "Tell people what this server is about." }, server.description)),
    check("public", "Public: anyone can find and join it", server.public),
    check("antispam", "Block messages that look like spam", server.antispam),
    h("div", {}, h("button", { class: "primary" }, "Save changes")));
  form.oninput = draw;
  $("server-body").replaceChildren(h("div", { class: "with-preview" }, form, sample));
  draw();
}

function check(name, label, on) {
  return h("label", { class: "check" }, h("input", { type: "checkbox", name, checked: Boolean(on) }), label);
}

function roleForm(server, role) {
  const mine = server.perms;
  return h("form", {
    async onsubmit(event) {
      event.preventDefault();
      const f = event.target;
      const perms = PERMS.reduce((sum, [bit]) => sum | (f[`p${bit}`].checked ? bit : 0), 0);
      const d = { name: f.name.value, color: f.color.value, perms };
      const saved = await attempt(role ? "role.update" : "role.create", role ? { ...d, role: role.id } : { ...d, server: server.id });
      if (saved) toast("Role saved.");
    },
  },
    h("div", { class: "row" },
      h("input", { name: "name", required: true, maxlength: "30", "aria-label": "Role name", placeholder: "Role name", value: role?.name ?? "" }),
      h("input", { name: "color", type: "color", "aria-label": "Role color", value: role?.color ?? "#5b7a99" })),
    h("div", { class: "perms" }, PERMS.map(([bit, label]) => h("label", { class: "check" },
      h("input", { type: "checkbox", name: `p${bit}`, checked: Boolean(role && role.perms & bit), disabled: !(mine & bit) }), label))),
    h("div", { class: "row" },
      h("button", { class: "primary" }, role ? "Save role" : "Create role"),
      role && h("button", {
        type: "button", class: "danger",
        async onclick() {
          if (await confirmBox(`Delete ${role.name}?`, "Everyone with this role will lose it.", "Delete role")) attempt("role.delete", { role: role.id });
        },
      }, "Delete role")));
}

function drawRoles() {
  const box = $("role-list");
  const server = servers.get(settingsFor);
  if (!box || !server) return;
  box.replaceChildren(...server.roles.map((r) => h("details", { class: "role-form" },
    h("summary", {}, roleDot(r), r.name), roleForm(server, r))),
  h("details", { class: "role-form" }, h("summary", {}, "New role"), roleForm(server)));
}

async function drawBans() {
  const server = settingsFor;
  const bans = await attempt("ban.list", { server });
  if (!bans || !$("ban-list")) return;
  learn(bans);
  $("ban-list").replaceChildren(...bans.map((b) => h("div", { class: "listing" }, h("div", {}, called(b)),
    h("button", { async onclick() { await attempt("ban.remove", { server, user: b.id }); drawBans(); } }, "Lift ban"))));
  if (!bans.length) $("ban-list").append(h("p", { class: "hint" }, "Nobody is banned."));
}
$("d-server").onclose = () => { settingsFor = null; };
$("d-member").onclose = () => { memberShown = null; };

// ---- voice and video -------------------------------------------------------
// Everyone in a room connects straight to everyone else (WebRTC). The server
// passes along the messages browsers need to find each other. When a network
// blocks the direct link, the sound goes through the server instead.

let call = null; // { channel, mic, video, sharing, muted, peers, joined, warned, ringing, capture, relayTo }

const prefs = { muted: false, deaf: false };

/** Applies the mute and deafen buttons to the current call. */
function applySound() {
  if (call) {
    call.muted = !call.mic || prefs.muted || prefs.deaf;
    if (call.mic) call.mic.enabled = !call.muted;
    for (const peer of call.peers.values()) {
      peer.audio.muted = prefs.deaf;
      if (peer.out) peer.out.gain.value = prefs.deaf ? 0 : 1;
    }
  }
}

// Green ring around whoever is talking.
let sound = null;
const meters = new Map(); // conn -> { analyser, source, data }
function listen(conn, track) {
  sound ??= new AudioContext();
  sound.resume().catch(() => {});
  meters.get(conn)?.source.disconnect();
  const source = sound.createMediaStreamSource(new MediaStream([track]));
  const analyser = sound.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  meters.set(conn, { analyser, source, data: new Float32Array(512) });
}
function stopListening(conn) {
  meters.get(conn)?.source.disconnect();
  meters.delete(conn);
}
setInterval(() => {
  for (const [conn, meter] of meters) {
    meter.analyser.getFloatTimeDomainData(meter.data);
    const level = Math.sqrt(meter.data.reduce((sum, x) => sum + x * x, 0) / meter.data.length);
    tiles.get(conn)?.el.classList.toggle("speaking", level > 0.015);
  }
}, 150);

async function joinCall(channel) {
  if (call) leaveCall();
  const mine = { channel, mic: null, video: null, sharing: false, muted: true, peers: new Map(), ringing: new Set(), relayTo: [] };
  call = mine;
  render();
  const relay = fetch("/api/ice", { method: "POST", signal: AbortSignal.timeout(5000) })
    .then(async (r) => { if (r.ok) ice = (await r.json()).ice; }).catch(() => {});
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    mine.mic = stream.getAudioTracks()[0];
  } catch {
    toast("Chatty can't use your microphone, so you're joining to listen.");
  }
  await relay;
  if (call !== mine) { mine.mic?.stop(); return; }
  applySound();
  if (mine.mic) listen(myConn, mine.mic);
  try {
    const { peers } = await ask("voice.join", { channel, muted: mine.muted });
    if (call !== mine) return;
    mine.joined = true;
    // The first one in is calling the others: ring until they pick up.
    const { dm } = find(channel) ?? {};
    if (dm && !peers.length) mine.ringing = new Set(dm.members.map((m) => m.id).filter((id) => id !== me.id));
    for (const conn of peers) connectTo(conn);
    syncPeers(find(channel)?.channel.voice ?? []);
  } catch (error) {
    if (call === mine) endCall(error.message);
  }
  render();
}

function leaveCall() {
  ask("voice.leave").catch(() => {});
  endCall();
}

function endCall(why) {
  const old = call;
  call = null;
  if (!old) return;
  old.mic?.stop();
  stopListening(myConn);
  stopCapture(old);
  old.video?.stop();
  for (const conn of old.peers.keys()) dropPeer(old, conn);
  if (why) toast(why);
  render();
}

function connectTo(conn) {
  const mine = call;
  const pc = new RTCPeerConnection({ iceServers: ice });
  const peer = {
    pc, polite: myConn > conn, offering: false, ignoring: false,
    audio: h("audio", { autoplay: true }), video: null, videoSender: null,
    since: Date.now(), heard: 0, track: null, out: null, decoder: null, next: 0,
  };
  mine.peers.set(conn, peer);
  watchPeer(mine, conn, peer);
  peer.audio.muted = prefs.deaf;
  $("sound").append(peer.audio);

  pc.onicecandidate = ({ candidate }) => { if (candidate) signal(conn, { candidate }); };
  pc.ontrack = ({ track }) => {
    if (track.kind === "audio") {
      peer.audio.srcObject = new MediaStream([track]);
      peer.audio.play().catch(() => {});
      peer.track = track;
      if (!peer.out) listen(conn, track);
    } else {
      peer.video = new MediaStream([track]);
      renderStage();
    }
  };
  pc.onnegotiationneeded = async () => {
    try {
      peer.offering = true;
      await pc.setLocalDescription();
      signal(conn, { description: pc.localDescription });
    } catch (error) {
      console.error(error);
    } finally {
      peer.offering = false;
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") pc.restartIce();
    if (direct(peer)) { 
      clearTimeout(peer.timer);
      peer.timer = null;
      peer.slow = false;
      closeRelay(peer);
      if (peer.track) listen(conn, peer.track);
    }
    else if (!peer.timer && !peer.slow) watchPeer(mine, conn, peer);
    renderStage();
    renderCallBar();
  };

  if (mine.mic) pc.addTrack(mine.mic, new MediaStream([mine.mic]));
  else pc.addTransceiver("audio", { direction: "recvonly" });
  if (mine.video) peer.videoSender = pc.addTrack(mine.video, new MediaStream([mine.video]));
  return peer;
}

const direct = (peer) => peer.pc.connectionState === "connected";
// Browsers slow down timers in background tabs, so allow long gaps.
const relayed = (peer) => Date.now() - peer.heard < 70000;
const linked = (peer) => direct(peer) || relayed(peer);

// ---- sound through the server ----------------------------------------------
// Used only while the direct link to someone is closed. Each message lists who
// it is for, followed by 60 ms of Opus sound, or nothing to say "I'm here".

const canRelay = "AudioEncoder" in window && "AudioDecoder" in window && "AudioWorkletNode" in window;

function sendSound(to, data = new Uint8Array(0)) {
  // Skip sound rather than let it pile up on a slow connection.
  if (!to.length || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 16000) return;
  const message = new Uint8Array(1 + to.length * 8 + data.length);
  const view = new DataView(message.buffer);
  view.setUint8(0, to.length);
  to.forEach((conn, i) => view.setFloat64(1 + i * 8, conn));
  message.set(data, 1 + to.length * 8);
  socket.send(message);
}

function relayTick() {
  if (!call?.joined || !canRelay) return;
  const now = Date.now();
  call.relayTo = [...call.peers].filter(([, p]) => direct(p) ? now - p.heard < 5000 : now - p.since > 2500).map(([conn]) => conn);
  sendSound(call.relayTo);
  if (call.relayTo.length) capture(call);
}
setInterval(relayTick, 2000);

/** Starts turning the microphone into small pieces of Opus sound. */
async function capture(mine) {
  if (mine.capture || !mine.mic) return;
  const mic = mine.capture = {};
  try {
    sound ??= new AudioContext();
    await sound.audioWorklet.addModule("/sound.js");
    if (call !== mine) return;
    mic.encoder = new AudioEncoder({
      output(chunk) {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        sendSound(mine.relayTo, data);
      },
      error(error) { console.error(error); stopCapture(mine); },
    });
    mic.encoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 1, bitrate: 24000, opus: { frameDuration: 60000 } });
    mic.source = sound.createMediaStreamSource(new MediaStream([mine.mic]));
    mic.node = new AudioWorkletNode(sound, "chatty-mic");
    let time = 0, quiet = 0;
    mic.node.port.onmessage = ({ data }) => {
      time += 60000;
      // Send nothing while nobody is talking, but keep the ends of words.
      const loud = data.some((x) => Math.abs(x) > 0.006);
      quiet = loud ? 0 : quiet + 1;
      if (!mine.relayTo.length || mine.muted || quiet > 8 || mic.encoder?.state !== "configured") return;
      const piece = new AudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: data.length, numberOfChannels: 1, timestamp: time, data });
      mic.encoder.encode(piece);
      piece.close();
    };
    mic.source.connect(mic.node).connect(sound.destination); // the node itself is silent
  } catch (error) {
    console.error(error);
    stopCapture(mine);
  }
}
function stopCapture(mine) {
  const mic = mine.capture;
  mine.capture = null;
  mic?.source?.disconnect();
  mic?.node?.disconnect();
  if (mic?.encoder && mic.encoder.state !== "closed") mic.encoder.close();
}

function receiveSound(message) {
  if (!call?.joined || !canRelay) return;
  const conn = new DataView(message).getFloat64(0);
  const peer = call.peers.get(conn) ?? connectTo(conn);
  const fresh = !relayed(peer);
  peer.heard = Date.now();
  if (fresh) { peer.slow = false; renderStage(); renderCallBar(); }
  if (message.byteLength === 8 || direct(peer)) return;
  if (!peer.decoder) openRelay(conn, peer);
  peer.decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: 0, data: new Uint8Array(message, 8) }));
}

/** Gets ready to play someone's sound that comes through the server. */
function openRelay(conn, peer) {
  sound ??= new AudioContext();
  sound.resume().catch(() => {});
  stopListening(conn);
  const analyser = sound.createAnalyser();
  analyser.fftSize = 512;
  peer.out = sound.createGain();
  peer.out.gain.value = prefs.deaf ? 0 : 1;
  peer.out.connect(analyser);
  peer.out.connect(sound.destination);
  meters.set(conn, { analyser, source: peer.out, data: new Float32Array(512) });
  peer.decoder = new AudioDecoder({
    output(piece) {
      const buffer = sound.createBuffer(1, piece.numberOfFrames, piece.sampleRate);
      piece.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: "f32-planar" });
      piece.close();
      const now = sound.currentTime;
      if (!peer.out || peer.next > now + 0.6) return; // too far behind: skip ahead
      if (peer.next < now + 0.01) peer.next = now + 0.12; // a little slack for uneven arrival
      const player = sound.createBufferSource();
      player.buffer = buffer;
      player.connect(peer.out);
      player.start(peer.next);
      peer.next += buffer.duration;
    },
    error(error) { console.error(error); closeRelay(peer); },
  });
  peer.decoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 1 });
}
function closeRelay(peer) {
  peer.out?.disconnect();
  if (peer.decoder && peer.decoder.state !== "closed") peer.decoder.close();
  peer.out = peer.decoder = null;
}

/** Says so when the link to someone still isn't open after a while. */
function watchPeer(mine, conn, peer) {
  peer.timer = setTimeout(() => {
    peer.timer = null;
    if (call !== mine || mine.peers.get(conn) !== peer || linked(peer)) return;
    peer.slow = true;
    shareState(); // also makes the server look for people who are gone
    if (mine.warned) return;
    mine.warned = true;
    toast("The call can't get through. One of your networks may be blocking it. Try other Wi-Fi or mobile data.");
  }, 15000);
}
setInterval(() => { if (call && [...call.peers.values()].some((p) => p.slow)) shareState(); }, 30000);

/** What the call bar says, based on the real links to other people. */
function callStatus() {
  const peers = [...call.peers.values()];
  if (!call.joined) return "Joining…";
  if (!peers.length) return call.ringing.size ? "Calling…" : "Waiting for others";
  if (peers.some(linked)) return "Voice connected";
  return peers.every((p) => p.slow) ? "Can't connect" : "Connecting…";
}

const signal = (to, data) => { ask("voice.signal", { to, data }).catch(() => {}); };

// "Perfect negotiation": if both sides make an offer at once, one gives way.
async function onSignal(conn, { description, candidate }) {
  if (!call?.joined) return;
  const peer = call.peers.get(conn) ?? connectTo(conn);
  const { pc } = peer;
  try {
    if (description) {
      const clash = description.type === "offer" && (peer.offering || pc.signalingState !== "stable");
      peer.ignoring = !peer.polite && clash;
      if (peer.ignoring) return;
      await pc.setRemoteDescription(description);
      if (description.type === "offer") {
        await pc.setLocalDescription();
        signal(conn, { description: pc.localDescription });
      }
    } else if (candidate) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (error) {
        if (!peer.ignoring) throw error;
      }
    }
  } catch (error) {
    if (pc.signalingState !== "closed") console.error(error);
  }
}

function dropPeer(from, conn) {
  const peer = from.peers.get(conn);
  if (!peer) return;
  clearTimeout(peer.timer);
  closeRelay(peer);
  peer.pc.close();
  peer.audio.remove();
  stopListening(conn);
  from.peers.delete(conn);
}

/** Forgets people who have left the room. */
function syncPeers(users) {
  const here = new Set(users.map((u) => u.conn));
  for (const conn of [...call.peers.keys()]) if (!here.has(conn)) dropPeer(call, conn);
}

function shareState() {
  ask("voice.state", { muted: call.muted, video: Boolean(call.video) }).catch(() => {});
  render();
}

function setVideo(track, sharing) {
  const old = call.video;
  call.video = track;
  call.sharing = Boolean(track && sharing);
  for (const peer of call.peers.values()) {
    if (track && peer.videoSender) peer.videoSender.replaceTrack(track);
    else if (track) peer.videoSender = peer.pc.addTrack(track, new MediaStream([track]));
    else if (peer.videoSender) { peer.pc.removeTrack(peer.videoSender); peer.videoSender = null; }
  }
  old?.stop();
  if (track) track.onended = () => { if (call?.video === track) setVideo(null); };
  shareState();
}

/** Only sound goes through the server; video needs the direct link. */
function videoNote() {
  if ([...call.peers.values()].some((p) => !direct(p) && relayed(p))) toast("A network is blocking video in this call, so some people can only hear you.");
}

function setSound(change) {
  Object.assign(prefs, change);
  applySound();
  if (call) shareState();
  else renderCallBar();
}
$("self-mic").onclick = () => {
  if (call && !call.mic) return toast("Allow the microphone in your browser, then rejoin the call.");
  // Unmuting while deafened turns both back on.
  if (prefs.muted || prefs.deaf) setSound({ muted: false, deaf: false });
  else setSound({ muted: true });
};
$("self-ears").onclick = () => setSound({ deaf: !prefs.deaf });
$("self-gear").onclick = $("self-who").onclick = editProfile;
$("call-cam").onclick = async () => {
  if (call.video && !call.sharing) return setVideo(null);
  const mine = call;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
    if (call !== mine) return stream.getTracks().forEach((t) => t.stop());
    setVideo(stream.getVideoTracks()[0], false);
    videoNote();
  } catch {
    toast("Chatty can't use your camera. Check the browser's permission for this site.");
  }
};
$("call-screen").onclick = async () => {
  if (call.sharing) return setVideo(null);
  const mine = call;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    if (call !== mine) return stream.getTracks().forEach((t) => t.stop());
    setVideo(stream.getVideoTracks()[0], true);
    videoNote();
  } catch (error) {
    if (error.name !== "NotAllowedError") toast("Screen sharing isn't available in this browser.");
  }
};
$("call-leave").onclick = $("top-leave").onclick = leaveCall;
$("call-where").onclick = () => open(call.channel);

function setButton(id, name, label, on) {
  const button = $(id);
  patch(button, [icon(name)]);
  button.title = label;
  button.setAttribute("aria-label", label);
  button.classList.toggle("on", Boolean(on));
}

function renderCallBar() {
  const quiet = prefs.muted || prefs.deaf || Boolean(call && !call.mic);
  patch($("self-who"), [face(me, true), h("span", { class: "two" }, h("span", {}, called(me)), h("small", {}, statusOf(me) || "Online"))]);
  setButton("self-mic", quiet ? "mic-off" : "mic", quiet ? "Unmute" : "Mute");
  setButton("self-ears", prefs.deaf ? "ears-off" : "ears", prefs.deaf ? "Undeafen" : "Deafen");
  $("self-mic").classList.toggle("off", quiet);
  $("self-ears").classList.toggle("off", prefs.deaf);
  $("call").hidden = $("top-leave").hidden = !call;
  if (!call) return;
  const status = callStatus();
  $("call-status").textContent = status;
  $("call-status").className = status === "Voice connected" ? "" : status === "Can't connect" ? "bad" : "wait";
  const place = find(call.channel);
  $("call-where").textContent = place ? (place.server ? `${place.channel.name} / ${place.server.name}` : dmName(place.dm)) : "";
  const camera = Boolean(call.video && !call.sharing);
  setButton("call-cam", "camera", camera ? "Turn off camera" : "Turn on camera", camera);
  setButton("call-screen", "screen", call.sharing ? "Stop sharing" : "Share your screen", call.sharing);
}

const tiles = new Map(); // conn -> tile, kept so video doesn't flicker

function renderStage() {
  const stage = $("stage");
  const place = find(current);
  const isVoice = Boolean(place?.server && place.channel.kind === "voice");
  const inHere = Boolean(call && call.channel === current);
  stage.hidden = !place || !(isVoice || inHere);
  stage.classList.toggle("only", isVoice);
  if (stage.hidden) { tiles.clear(); stage.replaceChildren(); return; }

  const users = place.channel.voice;
  const ringing = inHere && place.dm ? place.dm.members.filter((m) => call.ringing.has(m.id)) : [];
  const shown = new Set([...users.map((u) => u.conn), ...ringing.map((m) => `ring ${m.id}`)]);
  for (const key of [...tiles.keys()]) if (!shown.has(key)) tiles.delete(key);
  const parts = users.map((u) => {
    let tile = tiles.get(u.conn);
    if (!tile) {
      const label = h("p", {});
      const video = h("video", { autoplay: true, muted: true, playsInline: true });
      tile = { el: h("div", { key: `tile ${u.conn}`, class: "tile" }, face(u), video, label), video, label, look: "" };
      tile.el.style.setProperty("--tone", toneOf(u.id));
      tiles.set(u.conn, tile);
    }
    const look = `${called(u)} ${known.get(u.id)?.avatar}`;
    if (tile.look !== look) { tile.look = look; tile.el.firstChild.replaceWith(face(u)); }
    const mine = u.conn === myConn;
    const peer = inHere && !mine ? call.peers.get(u.conn) : null;
    const track = !inHere ? null : mine ? call.video : u.video ? peer?.video?.getVideoTracks()[0] : null;
    if (tile.track !== track) {
      tile.track = track;
      tile.video.srcObject = track ? new MediaStream([track]) : null;
      if (track) tile.video.play().catch(() => {});
    }
    tile.video.hidden = !track;
    if (u.muted) tile.el.classList.remove("speaking");
    tile.label.textContent = called(u) + (mine ? " (you)" : "") + (u.muted ? ", muted" : "")
      + (!peer || linked(peer) ? "" : peer.slow ? ", can't connect" : ", connecting…");
    return tile.el;
  });
  for (const m of ringing) {
    const key = `ring ${m.id}`;
    if (!tiles.has(key)) {
      const el = h("div", { key, class: "tile ringing" }, h("i", {}), h("i", {}), h("i", {}), face(m), h("p", {}, `Calling ${called(m)}…`));
      el.style.setProperty("--tone", toneOf(m.id));
      tiles.set(key, { el });
    }
    parts.push(tiles.get(key).el);
  }
  if (!users.length) parts.push(h("p", { class: "stage-note" }, inHere ? "Joining…" : "Nobody is here."));
  if (isVoice && !call) {
    parts.push(h("div", { class: "stage-note" }, h("button", { class: "primary", onclick: () => joinCall(current) }, "Join call")));
  }
  // Only touch the page when the set of tiles changes; moving a video pauses it.
  const now = [...stage.children];
  if (parts.length !== now.length || parts.some((p, i) => p !== now[i])) {
    patch(stage, parts);
    for (const tile of tiles.values()) if (tile.track) tile.video.play().catch(() => {});
  }
}

window.addEventListener("beforeunload", () => { if (call) endCall(); });
setAuthMode(location.pathname.startsWith("/invite/"));
start();
