'use strict';
// WebSocket gateway (PROTOCOL §7): auth handshake, chat_* frames, per-community fan-out filtered by channel visibility.
const { KIND_NOOKARA, NOOKARA_ID_FIELD } = require('./compat');
const { WebSocketServer } = require('ws');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const { err, limiter, log } = require('./util');
const { P } = require('./perms');

const C = () => require('./communities');
const M = () => require('./messages');
const V = () => require('./voice');
const CL = () => require('./clients');

const subs = new Map();   // communityId -> Set<socket>   (sockets that said chat_hello and whose user is a member)
const byUser = new Map(); // userId -> Set<socket>        (authenticated sockets)
const all = new Set();
let wss = null, heartbeat = null, cfgHooked = false;
const AUTH_TIMEOUT = 10000, IDLE_MS = 60000, MAX_FPS = 30;
const HEARTBEAT_TICK_MS = 15000, PING_AFTER_MS = 15000; // quiet for 15 s: a websocket ping (its pong refreshes lastSeen)

const send = (sock, obj) => { if (sock.readyState === 1) { try { sock.send(JSON.stringify(obj)); } catch { /* closing */ } } };
const authed = sock => sock.bf?.authed;
const RESTRICTED = { error: 'account_restricted', message: 'Ember is switched off for your account.' };

// Nookara switched Ember off / on for this account: its open sockets stop receiving community events and leave voice at once
// (or may say chat_hello again), and are told. Frames from a restricted socket are refused in onFrame.
function restrictionChanged(userId, restricted) {
  for (const sock of byUser.get(Number(userId)) || []) setRestricted(sock, restricted);
}
function setRestricted(sock, restricted) {
  const st = sock.bf;
  if (!!st.restricted === restricted) return;
  st.restricted = restricted;
  if (restricted) {
    st.ready = false;
    for (const [id, set] of subs) { set.delete(sock); if (!set.size) subs.delete(id); }
    if (db.raw()) try { V().leave(sock); } catch (e) { console.error('[gateway] voice leave', e.message); }
    send(sock, { type: 'account_restricted', ...RESTRICTED });
  } else send(sock, { type: 'account_restored' });
}

// every socket of the account hears the community from now on. One that has not finished chat_hello yet (still in its auth, or
// its hello waiting on something) is told at the end of its hello: `joined` is added then, next to what the database says
function subscribe(userId, communityId) {
  for (const sock of byUser.get(Number(userId)) || []) {
    if (sock.bf.ready) { if (!subs.has(communityId)) subs.set(communityId, new Set()); subs.get(communityId).add(sock); }
    else (sock.bf.joined ||= new Set()).add(communityId);
  }
}
function unsubscribe(userId, communityId) {
  for (const sock of byUser.get(Number(userId)) || []) sock.bf.joined?.delete(communityId);
  const set = subs.get(communityId);
  if (!set) return;
  for (const sock of byUser.get(Number(userId)) || []) set.delete(sock);
  if (!set.size) subs.delete(communityId);
}
const dropCommunity = id => subs.delete(id);

// everyone subscribed to the community who may see the event (channel events go only to members who can view that channel)
// quiet: a second copy of an event for other viewers (messages.js emitByHistory): no wake-up pings, no bot dispatch again
function emit(communityId, obj, { except = null, filter = null, quiet = false } = {}) {
  // `__via` (which client a message was sent from) rides along to every member who gets the message; bots get the event without it
  if (obj.type === 'chat_message' && !quiet) { try { require('./wake').onMessage(communityId, obj.message); } catch (e) { console.error('[gateway] wake', e.message); } }
  let via = null;
  if (obj.__via !== undefined) { via = obj.__via; const { __via, ...rest } = obj; obj = rest; }
  // permissions or channels changed: voice calls there are checked again (voice.js recheck: Connect / Speak / Video / Stream)
  if (!quiet && (obj.type === 'chat_perms_changed' || obj.type === 'chat_channels_update')) setImmediate(() => require('./voice').recheck(communityId).catch(e => console.error('[gateway] voice recheck', e.message)));
  if (!quiet) { try { require('./bots').dispatch(communityId, obj); } catch (e) { console.error('[gateway] bots', e.message); } } // bots get the same events (Discord shape)
  const set = subs.get(communityId);
  if (!set?.size) return;
  const isChannels = obj.type === 'chat_channels_update';
  const cid = obj.message?.channel || (!isChannels ? obj.channel : null);
  let snap = null, ch = null;
  if (cid || isChannels) {
    snap = C().snapById(communityId);
    if (!snap) return;
    if (cid) { ch = snap.byCid(cid); if (!ch) return; }
  }
  const memo = new Map();
  for (const sock of set) {
    if (sock === except || sock.readyState !== 1) continue;
    const uid = sock.bf.user.id;
    if (filter && !filter(uid)) continue;
    if (ch) {
      if (!memo.has(uid)) memo.set(uid, snap.canView(ch, uid));
      if (!memo.get(uid)) continue;
    }
    if (isChannels) {
      if (!memo.has(uid)) memo.set(uid, snap.isMember(uid) ? new Set(snap.visible(uid).map(x => x.cid)) : new Set());
      const vis = memo.get(uid);
      send(sock, { ...obj, channels: obj.channels.filter(x => vis.has(x.cid)).map(x => C().viewForWire(x, snap, uid)) }); // (member overwrites only for who manages them)
      continue;
    }
    if (via && obj.message) { send(sock, { ...obj, message: { ...obj.message, via } }); continue; }
    send(sock, obj);
  }
}
const emitWhere = (communityId, obj, pred) => emit(communityId, obj, { filter: pred });
function pushToUser(userId, obj) {
  for (const sock of byUser.get(Number(userId)) || []) send(sock, obj);
  if (obj?.type === 'chat_perms_changed' && obj.server) { // (their roles changed: their voice calls there are checked again)
    const c = db.get('SELECT id FROM communities WHERE sid = ?', String(obj.server));
    if (c) setImmediate(() => require('./voice').recheck(c.id).catch(e => console.error('[gateway] voice recheck', e.message)));
  }
}
function pushToAdmins(obj) { for (const [uid, set] of byUser) { const u = set.values().next().value?.bf?.user; if (u && auth.isAdmin(u)) for (const sock of set) send(sock, obj); } }
// every signed-in client; with `each(user)`, what that client gets is worked out per account (null: nothing)
function broadcastAll(obj, each = null) {
  const per = new Map();
  for (const sock of all) {
    if (!authed(sock)) continue;
    if (!each) { send(sock, obj); continue; }
    const u = sock.bf?.user;
    if (!u) continue;
    if (!per.has(u.id)) per.set(u.id, each(u));
    const out = per.get(u.id);
    if (out) send(sock, out);
  }
}

function closeAll(code, reason) { for (const sock of all) { try { sock.close(code, reason); } catch { /* gone */ } } }
// some people's sockets only (a restored server: its members reconnect, nobody else notices)
function closeUsers(userIds, code, reason, last = null) { for (const uid of userIds) for (const sock of [...(byUser.get(Number(uid)) || [])]) { if (last) send(sock, last); try { sock.close(code, reason); } catch { /* gone */ } } }
const onlineUserIds = () => [...byUser.keys()];
// the public landing page (landing.js): how many people and signed-in sockets, never who
function counts() {
  let online = 0, sockets = 0;
  for (const set of byUser.values()) { sockets += set.size; if (set.values().next().value?.bf?.user?.kind !== 'bot') online++; }
  return { online, connections: sockets }; // online = people (bots left out), connections = every signed-in socket, bots too
}
const isOnline = userId => (byUser.get(Number(userId))?.size || 0) > 0;
// people's connections (PROTOCOL §7.2): member lists say who is connected to this server right now, and a person's communities hear
// when that changes, settled for 2 s like bots (a quick reconnect sends nothing)
const peopleSent = new Set(), peoplePending = new Map();
// connected, or signed up for wake pings while their client sleeps (wake.js, §7.2): both count as here
// (an originChats app that is set to invisible is connected, but nobody is told: bf.hidden, originchats/conn.js)
const present = userId => [...(byUser.get(Number(userId)) || [])].some(s => !s.bf.hidden) || require('./wake').active(userId);
function peopleChanged(userId) {
  userId = Number(userId);
  clearTimeout(peoplePending.get(userId));
  const t = setTimeout(() => {
    peoplePending.delete(userId);
    const on = present(userId);
    if (on === peopleSent.has(userId)) return;
    if (on) peopleSent.add(userId); else peopleSent.delete(userId);
    if (!db.raw()) return;
    const u = auth.userById(userId);
    if (!u || u.kind === 'bot') return;
    try { require('./social/friends').presenceChanged(u, on); } catch (e) { console.error('[gateway] friends presence', e.message); } // PROTOCOL §4c
    for (const c of db.all('SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE m.user_id = ?', userId)) {
      emit(c.id, { type: 'chat_presence', server: c.sid, user_id: u.principal, username: u.username, presence: on ? 'online' : 'offline' });
    }
  }, 2000);
  t.unref?.();
  peoplePending.set(userId, t);
}
const socketsOf = userId => [...(byUser.get(Number(userId)) || [])];

// ---------- frames ----------
const need = type => (/^chat_rtc|^chat_voice/.test(type) ? 'voice' : 'chat');
async function onFrame(sock, msg) {
  const st = sock.bf;
  st.lastSeen = Date.now();
  if (msg.type === 'ping') return send(sock, { type: 'pong' });
  if (!st.authed) {
    if (msg.type !== 'auth') return sock.close(4001, 'auth_required');
    return doAuth(sock, msg);
  }
  if (msg.type === 'auth') return;
  const me = st.user;
  if (me.kind === KIND_NOOKARA) { // staff switched Ember off for the account: re-checked with Nookara at most every 30 s
    const r = await require('./profiles').gate(me).catch(() => !!st.restricted);
    if (r !== !!st.restricted) setRestricted(sock, r);
    if (r && /^(chat_|voice_)/.test(String(msg.type))) return send(sock, { type: 'chat_error', nonce: msg.nonce, request: msg.type, ...RESTRICTED });
  }
  const reply = obj => send(sock, obj);
  try {
    if (/^chat_/.test(String(msg.type)) && !st.scopes.includes(need(msg.type)) && msg.type !== 'chat_hello') {
      return reply({ type: 'chat_error', nonce: msg.nonce, request: msg.type, error: 'insufficient_scope', required_scope: need(msg.type) });
    }
    switch (msg.type) {
      case 'chat_hello': {
        st.ready = true;
        const ids = new Set([...db.all('SELECT community_id FROM members WHERE user_id = ?', me.id).map(r => r.community_id), ...(st.joined || [])]);
        st.joined = null;
        for (const id of ids) { if (!db.get('SELECT 1 FROM members WHERE community_id = ? AND user_id = ?', id, me.id)) continue; if (!subs.has(id)) subs.set(id, new Set()); subs.get(id).add(sock); }
        reply({ type: 'chat_ready', you: auth.userView(me) });
        require('./profiles').lazy(me); // picks up a rename done on Nookara since the last sign-in
        break;
      }
      case 'chat_send': {
        const ctx = C().findChannel(msg.channel, me);
        const hide = st.hideClient || msg.hide_client === true; // (the message says nothing about the app it came from)
        const message = await M().postMessage(me, ctx, msg.message, { replyTo: msg.reply_to, attachments: msg.attachments, signature: msg.signature, scopes: st.scopes, origin: hide ? null : st.origin, ua: hide ? null : st.ua, app: hide ? null : st.app, alias: msg.alias, sticker: msg.sticker, enc: msg.enc, unencrypted: msg.unencrypted });
        reply({ type: 'chat_ack', nonce: msg.nonce, message });
        break;
      }
      case 'chat_typing': {
        const { ch, c, snap } = C().findChannel(msg.channel, me);
        if (C().getSettings(me).share_typing === false || !snap.canPost(ch, me.id)) break; // (only someone who may send there types there)
        const t = Date.now();
        if (t - (st.typingAt || 0) < 1500 && msg.typing !== false) break;
        st.typingAt = t;
        emit(c.id, { type: 'chat_typing', server: c.sid, channel: ch.cid, username: me.username, user_id: me.principal, typing: msg.typing !== false }, { except: sock });
        require('./bridge').typing(ch, msg.typing !== false);
        break;
      }
      case 'voice_sound': { // soundboard: play a sound to everyone in the voice room you're in
        if (!st.scopes.includes('voice')) return reply({ type: 'voice_sound_failed', reason: 'insufficient_scope' });
        const room = V().roomOf(sock), ch = room && V().voiceChannelOf(room);
        if (!ch) return reply({ type: 'voice_sound_failed', reason: 'not_in_voice' });
        if (!C().snapById(ch.community_id).chCan(ch, me.id, P.USE_SOUNDBOARD)) return reply({ type: 'voice_sound_failed', reason: 'no_soundboard_permission' });
        const sb = require('./soundboard'), r = msg.sound && typeof msg.sound === 'object' ? sb.external(me, ch.community_id, msg.sound) : sb.playable(me, msg.sound, ch.community_id);
        if (r.error) return reply({ type: 'voice_sound_failed', reason: r.error });
        for (const s of V().socketsIn(room)) send(s, { type: 'voice_sound', by: me.username, channel: ch.cid, sound: r.sound });
        try { require('./bridge/voice-bridge').playSound(room, r.sound); } catch { /* no bridge: nothing to carry over */ }
        break;
      }
      case 'chat_profile_refresh': require('./profiles').nudge(require('./compat').nookaraIdOf(msg)).catch(() => {}); break; // Ember saw a live Nookara profile change: pull it now
      case 'chat_read': M().markRead(msg.channel, me, msg.message_id ?? msg.id); break;
      // which clients a member is connected with (PROTOCOL §7.1): the person themselves or Manage users holders only
      case 'chat_clients_watch': reply({ type: 'chat_clients', ...CL().watch(sock, me, msg.server, msg.user_id) }); break;
      case 'chat_clients_unwatch': CL().unwatch(sock, me, msg.server ?? null, msg.user_id ?? null); break;
      case 'chat_client_state': CL().setState(sock, msg.state); break;
      default:
        if (/^chat_(rtc|voice)/.test(String(msg.type))) await V().handle(sock, me, msg, reply);
    }
  } catch (e) {
    reply({ type: 'chat_error', nonce: msg.nonce, request: msg.type, error: e.code || 'server_error', ...(e.extra || {}) });
    if (!e.code) console.error('[gateway]', msg.type, e.stack || e.message);
  }
}
function doAuth(sock, msg) {
  const s = auth.resolveSession(msg.session);
  if (!s) return sock.close(4001, 'invalid_session');
  if (s.user.banned) return sock.close(4003, 'banned');
  const st = sock.bf;
  clearTimeout(st.timer);
  Object.assign(st, { authed: true, user: s.user, scopes: s.scopes, app: s.app || null, connectedAt: Date.now(), client: CL().clientInfo(msg.client), mobile: msg.mobile === true, hideClient: msg.hide_client === true }); // (hide_client: Privacy > don't share which app I use)
  if (['active', 'background', 'notifications'].includes(msg.state)) st.clientState = msg.state;
  try { db.run('UPDATE users SET last_connect = ? WHERE id = ?', Date.now(), s.user.id); } catch (e) { console.error('[gateway] last_connect', e.message); }
  if (!byUser.has(s.user.id)) byUser.set(s.user.id, new Set());
  byUser.get(s.user.id).add(sock);
  require('./wake').end(s.user.id); // (connected again: the sleep sign-up is over)
  peopleChanged(s.user.id);
  const admin = auth.isAdmin(s.user), quota = admin ? require('./relay/client').voiceQuota() : null;
  send(sock, { type: 'auth_success', user: auth.userView(s.user), instance_admin: admin, instance_owner: auth.isOwner(s.user), ...(quota ? { voice_quota: quota } : {}) });
  if (s.user.restricted) setRestricted(sock, true); // told right away; stays quiet until Nookara switches it back on
  CL().changed(s.user.id);
}

function onConnection(sock, req) {
  sock.bf = { origin: req?.headers?.origin || null, ua: req?.headers?.['user-agent'] || null, authed: false, ready: false, lastSeen: Date.now(), frames: [] };
  all.add(sock);
  sock.bf.timer = setTimeout(() => { if (!sock.bf.authed) sock.close(4001, 'auth_timeout'); }, AUTH_TIMEOUT);
  const fps = limiter(MAX_FPS, 1000);
  sock.on('message', raw => {
    if (!fps.hit('x')) return sock.close(4008, 'rate_limited');
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    onFrame(sock, msg).catch(e => console.error('[gateway] frame', e.message));
  });
  sock.on('close', () => {
    clearTimeout(sock.bf.timer);
    all.delete(sock);
    const uid = sock.bf.user?.id;
    if (uid != null) {
      const set = byUser.get(uid); set?.delete(sock);
      if (set && !set.size) {
        byUser.delete(uid);
        peopleChanged(uid);
        try { db.run('UPDATE users SET last_online = ? WHERE id = ?', Date.now(), uid); } catch (e) { console.error('[gateway] last_online', e.message); }
      } else if (set) peopleChanged(uid); // (what is left may be a hidden one)
    }
    for (const [id, set] of subs) { set.delete(sock); if (!set.size) subs.delete(id); }
    CL().socketClosed(sock);
    if (uid != null && db.raw()) CL().changed(uid);
    if (db.raw()) try { V().park(sock); } catch (e) { console.error('[gateway] voice leave', e.message); } // (a call survives a short drop: voice.js park / chat_rtc_resume)
  });
  // a websocket pong counts as life too: browsers answer pings themselves, even when a background tab's timers (and so its
  // {"type":"ping"} frames) are throttled to once a minute
  sock.on('pong', () => { sock.bf.lastSeen = Date.now(); });
  sock.on('error', () => {});
}

function attach(httpServer) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  wss.on('connection', onConnection);
  httpServer.on('upgrade', (req, socket, head) => {
    let p = ''; try { p = new URL(req.url, 'http://x').pathname; } catch { /* bad url */ }
    if (p === '/bot/gateway') return require('./bots').handleUpgrade(req, socket, head); // Discord-style bot gateway
    if (p === '/plugin-gateway' || p === '/game-gateway') return require('./plugins').handleUpgrade(req, socket, head); // plugins that draw dynamic channels, PROTOCOL §18 (the old path: Ember Link before 0.3)
    if (require('./originchats').handleUpgrade(req, socket, head, p)) return; // originChats' own app (PROTOCOL §21)
    if (p !== '/gateway') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  heartbeat = setInterval(() => {
    const t = Date.now();
    for (const s of all) {
      if (t - s.bf.lastSeen > IDLE_MS) { s.terminate(); continue; }
      if (t - s.bf.lastSeen >= PING_AFTER_MS && s.readyState === 1) try { s.ping(); } catch { /* closing */ }
    }
  }, HEARTBEAT_TICK_MS);
  heartbeat.unref();
  if (!cfgHooked) { cfgHooked = true; config.events.on('change', () => broadcastAll({ type: 'instance_update', settings: config.publicView() })); }
}
function shutdown(code = 1001, reason = 'shutdown') {
  require('./originchats').shutdown();
  clearInterval(heartbeat);
  closeAll(code, reason);
  require('./bots').shutdown();
  for (const s of all) setTimeout(() => s.terminate(), 500).unref();
  wss?.close();
}

module.exports = { onConnection, restrictionChanged, attach, shutdown, send, subscribe, unsubscribe, dropCommunity, emit, emitWhere, pushToUser, pushToAdmins, broadcastAll, closeAll, closeUsers, onlineUserIds, counts, isOnline, socketsOf, present, peopleChanged };
