'use strict';
// The plugin gateway: ws(s)://INSTANCE/plugin-gateway?v=2 (PROTOCOL §18). One outbound socket per plugin: a Minecraft server with
// Ember Link, or any program that draws dynamic channels. Handshake = an Ed25519 key of its own (trust on first use), then JSON
// frames { op, d, id? }; a frame with an id is answered with `ok` or `error` carrying the same id.
// The old address /game-gateway?v=1 is Ember Link before 0.3: the same handshake, its other frames are in legacy.js.
const { SIGN_CONTEXT, env, GAME_CMD } = require('../compat');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const db = require('../db');
const auth = require('../auth');
const store = require('../bridge/store');
const G = require('./plugins');
const U = require('./ui');
const LEGACY = require('./legacy');
const { err, now, randHex } = require('../util');

const C = () => require('../communities');
const gateway = () => require('../gateway');

const PROTOCOLS = [1, 2];
const HEARTBEAT_MS = 30000;
const MAX_FRAME = 64 * 1024;
const IDENTIFY_TIMEOUT = 15000;
const OFFLINE_GRACE = 60000;
const LIST_FRESH = 3 * 60 * 1000;  // listed only if a heartbeat came in the last 3 minutes
const PAGE = 20;
const RING = 1000;                 // lines kept per log
const MAX_LOGS = 20;               // logs per plugin
const VIEW_MS = 250;               // a channel is drawn at most this often (the newest view wins)
const ACTION_MS = 10000;           // how long someone waits for the plugin after pressing something
const LIMITS = { frames_per_s: 30, messages_per_10s: 40, log_lines_per_s: 60, view_bytes: U.MAX.bytes, state_bytes: G.STATE_MAX, action_ms: ACTION_MS };
// who a plugin can't say it is: these are other parts of Ember
const RESERVED = ['discord', 'fluxer', 'matrix', 'cloudlink', 'github', 'spotify', 'rotur', 'nookara', 'ember'];
// tunable for tests only
const T = { listMinAge: 10000, excessMs: 10000, newPerIpDay: 5, newPerHour: 200, socketsPerIp: 10 };

const sessions = new Map(); // iid -> session (identified sockets only)
const sockets = new Set();
const live = new Map();     // iid -> { online, last_seen, offlineTimer, stopped }
const logs = new Map();     // iid -> Map(log id -> { seq, lines })
const claims = new Map();   // normalised code -> claim
const pending = new Map();  // action req -> { resolve, timer, iid }
const perIp = new Map();    // ip hash -> open sockets
const rate = new Map();     // key -> [times]
let wss = null, sweeper = null;

function hit(key, max, windowMs) {
  const t = now();
  const list = (rate.get(key) || []).filter(x => t - x < windowMs);
  if (list.length >= max) { rate.set(key, list); return false; }
  list.push(t); rate.set(key, list);
  return true;
}
function ipSalt() {
  let s = store.setting('game.ip_salt');
  if (!s) { s = randHex(16); store.setSetting('game.ip_salt', s); }
  return s;
}
const hashIp = ip => crypto.createHash('sha256').update(`${ipSalt()}|${ip}`).digest('hex');
function realIp(req) {
  if (env('TRUST_PROXY') === '1') { const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (x) return x; }
  return String(req.socket?.remoteAddress || '');
}
function frame(sock, op, d, id) {
  if (!sock || sock.readyState !== 1) return false;
  const o = { op, d: d || {} };
  if (id !== undefined) o.id = id;
  try { sock.send(JSON.stringify(o)); return true; } catch { return false; }
}
function close(sock, code, reason = '') { try { sock.close(code, String(reason).slice(0, 120)); } catch { /* gone */ } }
const liveOf = iid => { if (!live.has(iid)) live.set(iid, { online: false, last_seen: 0 }); return live.get(iid); };
const isConnected = iid => !!sessions.get(iid)?.ready;
function send(iid, op, d) { const s = sessions.get(iid); return s?.ready ? frame(s.sock, op, d) : false; }

function setOnline(iid, on) {
  const l = liveOf(iid);
  clearTimeout(l.offlineTimer); l.offlineTimer = null;
  if (l.online === on) return;
  l.online = on;
  l.last_seen = now();
  G.broadcastStatus(iid);
}

// ---------------------------------------------------------------- logs (the newest lines of each, in memory)
function logOf(iid, id) {
  if (!logs.has(iid)) logs.set(iid, new Map());
  const mine = logs.get(iid);
  if (!mine.has(id)) { if (mine.size >= MAX_LOGS) mine.delete(mine.keys().next().value); mine.set(id, { seq: 0, lines: [], sec: 0, inSec: 0, skipped: 0 }); }
  return mine.get(id);
}
// before = a seq: the 200 lines under it
function logLines(iid, id, before) {
  const b = Number(before) || Infinity, lines = (logs.get(iid)?.get(id)?.lines || []).filter(l => l.seq < b);
  return { lines: lines.slice(-200), has_more: lines.length > 200 };
}
function addLines(iid, id, list) {
  const r = logOf(iid, id), t = now(), sec = Math.floor(t / 1000), out = [];
  if (r.sec !== sec) { r.sec = sec; r.inSec = 0; }
  const add = l => { const line = { seq: ++r.seq, ...l }; r.lines.push(line); out.push(line); };
  if (r.skipped && !r.inSec) { add({ t, tone: 'muted', text: `[... ${r.skipped} lines skipped]` }); r.skipped = 0; }
  for (const l of list) {
    const old = l.key && r.lines.find(x => x.key === l.key); // the same key again: that line changes
    if (old) { const line = { ...l, seq: old.seq, t: old.t }; r.lines[r.lines.indexOf(old)] = line; out.push(line); continue; }
    if (r.inSec >= LIMITS.log_lines_per_s) { r.skipped++; continue; }
    r.inSec++;
    add(l);
  }
  if (r.lines.length > RING) r.lines.splice(0, r.lines.length - RING);
  return out;
}

// ---------------------------------------------------------------- claim codes (the alternative to picking from the list)
const CROCK = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const normCode = v => String(v || '').toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
const showCode = c => `${c.slice(0, 4)}-${c.slice(4)}`;
function createClaim({ c, user, cid }) {
  if (!hit(`claim:${user.id}`, 10, 3600000)) throw err('rate_limited', 429);
  let code;
  do {
    let n = BigInt('0x' + crypto.randomBytes(5).toString('hex'));
    code = '';
    for (let i = 0; i < 8; i++) { code = CROCK[Number(n & 31n)] + code; n >>= 5n; }
  } while (claims.has(code));
  claims.set(code, { code, communityId: c.id, userId: Number(user.id), username: user.username, cid: cid || null, exp: now() + 10 * 60 * 1000, state: 'pending', iid: null });
  return { code: showCode(code), command: `${GAME_CMD} link ${showCode(code)}`, expires_at: claims.get(code).exp };
}
function claimState(code, user) {
  const c = claims.get(normCode(code));
  if (!c || c.userId !== Number(user.id)) throw err('claim_not_found', 404);
  if (c.state === 'linked') return { state: 'linked', plugin: G.instanceView(G.instanceRow(c.iid)) };
  if (now() > c.exp) return { state: 'expired' };
  return { state: 'pending', expires_at: c.exp };
}

// ---------------------------------------------------------------- "Connected plugins": the ones no community has yet
function listable(s, t = now()) {
  return s.ready && s.inst && !s.inst.banned && !G.linkOfIid(s.iid) && t - s.lastBeat <= LIST_FRESH && t - s.startedAt >= T.listMinAge;
}
function unclaimed({ tag, q, page } = {}) {
  const t = now();
  const wantTag = G.normTag(tag);
  const query = String(q || '').trim().toLowerCase().slice(0, 60);
  let list = [...sessions.values()].filter(s => listable(s, t));
  if (wantTag) list = list.filter(s => s.tagRaw === wantTag);
  else list = list.filter(s => s.inst.listing !== 'private'); // a "private" plugin only shows up for its pairing tag
  if (query) list = list.filter(s => `${G.nameOf(s.inst)} ${G.appOf(s.inst).name} ${s.inst.about}`.toLowerCase().includes(query));
  list.sort((a, b) => b.startedAt - a.startedAt || (a.iid < b.iid ? -1 : 1));
  if (!wantTag) { // many plugins behind one address (hosting providers): the unfiltered list shows the 20 newest per address
    const seen = new Map();
    list = list.filter(s => { const n = (seen.get(s.ipHash) || 0) + 1; seen.set(s.ipHash, n); return n <= 20; });
  }
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const p = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), pages);
  return {
    plugins: list.slice((p - 1) * PAGE, p * PAGE).map(s => ({ iid: s.iid, app: G.appOf(s.inst), name: G.nameOf(s.inst), about: s.inst.about || '', icon: s.inst.icon_url || null, pairing_tag: s.tag, connected_at: s.startedAt })),
    total, page: p, pages, tag_match: !!wantTag && total > 0,
  };
}

// ---------------------------------------------------------------- which channels the plugin draws
// after any channel change: what is new, changed or gone for it (only the differences)
function syncChannels(iid) {
  const s = sessions.get(iid);
  if (!s?.ready) return;
  if (s.v === 1) { LEGACY.pushConfig(s, frame); return; }
  const list = new Map(G.channelsOf(iid).map(ch => [ch.cid, G.channelInfo(ch)]));
  for (const cid of [...s.channels.keys()]) if (!list.has(cid)) { s.channels.delete(cid); dropView(s, cid); frame(s.sock, 'channel.detached', { channel: cid }); }
  for (const [cid, info] of list) {
    const key = `${info.name}|${info.topic}`, old = s.channels.get(cid);
    s.channels.set(cid, key);
    if (old === undefined) frame(s.sock, 'channel.attached', info);
    else if (old !== key) frame(s.sock, 'channel.updated', info);
  }
}

// ---------------------------------------------------------------- linking (a code typed on its side, or an admin's pick)
function afterLink(s, c, who) {
  frame(s.sock, 'linked', { server_name: c.name, sid: c.sid, linked_by: who.username });
  G.attach(c, s.iid, who.cid);
  gateway().emit(c.id, { type: 'plugin_linked', server: c.sid, plugin: s.iid });
  syncChannels(s.iid);
  return G.instanceView(G.instanceRow(s.iid));
}
// the plugin is pointed at this instance, shows up as connected and unclaimed, and an admin picks it
function linkConnected(c, user, iid, cid) {
  const s = sessions.get(String(iid || ''));
  if (!s || !s.ready || !s.inst) throw err('not_connected', 404);
  if (s.inst.banned) throw err('not_allowed', 403);
  G.link(G.instanceRow(s.iid), { communityId: c.id, userId: user.id });
  return { plugin: afterLink(s, c, { username: user.username, cid }) };
}
function linkFrom(s, d, id) {
  const reply = r => frame(s.sock, 'link_result', r, id);
  if (!hit(`link:${s.iid}`, 5, 10 * 60 * 1000)) return reply({ ok: false, error: 'rate_limited' });
  const claim = claims.get(normCode(d.code));
  if (!claim || claim.state !== 'pending') return reply({ ok: false, error: 'invalid_code' });
  if (now() > claim.exp) return reply({ ok: false, error: 'expired' });
  const c = db.get('SELECT * FROM communities WHERE id = ?', claim.communityId);
  const snap = c && C().snapOf(c);
  if (!snap || !snap.isMember(claim.userId) || !snap.can(claim.userId, require('../perms').P.MANAGE_SERVER)) return reply({ ok: false, error: 'not_allowed' });
  const existing = G.linkOfIid(s.iid);
  if (existing) return reply({ ok: false, error: 'already_linked', server_name: existing.community_id === c.id ? c.name : undefined });
  try { G.link(s.inst, { communityId: c.id, userId: claim.userId }); }
  catch (e) { return reply({ ok: false, error: e.code === 'too_many_plugins' ? 'too_many_instances' : ['already_linked', 'not_allowed'].includes(e.code) ? e.code : 'not_allowed' }); } // (too_many_instances: the name Ember Link knows)
  claim.state = 'linked';
  claim.iid = s.iid;
  reply({ ok: true, server_name: c.name });
  afterLink(s, c, claim);
}

// ---------------------------------------------------------------- someone pressed something: ask the plugin, wait for its answer
function action(iid, d) {
  const s = sessions.get(iid);
  if (!s?.ready || s.v === 1) return Promise.resolve({ ok: false, error: 'offline' });
  const req = crypto.randomBytes(6).toString('base64url');
  return new Promise(resolve => {
    const timer = setTimeout(() => { pending.delete(req); resolve({ ok: false, error: 'timeout' }); }, ACTION_MS);
    timer.unref?.();
    pending.set(req, { resolve, timer, iid });
    frame(s.sock, 'action', { req, ...d });
  });
}
function answered(s, d) {
  const p = pending.get(String(d.req || ''));
  if (!p || p.iid !== s.iid) return;
  pending.delete(String(d.req));
  clearTimeout(p.timer);
  p.resolve({ ...resultOf(d), view: d.view });
}
// { ok, toast, errors, reset } as someone's app gets it (from a plugin, or a bot answering a part under its message)
function resultOf(raw) {
  const d = U.isObj(raw) ? raw : {}, t = d.toast == null ? null : U.isObj(d.toast) ? d.toast : { text: d.toast };
  const errors = U.isObj(d.errors) ? Object.fromEntries(Object.entries(d.errors).slice(0, 50).map(([k, v]) => [k.slice(0, 64), U.str(v, 200)])) : undefined;
  return {
    ok: d.ok !== false, errors, reset: d.reset === true || undefined,
    toast: t && U.str(t.text ?? '', 300).trim() ? { text: U.str(t.text, 300), tone: U.TONES.includes(t.tone) ? t.tone : d.ok === false ? 'danger' : 'success' } : undefined,
  };
}

// ---------------------------------------------------------------- drawing: at most every VIEW_MS per channel, the newest view wins
function drawView(s, cid, raw) {
  const p = s.views.get(cid) || { at: 0, timer: null };
  s.views.set(cid, p);
  if (!p.timer && now() - p.at >= VIEW_MS) { p.at = now(); return { rev: G.setView(s.iid, cid, raw) }; }
  U.cleanView(raw); // (a mistake is said now, not when it is its turn)
  p.next = raw;
  if (!p.timer) p.timer = setTimeout(() => flushView(s, cid), Math.max(0, VIEW_MS - (now() - p.at)));
  p.timer.unref?.();
  return { queued: true };
}
function flushView(s, cid) {
  const p = s.views.get(cid);
  if (!p?.timer) return;
  clearTimeout(p.timer); p.timer = null; p.at = now();
  if (!db.raw()) return;
  try { G.setView(s.iid, cid, p.next); } catch (e) { problem(s.iid, 'view.set', e); }
}
function dropView(s, cid) { const p = s.views.get(cid); if (p) { clearTimeout(p.timer); s.views.delete(cid); } }
const errorOf = (e, op) => ({ code: e.code && e.status ? e.code : 'server_error', message: e.status ? e.extra?.message || e.message : 'Something went wrong on the homeserver.', path: e.extra?.path, op, fatal: false });
// something the plugin sent was wrong, and it isn't waiting for an answer
function problem(iid, op, e) { const s = sessions.get(iid); if (s) frame(s.sock, 'error', errorOf(e, op)); if (!e.status) console.error('[plugins]', op, e); }

// ---------------------------------------------------------------- the socket
function connection(sock, req) {
  const url = new URL(String(req.url || '/'), 'http://x');
  const ipHash = hashIp(realIp(req));
  sockets.add(sock);
  const s = { sock, ipHash, v: 2, channels: new Map(), views: new Map(), iid: null, ready: false, startedAt: now(), lastBeat: now(), tokens: 60, lastFill: now(), excessSince: 0, lastExcess: 0, lastRateErr: 0, flags: null, postQ: Promise.resolve() };
  const n = (perIp.get(ipHash) || 0) + 1;
  perIp.set(ipHash, n);
  sock.on('close', () => onClose(s));
  sock.on('error', () => {});
  if (n > T.socketsPerIp) { close(sock, 4008, 'too many connections from this address'); return; }
  s.v = Number(url.searchParams.get('v') || (url.pathname.startsWith('/game-gateway') ? 1 : 2));
  if (!PROTOCOLS.includes(s.v)) { close(sock, 4007, 'unsupported protocol version'); return; }
  s.nonce = crypto.randomBytes(32).toString('base64url');
  frame(sock, 'hello', { v: s.v, nonce: s.nonce, heartbeat_ms: HEARTBEAT_MS });
  s.identifyTimer = setTimeout(() => { if (!s.ready) close(sock, 4002, 'identify timeout'); }, IDENTIFY_TIMEOUT);
  s.identifyTimer.unref?.();
  sock.on('message', (raw, isBinary) => {
    if (isBinary) { close(sock, 4001, 'text frames only'); return; }
    if (raw.length > MAX_FRAME) { close(sock, 1009, 'frame too big'); return; }
    // token bucket: 30 frames / s, burst 60; 10 s of sustained excess closes the socket (4005)
    const t = now();
    s.tokens = Math.min(60, s.tokens + ((t - s.lastFill) / 1000) * LIMITS.frames_per_s);
    s.lastFill = t;
    if (s.tokens < 1) {
      if (!s.excessSince || t - s.lastExcess > 2000) s.excessSince = t;
      s.lastExcess = t;
      if (t - s.excessSince >= T.excessMs) { close(sock, 4005, 'rate limited'); return; }
      if (t - s.lastRateErr > 5000) { s.lastRateErr = t; frame(sock, 'error', { code: 'rate_limited', message: 'Too many frames - some were dropped.', fatal: false }); }
      return;
    }
    s.tokens -= 1;
    let m;
    try { m = JSON.parse(raw.toString('utf8')); } catch { close(sock, 4001, 'malformed frame'); return; }
    if (!m || typeof m !== 'object' || typeof m.op !== 'string') { close(sock, 4001, 'malformed frame'); return; }
    const d = m.d && typeof m.d === 'object' ? m.d : {};
    if (!s.ready) {
      if (m.op !== 'identify' || s.identifying) { close(sock, 4001, 'identify first'); return; }
      s.identifying = true;
      try { identify(s, d); } catch (e) { console.error('[plugins] identify', e); close(sock, 4000, 'server error'); }
      return;
    }
    s.lastBeat = t;
    liveOf(s.iid).last_seen = t;
    run(s, m.op, d, m.id);
  });
}

// what a plugin says about itself -> columns
const clampStr = (v, n) => G.plainText(v, n);
function about(d, old) {
  const a = U.isObj(d.app) ? d.app : {};
  const id = String(a.id || '');
  if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(id) || RESERVED.includes(id)) return null;
  return {
    platform: id, app: JSON.stringify({ id, name: clampStr(a.name, 40) || id, icon: U.ICONS.has(a.icon) ? a.icon : 'plug' }), name: clampStr(d.name, 80) || clampStr(a.name, 40) || id, about: clampStr(d.about, 200),
    mod_version: clampStr(a.version, 20), listing: (d.listing ?? old?.listing) === 'private' ? 'private' : 'public', motd: '[]', software: '', mc_version: '', public_address: '',
  };
}
function identify(s, d) {
  G.ensure();
  if (Number(d.v) !== s.v) { close(s.sock, 4007, 'unsupported protocol version'); return; }
  let der, key;
  try {
    der = Buffer.from(String(d.key || ''), 'base64');
    key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519' || der.length !== 44) throw new Error('not ed25519');
  } catch { close(s.sock, 4003, 'bad key'); return; }
  const id = G.identityOf(der);
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(`${SIGN_CONTEXT.game}|${s.nonce}|${id.iid}`, 'utf8'), key, Buffer.from(String(d.sig || ''), 'base64')); } catch { ok = false; }
  if (!ok) { close(s.sock, 4003, 'bad signature'); return; }
  const pub = der.toString('base64');
  let inst = G.instanceRow(id.iid);
  if (inst && inst.pubkey !== pub) { close(s.sock, 4003, 'bad key'); return; }
  const fields = s.v === 1 ? LEGACY.about(d) : about(d, inst);
  if (!fields) { close(s.sock, 4009, 'bad app id'); return; }
  if (inst?.banned) { close(s.sock, 4004, 'banned'); return; }
  const t = now();
  if (!inst) {
    // a new identity: 5 per address per day, 200 per hour on the whole instance
    const mine = db.get('SELECT COUNT(*) AS n FROM game_instances WHERE created_ip_hash = ? AND first_seen > ?', s.ipHash, t - 86400e3).n;
    const all = db.get('SELECT COUNT(*) AS n FROM game_instances WHERE first_seen > ?', t - 3600e3).n;
    if (all >= T.newPerHour) console.warn(`[plugins] WARNING: ${T.newPerHour}+ new plugin identities in the last hour - new ones are refused (4008)`);
    if (mine >= T.newPerIpDay || all >= T.newPerHour) { close(s.sock, 4008, 'too many new plugins from this address'); return; }
    const row = { iid: id.iid, pubkey: pub, ...fields, first_seen: t, last_seen: t, created_ip_hash: s.ipHash, last_ip_hash: s.ipHash };
    db.run(`INSERT INTO game_instances (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
  } else {
    const set = { ...fields, last_seen: t, last_ip_hash: s.ipHash };
    db.run(`UPDATE game_instances SET ${Object.keys(set).map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...Object.values(set), inst.id);
  }
  inst = G.instanceRow(id.iid);
  if (s.sock.readyState !== 1) return;
  const old = sessions.get(id.iid); // one session per instance: the newer one wins
  if (old && old !== s) { old.replaced = true; close(old.sock, 4006, 'replaced by a newer session'); }
  clearTimeout(s.identifyTimer);
  Object.assign(s, { iid: id.iid, tag: id.tag, tagRaw: id.tagRaw, inst, ready: true, startedAt: now(), lastBeat: now() });
  sessions.set(id.iid, s);
  s.iconSha = /^[0-9a-f]{64}$/i.test(String(d.icon_sha256 || '')) ? String(d.icon_sha256).toLowerCase() : null;
  const link = G.linkOfIid(id.iid);
  let linked = null;
  if (link) {
    const c = db.get('SELECT * FROM communities WHERE id = ?', link.community_id);
    linked = c ? { server_name: c.name, sid: c.sid, linked_by: link.linked_by ? auth.userById(link.linked_by)?.username || null : null, linked_at: link.linked_at } : null;
  }
  const icon_needed = !!s.iconSha && (s.iconSha !== inst.icon_sha256 || !inst.icon_url);
  if (s.v === 1) frame(s.sock, 'ready', { iid: id.iid, pairing_tag: id.tag, linked, icon_needed, ...LEGACY.flags(s), limits: { frames_per_s: LIMITS.frames_per_s, chat_per_10s: LIMITS.messages_per_10s } });
  else {
    const channels = G.channelsOf(id.iid).map(G.channelInfo);
    for (const c of channels) s.channels.set(c.cid, `${c.name}|${c.topic}`);
    frame(s.sock, 'ready', { v: 2, ui: U.VERSION, iid: id.iid, pairing_tag: id.tag, linked, icon_needed, channels, limits: LIMITS });
  }
  if (!s.iconSha && inst.icon_url) { db.run('UPDATE game_instances SET icon_url = NULL, icon_sha256 = NULL WHERE id = ?', inst.id); inst.icon_url = null; inst.icon_sha256 = null; }
  liveOf(id.iid).stopped = false;
  setOnline(id.iid, true);
  if (!link) require('./setup').connectedChanged();
}

// one frame from an identified plugin. With an id it is answered: `ok`, or `error` saying what was wrong
async function run(s, op, d, id) {
  try {
    const out = await handle(s, op, d, id);
    if (id !== undefined && out !== null) frame(s.sock, 'ok', out || {}, id);
  } catch (e) {
    if (!db.raw()) return; // shutting down
    if (!e.status) console.error('[plugins]', op, e);
    frame(s.sock, 'error', errorOf(e, op), id);
  }
}
// returns what `ok` says, or null when the op has an answer of its own
function handle(s, op, d, id) {
  const iid = s.iid;
  if (op === 'heartbeat') { frame(s.sock, 'heartbeat_ack', { seq: Number(d.seq) || 0 }); return null; }
  if (op === 'icon') { saveIcon(s, d); return undefined; }
  if (op === 'link') { linkFrom(s, d, id); return null; }
  if (op === 'unlink') { G.unlink(iid, 'plugin', null); return undefined; }
  if (s.v === 1) { LEGACY.handle(s, op, d, { hit, frame, live: liveOf(iid) }); return null; }
  switch (op) {
    case 'view.set': {
      const cid = String(d.channel || '');
      if (d.user === undefined) return drawView(s, cid, d.view);
      G.setPersonal(iid, cid, auth.userByPrincipal(String(d.user)), d.view);
      return undefined;
    }
    case 'channel.state': G.setState(iid, d.channel, d.state); return undefined;
    case 'action.result': answered(s, d); return undefined;
    // posted one after the other: a picture that loads slowly holds the ones behind it instead of letting them overtake it
    case 'message.send': {
      if (!hit(`post:${iid}`, LIMITS.messages_per_10s, 10000)) throw err('rate_limited', 429);
      const p = s.postQ.then(() => { flushView(s, String(d.channel || '')); return G.sendMessage(iid, d); });
      s.postQ = p.catch(() => {});
      return p.then(m => ({ id: m.id, channel: m.channel }));
    }
    case 'message.edit': {
      if (!hit(`post:${iid}`, LIMITS.messages_per_10s, 10000)) throw err('rate_limited', 429);
      const p = s.postQ.then(() => { G.editMessage(iid, d); });
      s.postQ = p.catch(() => {});
      return p;
    }
    case 'message.delete': G.deleteMessage(iid, d.id); return undefined;
    case 'log.append': {
      if (!G.linkOfIid(iid)) return undefined;
      if (!U.ID.test(String(d.id || ''))) throw err('bad_log', 400, { message: 'id is required' });
      const lines = (Array.isArray(d.lines) ? d.lines : []).slice(0, 200).map((x, i) => U.cleanLine(x, `lines[${i}]`));
      const out = addLines(iid, String(d.id), lines);
      if (out.length) G.broadcastLog(iid, String(d.id), out);
      return undefined;
    }
    case 'log.clear': logs.get(iid)?.delete(String(d.id)); G.broadcastLog(iid, String(d.id), [], true); return undefined;
    case 'info.update': {
      const f = about({ app: G.appOf(s.inst), name: s.inst.name, about: s.inst.about, ...d, ...(d.app ? { app: { ...G.appOf(s.inst), ...d.app, id: G.appOf(s.inst).id } } : {}) }, s.inst);
      db.run('UPDATE game_instances SET app = ?, name = ?, about = ?, listing = ? WHERE iid = ?', f.app, f.name, f.about, f.listing, iid);
      Object.assign(s.inst, { app: f.app, name: f.name, about: f.about, listing: f.listing });
      return undefined;
    }
    // a line in the community's plugin log that nobody pressed here (a command typed in the plugin's own console)
    case 'audit': {
      const l = G.linkOfIid(iid), text = U.str(d.text ?? '', 1000).trim();
      if (l && text && hit(`audit:${iid}`, 20, 10000)) G.audit(l.community_id, iid, null, 'action', text, 'local', null);
      return undefined;
    }
    case 'offline': liveOf(iid).stopped = true; return undefined; // it is closing for real: no waiting for a quick restart
    default: throw err('bad_op', 400, { message: `Unknown op ${String(op).slice(0, 30)}` });
  }
}

// its icon: a PNG (<= 48 KB, <= 1024 px), kept as sent
function saveIcon(s, d) {
  const fail = () => { db.run('UPDATE game_instances SET icon_url = NULL, icon_sha256 = NULL WHERE iid = ?', s.iid); s.inst.icon_url = null; s.inst.icon_sha256 = null; };
  try {
    const buf = Buffer.from(String(d.png || ''), 'base64');
    if (!buf.length || buf.length > 48 * 1024 || !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || buf.length < 24) return fail();
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    if (!w || !h || w > 1024 || h > 1024) return fail();
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    s.inst.icon_url = G.saveIcon(s.iid, buf, s.iconSha || sha);
    s.inst.icon_sha256 = s.iconSha || sha;
  } catch (e) { console.error('[plugins] icon', e.message); try { fail(); } catch { /* closed */ } }
}

function onClose(s) {
  sockets.delete(s.sock);
  clearTimeout(s.identifyTimer);
  const n = (perIp.get(s.ipHash) || 1) - 1;
  if (n <= 0) perIp.delete(s.ipHash); else perIp.set(s.ipHash, n);
  if (!s.iid || sessions.get(s.iid) !== s) return;
  sessions.delete(s.iid);
  for (const [req, p] of pending) if (p.iid === s.iid) { clearTimeout(p.timer); pending.delete(req); p.resolve({ ok: false, error: 'offline' }); }
  for (const cid of [...s.views.keys()]) flushView(s, cid);
  if (!db.raw()) return; // shutting down
  const l = liveOf(s.iid);
  l.last_seen = now();
  if (!G.linkOfIid(s.iid)) require('./setup').connectedChanged();
  // plugins restart quickly: wait 60 s before calling it offline (unless it said so itself)
  if (l.stopped) { setOnline(s.iid, false); return; }
  clearTimeout(l.offlineTimer);
  l.offlineTimer = setTimeout(() => { if (!sessions.has(s.iid) && db.raw()) setOnline(s.iid, false); }, OFFLINE_GRACE);
  l.offlineTimer.unref?.();
}

// ---------------------------------------------------------------- lifecycle
function handleUpgrade(req, socket, head) {
  if (!wss) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => connection(ws, req));
}
function start() {
  wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  clearInterval(sweeper);
  sweeper = setInterval(() => {
    const t = now();
    for (const [k, v] of rate) if (!v.length || t - v[v.length - 1] > 3600000) rate.delete(k);
    for (const [k, c] of claims) if (t > c.exp + 10 * 60 * 1000) claims.delete(k);
    const ids = [...sessions.values()].filter(x => x.ready).map(x => x.iid);
    for (const iid of ids) { try { db.run('UPDATE game_instances SET last_seen = ? WHERE iid = ?', t, iid); } catch { /* closed */ } } // the 30-day purge goes by it
  }, 5 * 60 * 1000);
  sweeper.unref();
}
function shutdown() {
  clearInterval(sweeper);
  for (const iid of live.keys()) { const l = live.get(iid); clearTimeout(l.offlineTimer); }
  for (const p of pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'offline' }); }
  pending.clear();
  for (const sock of sockets) close(sock, 1001, 'shutdown');
  for (const sock of sockets) setTimeout(() => { try { sock.terminate(); } catch { /* gone */ } }, 500).unref?.();
  for (const s of sessions.values()) for (const cid of [...s.views.keys()]) flushView(s, cid);
  sessions.clear();
  wss?.close();
  wss = null;
}
function forget(iid) { live.delete(iid); logs.delete(iid); }
function sessionOf(iid) { const s = sessions.get(iid); return s?.ready ? { iid, v: s.v, startedAt: s.startedAt, tag: s.tag } : null; }

const _test = { set(o) { Object.assign(T, o); }, reset() { Object.assign(T, { listMinAge: 10000, excessMs: 10000, newPerIpDay: 5, newPerHour: 200, socketsPerIp: 10 }); rate.clear(); }, sessions, claims };

module.exports = {
  resultOf, start, shutdown, handleUpgrade, sessionOf, send, action, problem, logLines, liveOf, syncChannels, unclaimed, createClaim, claimState, linkConnected, isConnected, forget, PROTOCOLS, LIMITS, _test,
};
