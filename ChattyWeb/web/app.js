"use strict";
// The browser side of Chatty. Browsers only allow live connections, the
// microphone and the camera through JavaScript, so this file connects the HTML
// to the Rust server and to other people's browsers during calls.

const $ = (id) => document.getElementById(id);

/** Builds an element. Text is always inserted as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat(Infinity).filter((c) => typeof c === "string" || c instanceof Node));
  return el;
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

// Keep in step with the permission bits in src/app.rs.
const PERMS = [
  [1, "Manage server"], [2, "Manage channels"], [4, "Manage roles"],
  [8, "Delete messages"], [16, "Mute people"], [32, "Kick people"], [64, "Ban people"],
];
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

$("auth-switch").onclick = () => setAuthMode(!creating);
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
  socket.onmessage = (event) => { if (event.data !== "pong") receive(JSON.parse(event.data)); };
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
    servers.set(server.id, server);
    if (current && !find(current)) open(null);
    render();
    if ($("d-server").open && settingsFor === server.id) drawRoles();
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
  dm({ dm }) { dms.set(dm.id, dm); render(); arrive(); },
  "dm.gone"({ id }) {
    dms.delete(id);
    if (current === id) open(null);
    render();
  },
  friends(data) {
    const known = new Map(friends.map((f) => [f.id, f.state]));
    friends = data.friends;
    for (const f of friends) {
      if (f.state === "in" && !known.has(f.id)) toast(`${f.name} sent you a friend request.`);
      if (f.state === "friend" && known.get(f.id) === "out") toast(`${f.name} accepted your friend request.`);
    }
    render();
    if ($("d-member").open) drawMember();
  },
  blocked({ user, on }) { on ? blocked.add(user) : blocked.delete(user); render(); },
  presence({ user, online }) {
    for (const place of [...servers.values(), ...dms.values()]) {
      for (const m of place.members) if (m.id === user) m.online = online;
    }
    for (const f of friends) if (f.id === user && f.state === "friend") f.online = online;
    render();
  },
  msg({ msg }) {
    const place = find(msg.channel_id);
    if (!place) return;
    const isNew = msg.id > place.channel.last_id;
    if (isNew) place.channel.last_id = msg.id;
    if (msg.channel_id === current) {
      const at = messages.findIndex((m) => m.id === msg.id);
      if (at >= 0) messages[at] = msg;
      else if (isNew) messages.push(msg);
      typing.delete(msg.name);
      drawTyping();
      drawMessages();
      if (isNew) markRead();
    } else if (isNew && msg.user_id === me.id) {
      place.channel.read_id = msg.id;
    }
    renderRail();
    renderTree();
  },
  "msg.gone"({ channel, id }) {
    if (channel !== current) return;
    messages = messages.filter((m) => m.id !== id);
    drawMessages();
  },
  typing({ channel, name }) {
    if (channel !== current) return;
    typing.set(name, Date.now() + 5000);
    drawTyping();
  },
  voice({ channel, users }) {
    const place = find(channel);
    if (!place) return;
    const started = !place.channel.voice.length && users.length;
    place.channel.voice = users;
    if (started && place.dm && users[0].id !== me.id) toast(`${users[0].name} started a call.`);
    if (call?.channel === channel) syncPeers(users);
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

const dmName = (dm) => dm.members.filter((m) => m.id !== me.id).map((m) => m.name).join(", ") || "Just you";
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

/** A round picture made from someone's initials, with an optional online dot. */
function face(name, id, online) {
  const el = h("span", { class: "face", "aria-hidden": "true" }, h("span", {}, name.slice(0, 2).toUpperCase()),
    online !== undefined && h("i", { class: `dot${online ? " on" : ""}` }));
  el.firstChild.style.background = `hsl(${(id * 67) % 360} 42% 42%)`;
  return el;
}
function groupFace() {
  return h("span", { class: "face group", "aria-hidden": "true" }, h("span", {}, icon("people")));
}

const isUnread = (c) => c.kind !== "voice" && c.last_id > c.read_id && c.id !== current;

const requestsIn = () => friends.filter((f) => f.state === "in").length;

// The column of round buttons on the far left.
function renderRail() {
  const item = (label, selected, unread, onclick, content, extra = "") => h("button", {
    class: `server${extra}`, title: label, "aria-label": unread ? `${label}, unread messages` : label,
    "aria-current": String(selected), onclick,
  }, content, unread && h("i", { class: "unread-pill" }));
  const waiting = requestsIn();
  $("rail").replaceChildren(
    item(waiting ? `Direct messages, ${waiting} friend requests` : "Direct messages", view === null, [...dms.values()].some(isUnread), () => show(null),
      [icon("chat"), waiting > 0 && h("span", { class: "number" }, String(waiting))]),
    h("hr"),
    ...[...servers.values()].map((s) => item(s.name, view === s.id, s.channels.some(isUnread), () => show(s.id),
      s.name.split(/\s+/).map((w) => [...w][0]).join("").slice(0, 3))),
    item("Add a server", false, false, () => openDialog("d-add"), icon("plus"), " extra"),
    item("Browse public servers", false, false, browse, icon("compass"), " extra"));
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

function renderTree() {
  const server = servers.get(view);
  if (!server) {
    $("panel-top").replaceChildren(h("button", { class: "find", onclick: () => openDialog("d-dm") }, "Find or start a conversation"));
    const list = [...dms.values()].sort((a, b) => b.last_id - a.last_id);
    const waiting = requestsIn();
    $("tree").replaceChildren(
      h("button", { class: "chat nav", "aria-current": String(!current), onclick: () => open(null) },
        icon("friend"), h("span", { class: "two" }, "Friends"), waiting > 0 && h("span", { class: "number" }, String(waiting))),
      h("hr"),
      heading("Direct messages", "New message", () => openDialog("d-dm")),
      ...list.map((d) => {
        const other = d.members.find((m) => m.id !== me.id);
        const note = d.voice.length ? "In call" : d.group ? `${d.members.length} ${d.members.length === 1 ? "member" : "members"}` : "";
        return h("button", {
          class: `chat${isUnread(d) ? " unread" : ""}`, "aria-current": String(d.id === current), onclick: () => open(d.id),
        }, d.group ? groupFace() : face(other.name, other.id, other.online),
        h("span", { class: "two" }, h("span", {}, dmName(d)), note && h("small", { class: d.voice.length ? "live" : "" }, note)),
        isUnread(d) && h("i", { class: "badge", role: "img", "aria-label": "Unread messages" }));
      }),
      list.length ? "" : h("p", { class: "empty" }, "No conversations yet. Start one with a friend's username."));
    return;
  }

  $("panel-top").replaceChildren(h("button", { class: "server-name", onclick: () => serverDialog(server.id) }, h("span", {}, server.name), icon("down")));
  const manage = server.perms & 2;
  const channels = (kind) => server.channels.filter((c) => c.kind === kind).map((c) => [
    h("div", { class: "channel-row" },
      h("button", {
        class: `channel${isUnread(c) ? " unread" : ""}`, "aria-current": String(c.id === current), onclick: () => open(c.id),
      }, icon(c.role_id ? "lock" : kind === "text" ? "hash" : "speaker"), h("span", {}, c.name)),
      manage && iconButton("gear", `Edit ${c.name}`, () => channelDialog(server, c))),
    kind === "voice" && c.voice.map((v) => h("div", { class: "in-voice" }, face(v.name, v.id), h("span", {}, v.name),
      v.video && icon("camera"), v.muted && icon("mic-off"))),
  ]);
  $("tree").replaceChildren(h("div", {},
    heading("Text channels", "New text channel", manage ? () => channelDialog(server, null, "text") : null), channels("text"),
    heading("Voice channels", "New voice channel", manage ? () => channelDialog(server, null, "voice") : null), channels("voice")));
}

function renderTop() {
  const place = find(current);
  const server = servers.get(view);
  const title = !place ? server?.name ?? "Friends" : place.dm ? dmName(place.dm) : place.channel.name;
  $("room-name").textContent = title;
  $("room-icon").replaceChildren(!place ? icon(server ? "chat" : "friend") : place.dm ? place.dm.group ? icon("people") : icon("chat")
    : icon(place.channel.role_id ? "lock" : place.channel.kind === "text" ? "hash" : "speaker"));
  document.title = place ? `${placeName(place)} · Chatty` : "Chatty";
  const actions = [];
  if (place) {
    if (place.dm && call?.channel !== current) {
      actions.push(iconButton("phone", place.channel.voice.length ? "Join call" : "Start call", () => joinCall(current),
        place.channel.voice.length ? { class: "icon-button live" } : {}));
    }
    if (place.dm?.group) {
      actions.push(iconButton("exit", "Leave group", async () => {
        if (await confirmBox("Leave this group?", "You'll need someone to start a new group to get back in.", "Leave group")) attempt("dm.leave", { channel: current });
      }));
    }
    actions.push(iconButton("people", showPeople ? "Hide people" : "Show people", () => { showPeople = !showPeople; render(); }, { "aria-pressed": String(showPeople) }));
  }
  if (!place && !server) actions.push(iconButton("plus", "New group or message", () => openDialog("d-dm")));
  $("room-actions").replaceChildren(...actions);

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

  const adding = friendTab === "add";
  $("friend-form").hidden = !adding;
  const pending = friendTab === "pending";
  const all = friends.filter((f) => pending ? f.state !== "friend" : f.state === "friend" && (friendTab === "all" || f.online));
  $("friend-search").hidden = adding || !all.length;
  if (adding) {
    $("friend-list").replaceChildren(h("div", { class: "elsewhere" },
      h("h2", {}, "Meet people in a server"),
      h("p", {}, "Make a server for your friends, or join a public one."),
      h("div", { class: "row" },
        h("button", { onclick: () => openDialog("d-add") }, "Add a server"),
        h("button", { onclick: browse }, "Browse public servers"))));
  } else {
    const query = $("friend-query").value.trim().toLowerCase();
    const shown = all.filter((f) => f.name.toLowerCase().includes(query));
    const title = { online: "Online", all: "All friends", pending: "Pending" }[friendTab];
    const empty = all.length ? "No one matches that search."
      : pending ? "There are no friend requests waiting."
      : friendTab === "all" || !friends.some((f) => f.state === "friend") ? "You haven't added any friends yet."
      : "None of your friends are online right now.";
    $("friend-list").replaceChildren(
      all.length ? h("h2", {}, `${title} — ${shown.length}`) : "",
      ...shown.map(friendRow),
      shown.length ? "" : h("div", { class: "nobody" }, h("p", {}, empty),
        !all.length && !pending && h("button", { class: "primary", onclick: () => setFriendTab("add") }, "Add friend")));
  }

  // Friends who are in a voice room or call that you can also see.
  const rooms = [...[...servers.values()].flatMap((s) => s.channels), ...dms.values()].filter((c) => c.voice.length);
  const active = friends.filter((f) => f.state === "friend").flatMap((f) => {
    const room = rooms.find((c) => c.voice.some((v) => v.id === f.id));
    return room ? [{ f, room, place: find(room.id) }] : [];
  });
  $("active-list").replaceChildren(...active.map(({ f, room, place }) => h("button", { class: "card", onclick: () => open(room.id, false) },
    face(f.name, f.id, f.online),
    h("span", { class: "two" }, h("span", {}, f.name), h("small", {}, place.dm ? "In a call" : `In ${room.name}, ${place.server.name}`)),
    icon("speaker"))));
  if (!active.length) $("active-list").append(h("p", { class: "hint" }, "It's quiet for now. When a friend joins a voice channel you can see, they'll show up here."));
}

function friendRow(f) {
  const note = f.state === "in" ? "Wants to be your friend" : f.state === "out" ? "Request sent" : f.online ? "Online" : "Offline";
  const about = [face(f.name, f.id, f.state === "friend" ? f.online : undefined),
    h("span", { class: "two" }, h("span", {}, f.name), h("small", {}, note))];
  const remove = () => attempt("friend.remove", { user: f.id });
  return h("div", { class: "friend" },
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
    if (server?.owner_id === m.id) notes.push("Owner");
    if (m.muted_until > Date.now()) notes.push("Muted");
    if (blocked.has(m.id)) notes.push("Blocked");
    return h("button", { class: `person${m.online ? "" : " off"}`, onclick: () => memberDialog(m.id, server?.id) },
      face(m.name, m.id, m.online),
      h("span", { class: "two" }, h("span", {}, role && roleDot(role), m.name), notes.length > 0 && h("small", {}, notes.join(", "))));
  };
  const section = (title, items) => items.length ? [h("h2", {}, `${title} — ${items.length}`), ...items.map(person)] : [];
  const parts = narrow.matches ? [h("button", { onclick: closeDrawers }, "Close")] : [];
  if (!server) parts.push(...section("Members", list));
  else {
    const online = list.filter((m) => m.online);
    for (const r of server.roles) parts.push(...section(r.name, online.filter((m) => topRole(m) === r)));
    parts.push(...section("Online", online.filter((m) => !topRole(m))), ...section("Offline", list.filter((m) => !m.online)));
  }
  $("people").replaceChildren(...parts);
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
  if (!$("emoji").hidden) { $("emoji").hidden = true; $("draft").focus(); }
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
  $("emoji").hidden = true;
  if (!keepMenu) closeDrawers();
  $("draft").value = drafts.get(current) || "";
  render();
  fitDraft();
  if (!place) {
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
    messages = [...page, ...messages.filter((m) => m.id > newest)];
    hasOlder = page.length === 50;
    drawMessages(true);
    markRead();
    if (matchMedia("(hover: hover)").matches && !document.querySelector("dialog[open]")) $("draft").focus();
  } catch (error) {
    toast(error.message);
  }
}

function markRead() {
  const place = find(current);
  if (!place || document.hidden || place.channel.read_id >= place.channel.last_id) return;
  place.channel.read_id = place.channel.last_id;
  ask("read", { channel: current }).catch(() => {});
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && me) markRead(); });

function drawWelcome() {
  if (!servers.has(view)) return; // the friends page is showing instead
  $("log").replaceChildren(h("div", { class: "welcome" }, icon("chat"),
    h("h2", {}, "No text channels here yet"),
    h("p", {}, "Someone who manages channels can add one.")));
}

// ---- messages --------------------------------------------------------------

/** Turns **bold**, *italic*, `code` and links into elements. */
function format(text) {
  const out = [];
  const pattern = /`([^`\n]+)`|\*\*([^\n]+?)\*\*|\*([^*\n]+)\*|(https?:\/\/[^\s<>"]+)/g;
  let from = 0;
  for (const m of text.matchAll(pattern)) {
    out.push(text.slice(from, m.index));
    from = m.index + m[0].length;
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
const day = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

function drawMessages(toEnd = false) {
  const log = $("log");
  const place = find(current);
  if (!place) return;
  const atEnd = toEnd || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const editText = editing && log.querySelector(".edit textarea")?.value;
  const parts = [];
  if (hasOlder) parts.push(h("button", { class: "older", onclick: loadOlder }, "Load older messages"));
  else parts.push(h("div", { class: "start" },
    h("h2", {}, placeName(place)),
    h("p", {}, place.dm ? "This is the start of your conversation. Messages aren't end-to-end encrypted." : "This is the start of the channel.")));

  let previous = null;
  for (const m of messages) {
    const date = new Date(m.created);
    const newDay = !previous || new Date(previous.created).toDateString() !== date.toDateString();
    if (newDay) parts.push(h("p", { class: "day" }, day.format(date)));
    const first = newDay || previous.user_id !== m.user_id || m.created - previous.created > 300000;
    parts.push(drawMessage(m, first, date, place, editText));
    previous = m;
  }
  const scroll = log.scrollTop;
  log.replaceChildren(...parts);
  log.scrollTop = atEnd ? log.scrollHeight : scroll;
}

function drawMessage(m, first, date, place, editText) {
  const mine = m.user_id === me.id;
  const canDelete = mine || (place.server && place.server.perms & 8);
  const row = h("article", { class: `msg${first ? " first" : ""}` });
  if (first) {
    row.append(face(m.name, m.user_id), h("div", { class: "who" },
      h("b", {}, m.name),
      h("time", { datetime: date.toISOString() }, clock.format(date))));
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
  row.append(h("div", { class: "body" }, format(m.body), m.edited ? h("span", { class: "edited" }, " (edited)") : ""));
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

let lastTyping = 0;
$("draft").oninput = () => {
  fitDraft();
  if ($("draft").value && Date.now() - lastTyping > 3000) {
    lastTyping = Date.now();
    ask("typing", { channel: current }).catch(() => {});
  }
};
$("draft").onkeydown = (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
};
$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const channel = current;
  const body = $("draft").value;
  if (!body.trim()) return;
  $("draft").value = "";
  fitDraft();
  lastTyping = 0;
  try {
    await ask("msg.send", { channel, body });
    $("log").scrollTop = $("log").scrollHeight;
  } catch (error) {
    toast(error.message);
    // Give the text back so nothing is lost.
    if (current === channel && !$("draft").value) { $("draft").value = body; fitDraft(); }
    else if (current !== channel) drafts.set(channel, body);
  }
};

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
  for (const [name, until] of typing) if (until < Date.now()) typing.delete(name);
  const names = [...typing.keys()];
  $("typing").textContent = !names.length ? ""
    : names.length === 1 ? `${names[0]} is typing…`
    : names.length < 4 ? `${names.join(", ")} are typing…` : "Several people are typing…";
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
onForm("dm", async (form) => {
  const names = form.names.value.split(",").map((n) => n.trim()).filter(Boolean);
  const { channel } = await ask("dm.open", { names });
  $("d-dm").close();
  enterChat(channel);
});
onForm("browse", async (form) => {
  const found = await ask("server.browse", { q: form.q.value });
  $("browse-list").replaceChildren(...found.map((s) => h("div", { class: "listing" },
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
function channelDialog(server, channel, kind = "text") {
  channelEdit = { server: server.id, channel: channel?.id };
  const form = openDialog("d-channel").querySelector("form");
  $("channel-title").textContent = channel ? "Edit channel" : `New channel in ${server.name}`;
  $("channel-kind").hidden = Boolean(channel);
  $("channel-delete").hidden = !channel;
  form.role.replaceChildren(h("option", { value: "" }, "Everyone in the server"),
    ...server.roles.map((r) => h("option", { value: String(r.id) }, `Only ${r.name} and channel managers`)));
  form.kind.value = kind;
  if (channel) {
    form.name.value = channel.name;
    form.role.value = channel.role_id ?? "";
  }
}
onForm("channel", async (form) => {
  const role = form.role.value ? Number(form.role.value) : null;
  if (channelEdit.channel) await ask("channel.update", { channel: channelEdit.channel, name: form.name.value, role });
  else await ask("channel.create", { server: channelEdit.server, name: form.name.value, kind: form.kind.value, role });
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

// One person: message, friend, block, roles and moderation.
let memberShown = null;
function memberDialog(user, server) {
  memberShown = { user, server };
  openDialog("d-member");
  drawMember();
}
function drawMember() {
  const { user, server: sid } = memberShown;
  const server = servers.get(sid);
  const member = (server ? server.members : [...(find(current)?.dm?.members ?? []), ...friends]).find((m) => m.id === user);
  if (!member) return $("d-member").close();
  const act = async (op, d) => {
    const error = $("d-member").querySelector(":scope > .error");
    error.textContent = "";
    try { await ask(op, d); drawMember(); } catch (problem) { error.textContent = problem.message; drawMember(); }
  };
  $("member-name").textContent = member.name;
  const parts = [];
  if (user === me.id) parts.push(h("p", {}, "This is you."));
  else {
    const isBlocked = blocked.has(user);
    parts.push(h("div", { class: "row" },
      h("button", {
        class: "primary",
        onclick() { $("d-member").close(); startChat(member.name); },
      }, "Message"),
      !isBlocked && friendButton(member, act),
      h("button", { onclick: () => act("block", { user, on: !isBlocked }) }, isBlocked ? "Unblock" : "Block")));
  }
  if (server) {
    const perms = server.perms;
    const roles = server.roles.filter((r) => perms & 4 || member.roles.includes(r.id));
    parts.push(h("h3", {}, "Roles"));
    if (!roles.length) parts.push(h("p", { class: "hint" }, "Member"));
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
        perms & 32 && h("button", { class: "danger", onclick: remove("member.kick", `Kick ${member.name}?`, "They can come back with an invite.", "Kick") }, "Kick"),
        perms & 64 && h("button", { class: "danger", onclick: remove("member.ban", `Ban ${member.name}?`, "They won't be able to come back until someone lifts the ban.", "Ban") }, "Ban")));
    }
  }
  $("member-body").replaceChildren(...parts);
}

// Server details: invite, settings, roles, bans.
let settingsFor = null;
function serverDialog(id) {
  settingsFor = id;
  openDialog("d-server");
  const s = servers.get(id);
  $("server-title").textContent = s.name;
  const link = h("input", { readonly: true, "aria-label": "Invite link", value: `${location.origin}/invite/${s.invite}`, onfocus: (e) => e.target.select() });
  const parts = [
    s.description && h("p", {}, s.description),
    h("h3", {}, "Invite people"),
    h("div", { class: "row" }, link,
      h("button", {
        async onclick() {
          try { await navigator.clipboard.writeText(link.value); toast("Invite link copied."); }
          catch { link.focus(); toast("Press Ctrl+C to copy the link."); }
        },
      }, "Copy link"),
      s.perms & 1 && h("button", {
        async onclick() {
          if (!(await confirmBox("Make a new invite link?", "The old link will stop working.", "Make new link"))) return;
          const made = await attempt("server.new_invite", { server: id });
          if (made) link.value = `${location.origin}/invite/${made.invite}`;
        },
      }, "New link")),
  ];

  if (s.perms & 1) {
    const form = h("form", {
      async onsubmit(event) {
        event.preventDefault();
        const f = event.target;
        const saved = await attempt("server.update", {
          server: id, name: f.name.value, description: f.description.value,
          public: f.public.checked, antispam: f.antispam.checked,
        });
        if (saved) { $("server-title").textContent = f.name.value; toast("Settings saved."); }
      },
    },
      h("label", {}, "Name", h("input", { name: "name", required: true, maxlength: "50", value: s.name })),
      h("label", {}, "Description", h("input", { name: "description", maxlength: "200", value: s.description })),
      check("public", "Public: anyone can find and join it", s.public),
      check("antispam", "Block messages that look like spam", s.antispam),
      h("div", {}, h("button", { class: "primary" }, "Save settings")));
    parts.push(h("h3", {}, "Settings"), form);
  }
  if (s.perms & 4) parts.push(h("h3", {}, "Roles"), h("div", { id: "role-list" }));
  if (s.perms & 64) parts.push(h("h3", {}, "Banned people"), h("div", { id: "ban-list" }));

  const owner = s.perms & OWNER;
  parts.push(h("h3", {}, owner ? "Delete server" : "Leave server"), h("div", {}, h("button", {
    class: "danger",
    async onclick() {
      const sure = owner
        ? await confirmBox(`Delete ${s.name}?`, "All its channels and messages will be deleted for good.", "Delete server")
        : await confirmBox(`Leave ${s.name}?`, "You'll need an invite to come back unless it's public.", "Leave server");
      if (sure) attempt(owner ? "server.delete" : "server.leave", { server: id });
    },
  }, owner ? "Delete server" : "Leave server")));
  $("server-body").replaceChildren(...parts.filter(Boolean));
  drawRoles();
  if (s.perms & 64) drawBans();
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
  $("ban-list").replaceChildren(...bans.map((b) => h("div", { class: "listing" }, h("div", {}, b.name),
    h("button", { async onclick() { await attempt("ban.remove", { server, user: b.id }); drawBans(); } }, "Lift ban"))));
  if (!bans.length) $("ban-list").append(h("p", { class: "hint" }, "Nobody is banned."));
}
$("d-server").onclose = () => { settingsFor = null; };
$("d-member").onclose = () => { memberShown = null; };

// ---- voice and video -------------------------------------------------------
// Everyone in a room connects straight to everyone else (WebRTC). The server
// only passes along the messages browsers need to find each other.

let call = null; // { channel, mic, video, sharing, muted, peers }

const prefs = { muted: false, deaf: false };

/** Applies the mute and deafen buttons to the current call. */
function applySound() {
  if (call) {
    call.muted = !call.mic || prefs.muted || prefs.deaf;
    if (call.mic) call.mic.enabled = !call.muted;
    for (const peer of call.peers.values()) peer.audio.muted = prefs.deaf;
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
  const mine = { channel, mic: null, video: null, sharing: false, muted: true, peers: new Map() };
  call = mine;
  render();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    mine.mic = stream.getAudioTracks()[0];
  } catch {
    toast("Chatty can't use your microphone, so you're joining to listen.");
  }
  if (call !== mine) { mine.mic?.stop(); return; }
  applySound();
  if (mine.mic) listen(myConn, mine.mic);
  try {
    const { peers } = await ask("voice.join", { channel, muted: mine.muted });
    if (call !== mine) return;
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
  };
  mine.peers.set(conn, peer);
  peer.audio.muted = prefs.deaf;
  $("sound").append(peer.audio);

  pc.onicecandidate = ({ candidate }) => { if (candidate) signal(conn, { candidate }); };
  pc.ontrack = ({ track }) => {
    if (track.kind === "audio") {
      peer.audio.srcObject = new MediaStream([track]);
      peer.audio.play().catch(() => {});
      listen(conn, track);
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
    renderStage();
  };

  if (mine.mic) pc.addTrack(mine.mic, new MediaStream([mine.mic]));
  else pc.addTransceiver("audio", { direction: "recvonly" });
  if (mine.video) peer.videoSender = pc.addTrack(mine.video, new MediaStream([mine.video]));
  return peer;
}

const signal = (to, data) => { ask("voice.signal", { to, data }).catch(() => {}); };

// "Perfect negotiation": if both sides make an offer at once, one gives way.
async function onSignal(conn, { description, candidate }) {
  if (!call) return;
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
$("self-gear").onclick = () => { openDialog("d-me"); $("me-name").textContent = me.name; };
$("call-cam").onclick = async () => {
  if (call.video && !call.sharing) return setVideo(null);
  const mine = call;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
    if (call !== mine) return stream.getTracks().forEach((t) => t.stop());
    setVideo(stream.getVideoTracks()[0], false);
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
  } catch (error) {
    if (error.name !== "NotAllowedError") toast("Screen sharing isn't available in this browser.");
  }
};
$("call-leave").onclick = leaveCall;
$("call-where").onclick = () => open(call.channel);

function setButton(id, name, label, on) {
  const button = $(id);
  button.replaceChildren(icon(name));
  button.title = label;
  button.setAttribute("aria-label", label);
  button.classList.toggle("on", Boolean(on));
}

function renderCallBar() {
  const quiet = prefs.muted || prefs.deaf || Boolean(call && !call.mic);
  $("self-who").replaceChildren(face(me.name, me.id, true), h("span", { class: "two" }, h("span", {}, me.name), h("small", {}, "Online")));
  setButton("self-mic", quiet ? "mic-off" : "mic", quiet ? "Unmute" : "Mute");
  setButton("self-ears", prefs.deaf ? "ears-off" : "ears", prefs.deaf ? "Undeafen" : "Deafen");
  $("self-mic").classList.toggle("off", quiet);
  $("self-ears").classList.toggle("off", prefs.deaf);
  $("call").hidden = !call;
  if (!call) return;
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
  for (const conn of [...tiles.keys()]) if (!users.some((u) => u.conn === conn)) tiles.delete(conn);
  const parts = users.map((u) => {
    let tile = tiles.get(u.conn);
    if (!tile) {
      const label = h("p", {});
      const video = h("video", { autoplay: true, muted: true, playsInline: true });
      tile = { el: h("div", { class: "tile" }, face(u.name, u.id), video, label), video, label };
      tiles.set(u.conn, tile);
    }
    const mine = u.conn === myConn;
    const peer = inHere && !mine ? call.peers.get(u.conn) : null;
    const track = !inHere ? null : mine ? call.video : u.video ? peer?.video?.getVideoTracks()[0] : null;
    if (tile.track !== track) {
      tile.track = track;
      tile.video.srcObject = track ? new MediaStream([track]) : null;
      if (track) tile.video.play().catch(() => {});
    }
    tile.video.hidden = !track;
    const state = peer?.pc.connectionState;
    if (u.muted) tile.el.classList.remove("speaking");
    tile.label.textContent = u.name + (mine ? " (you)" : "") + (u.muted ? ", muted" : "")
      + (state === "failed" ? ", can't connect" : peer && state !== "connected" ? ", connecting…" : "");
    return tile.el;
  });
  if (!users.length) parts.push(h("p", { class: "stage-note" }, inHere ? "Joining…" : "Nobody is here."));
  if (isVoice && !call) {
    parts.push(h("div", { class: "stage-note" }, h("button", { class: "primary", onclick: () => joinCall(current) }, "Join call")));
  }
  // Only touch the page when the set of tiles changes; moving a video pauses it.
  const now = [...stage.children];
  if (parts.length !== now.length || parts.some((p, i) => p !== now[i])) {
    stage.replaceChildren(...parts);
    for (const tile of tiles.values()) if (tile.track) tile.video.play().catch(() => {});
  }
}

window.addEventListener("beforeunload", () => { if (call) endCall(); });
setAuthMode(location.pathname.startsWith("/invite/"));
start();
