'use strict';
// Who is in the bridged server over there (PROTOCOL §16.8): a roster per linked Discord / Fluxer guild, and per server's
// linked Matrix rooms, with each person's status (online / idle / dnd / offline) and activity where the platform says.
// Kept in memory only (never in the database, never sent over s2s), rebuilt after a restart.
//   Discord / Fluxer: with "Show bridged members" on (bridge_settings `<platform>.members`), the bot identifies with the
//     privileged GUILD_MEMBERS + GUILD_PRESENCES intents, asks each linked guild once for everyone (op 8, presences on) and
//     follows GUILD_MEMBER_ADD / UPDATE / REMOVE and PRESENCE_UPDATE. A bot without them in the developer portal is closed
//     with 4014: platform.js drops back to the old intents and `refused` tells the settings page.
//   Matrix: everyone joined to the server's linked rooms (joined_members, again at most every 10 minutes), kept up to date
//     from the m.room.member events /sync already brings; m.presence when that homeserver publishes it (no dnd there).
// Changes reach the server's members as chat_bridged_presence, at most every 3 s per server.
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const store = require('./store');
const PL = require('./platform');
const { err, clean, normalizeOrigin } = require('../util');

const B = () => require('./bridge');
const MX = () => require('./matrix');
const C = () => require('../communities');
const G = () => require('../gateway');

const CAP = 5000; // people kept per roster (past it, the ones online are kept first)
const BIG = 1000; // a guild with more people than this lists only who is online
const ASK_GAP = 30e3; // op 8 for the same guild at most this often
const MATRIX_EVERY = 10 * 60e3;
const FLUSH = 3000;
const PER_FRAME = 200;
const STATUSES = new Set(['online', 'idle', 'dnd', 'offline']);
const ACTIVITY = { 0: 'playing', 1: 'streaming', 2: 'listening', 3: 'watching', 5: 'competing' };
const origin = () => normalizeOrigin(config.publicUrl());

// ---------------------------------------------------------------- the switches
// the instance's: may the Discord / Fluxer bot ask for members (Discord: privileged intents)
const enabledFor = p => store.setting(`${p}.members`) === '1';
const refused = new Set(); // platforms whose gateway said 4014 to the member intents
function setEnabled(p, on) { store.setSetting(`${p}.members`, on ? '1' : null); refused.delete(p); }
// the extra intents the gateway asks for (platform.js); none once the gateway refused them
const MEMBER_INTENTS = 2 | 256; // GUILD_MEMBERS | GUILD_PRESENCES
const extraIntents = p => (enabledFor(p) && !refused.has(p) ? MEMBER_INTENTS : 0);
function onRefused(p) { refused.add(p); for (const k of [...rosters.keys()]) if (k.startsWith(`${p}:`)) rosters.delete(k); }
const state = p => (!enabledFor(p) ? 'off' : refused.has(p) ? 'intents_refused' : 'on');

// a server's: show this bridge's members / their status (bridge_guilds.show_members / show_presence, both on at first)
function ensureCols() {
  store.ensure();
  const raw = db.raw();
  if (ensureCols.done === raw) return;
  const cols = raw.prepare('PRAGMA table_info(bridge_guilds)').all().map(c => c.name);
  if (!cols.includes('show_members')) raw.exec('ALTER TABLE bridge_guilds ADD COLUMN show_members INTEGER NOT NULL DEFAULT 1');
  if (!cols.includes('show_presence')) raw.exec('ALTER TABLE bridge_guilds ADD COLUMN show_presence INTEGER NOT NULL DEFAULT 1');
  ensureCols.done = raw;
}
// the Ember servers a guild's people show in
function bridgesOf(p, gid) {
  ensureCols();
  return db.all('SELECT * FROM bridge_guilds WHERE platform = ? AND guild_id = ? AND enabled = 1 AND show_members = 1', p, String(gid));
}

// ---------------------------------------------------------------- rosters
// key: `${platform}:${guild id}`, or `matrix:${community id}` (a server's Matrix rooms, with its own bot or the homeserver's)
const rosters = new Map(); // key -> { p, gid, members: Map(id -> person), count, asked, session, at, rooms }
function roster(p, gid) {
  const k = `${p}:${gid}`;
  let r = rosters.get(k);
  if (!r) { r = { p, gid: String(gid), members: new Map(), count: 0, asked: 0, session: null, at: 0, rooms: new Map() }; rosters.set(k, r); }
  return r;
}
const big = r => Math.max(r.count, r.members.size) > BIG;

// a Discord / Fluxer activity list -> { activity: { type, name, detail }, custom_status }
function activityOf(list) {
  const a = Array.isArray(list) ? list : [];
  const custom = a.find(x => x && Number(x.type) === 4);
  const other = a.find(x => x && ACTIVITY[Number(x.type)] && x.name);
  const out = {};
  if (other) out.activity = { type: ACTIVITY[Number(other.type)], name: clean(other.name, 80), ...(other.details || other.state ? { detail: clean(other.details || other.state, 100) } : {}) };
  const text = custom && clean(custom.state, 128);
  if (text) out.custom_status = text;
  return out;
}
function personOf(p, m, old = null) {
  const u = m?.user || {};
  if (!u.id) return null;
  return {
    id: String(u.id), username: clean(u.username, 64) || old?.username || null, name: clean(m.nick || u.global_name || u.username, 80) || old?.name || 'someone',
    avatar: u.avatar !== undefined ? (u.avatar ? String(u.avatar).replace(/[^a-z0-9_]/gi, '').slice(0, 40) : null) : old?.avatar ?? null,
    bot: !!(u.bot ?? old?.bot), status: old?.status || 'offline', activity: old?.activity, custom_status: old?.custom_status,
  };
}
function setPresence(person, pr) {
  const st = STATUSES.has(pr?.status) ? pr.status : 'offline';
  const a = st === 'offline' ? {} : activityOf(pr?.activities);
  const before = JSON.stringify([person.status, person.activity, person.custom_status]);
  person.status = st; person.activity = a.activity; person.custom_status = a.custom_status;
  return before !== JSON.stringify([person.status, person.activity, person.custom_status]);
}
// room for one more: past the cap, someone offline makes way (or nobody gets in)
function fits(r, person) {
  if (r.members.has(person.id) || r.members.size < CAP) return true;
  if (person.status === 'offline') return false;
  for (const [id, x] of r.members) if (x.status === 'offline') { r.members.delete(id); return true; }
  return false;
}
const isSelf = (p, id) => {
  if (p === 'matrix') return false;
  const me = B().clients.get(p)?.user?.id;
  return me != null && String(me) === String(id);
};

// ---------------------------------------------------------------- Discord / Fluxer gateway events (bridge.js onEvent)
const asks = []; // op 8 waiting for their turn: { p, gid }
let askTimer = null;
function ask(p, gid) {
  if (!enabledFor(p) || refused.has(p) || !bridgesOf(p, gid).length) return;
  const r = roster(p, gid);
  const cl = B().clientFor(p, gid);
  if (!cl || cl.state !== 'ready') return;
  if (r.session === cl.sessionId && r.asked) return; // once per gateway session
  const wait = r.asked + ASK_GAP - Date.now();
  if (wait > 0) {
    if (!asks.some(x => x.p === p && x.gid === String(gid))) asks.push({ p, gid: String(gid) });
    if (!askTimer) { askTimer = setTimeout(() => { askTimer = null; const list = asks.splice(0); list.forEach(x => ask(x.p, x.gid)); }, wait + 50); askTimer.unref?.(); }
    return;
  }
  if (cl.sendOp(8, { guild_id: String(gid), query: '', limit: 0, presences: true })) { r.asked = Date.now(); r.session = cl.sessionId; }
}
function onDispatch(p, t, d) {
  if (!d || p === 'matrix' || !enabledFor(p)) return;
  const gid = String(d.guild_id || (t === 'GUILD_CREATE' || t === 'GUILD_DELETE' ? d.id : '') || '');
  if (!gid) return;
  if (t === 'GUILD_DELETE') { if (!d.unavailable) rosters.delete(`${p}:${gid}`); return; }
  if (!bridgesOf(p, gid).length) return;
  const r = roster(p, gid);
  const changed = [];
  if (t === 'GUILD_CREATE' || t === 'GUILD_MEMBERS_CHUNK') {
    if (t === 'GUILD_CREATE') r.count = Number(d.member_count) || r.count;
    const pres = new Map((d.presences || []).map(x => [String(x.user?.id), x]));
    for (const m of d.members || []) {
      const person = personOf(p, m, r.members.get(String(m.user?.id)));
      if (!person || isSelf(p, person.id)) continue;
      setPresence(person, pres.get(person.id));
      if (fits(r, person)) r.members.set(person.id, person);
    }
    for (const [id, x] of pres) { const person = r.members.get(id); if (person) setPresence(person, x); }
    r.at = Date.now();
    if (t === 'GUILD_CREATE') { setImmediate(() => ask(p, gid)); return; }
    return changedAll(p, gid);
  }
  if (t === 'GUILD_MEMBER_ADD' || t === 'GUILD_MEMBER_UPDATE') {
    const old = r.members.get(String(d.user?.id));
    const person = personOf(p, d, old);
    if (!person || isSelf(p, person.id)) return;
    if (t === 'GUILD_MEMBER_ADD' && !old) r.count++;
    if (!fits(r, person)) return;
    r.members.set(person.id, person);
    changed.push(person);
  } else if (t === 'GUILD_MEMBER_REMOVE') {
    const id = String(d.user?.id || '');
    if (r.count) r.count--;
    if (r.members.delete(id)) return queue(p, gid, [], [id]);
    return;
  } else if (t === 'PRESENCE_UPDATE') {
    const id = String(d.user?.id || '');
    if (!id || isSelf(p, id)) return;
    let person = r.members.get(id);
    if (!person) { // someone we don't have (past the cap, or before the list came): only worth a look up when they're on
      if (d.status === 'offline') return;
      lookUp(p, gid, id, d);
      return;
    }
    if (d.user?.username) person.username = clean(d.user.username, 64);
    if (d.user && d.user.avatar !== undefined) person.avatar = d.user.avatar ? String(d.user.avatar).replace(/[^a-z0-9_]/gi, '').slice(0, 40) : null;
    if (!setPresence(person, d)) return;
    changed.push(person);
  } else return;
  queue(p, gid, changed, []);
}
// a person seen only through PRESENCE_UPDATE: GET /guilds/:g/members/:u, a few a minute per guild at most
const lookups = new Map(); // gid -> { at, n }
function lookUp(p, gid, id, pr) {
  const now = Date.now(), b = lookups.get(gid) || { at: now, n: 0 };
  if (now - b.at > 60e3) { b.at = now; b.n = 0; }
  if (b.n >= 30) return;
  b.n++; lookups.set(gid, b);
  PL.rest(p, 'GET', `/guilds/${gid}/members/${id}`).then(m => {
    const r = rosters.get(`${p}:${gid}`);
    const person = r && personOf(p, m);
    if (!person) return;
    setPresence(person, pr);
    if (!fits(r, person)) return;
    r.members.set(person.id, person);
    queue(p, gid, [person], []);
  }).catch(() => {});
}
// a guild's whole list changed (a member chunk came): its servers fetch it again
function changedAll(p, gid) {
  clearTimeout(stale.get(`${p}:${gid}`));
  const t = setTimeout(() => {
    stale.delete(`${p}:${gid}`);
    for (const b of bridgesOf(p, gid)) {
      const c = db.get('SELECT id, sid FROM communities WHERE id = ?', b.community_id);
      if (c) G().emit(c.id, { type: 'chat_bridged_members_stale', server: c.sid, platform: p });
    }
  }, 1500);
  t.unref?.();
  stale.set(`${p}:${gid}`, t);
}
const stale = new Map();

// ---------------------------------------------------------------- Matrix (matrix.js calls these from /sync)
const mxKey = cid => `matrix:${cid}`;
// the servers whose linked rooms include this room (on this bot)
function mxServers(bot, roomId) {
  ensureCols();
  return db.all(`SELECT bg.* FROM bridge_channels bc JOIN bridge_guilds bg ON bg.id = bc.bridge_id WHERE bg.platform = 'matrix' AND bg.enabled = 1 AND bg.show_members = 1 AND bc.ext_channel_id = ?`, String(roomId))
    .filter(b => MX().botFor(b.community_id) === bot);
}
// (re)load a server's Matrix people: joined_members of each linked room
async function mxLoad(cid, force = false) {
  const r = roster('matrix', cid);
  if (!force && r.at && Date.now() - r.at < MATRIX_EVERY) return r;
  if (r.loading) return r.loading;
  r.loading = (async () => {
    const bot = MX().botFor(cid);
    const rooms = db.all(`SELECT bc.ext_channel_id FROM bridge_channels bc JOIN bridge_guilds bg ON bg.id = bc.bridge_id WHERE bg.platform = 'matrix' AND bg.community_id = ?`, cid).map(x => x.ext_channel_id);
    const seen = new Map();
    for (const room of rooms) {
      const j = await MX().api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/joined_members`, undefined, { bot }).catch(() => null);
      const set = new Set();
      for (const [uid, v] of Object.entries(j?.joined || {})) {
        if (uid === bot.id) continue;
        set.add(uid);
        if (!seen.has(uid)) seen.set(uid, { id: uid, username: uid, name: clean(v?.display_name, 80) || uid.replace(/^@/, '').split(':')[0], mxc: MX().MXC.test(v?.avatar_url || '') ? v.avatar_url : null, bot: false });
      }
      r.rooms.set(room, set);
    }
    for (const [uid, person] of seen) { const old = r.members.get(uid); if (old) { person.status = old.status; person.custom_status = old.custom_status; } else Object.assign(person, presenceOf(bot, uid)); }
    const list = [...seen.values()].sort((a, b) => (a.status === 'offline') - (b.status === 'offline')).slice(0, CAP);
    r.members = new Map(list.map(x => [x.id, x]));
    r.count = seen.size;
    r.at = Date.now();
    return r;
  })().finally(() => { r.loading = null; });
  return r.loading;
}
// what the homeserver last said about someone's presence (bot.presence, filled from /sync)
const MX_STATUS = { online: 'online', unavailable: 'idle', offline: 'offline' };
function presenceOf(bot, uid) { const x = bot.presence?.get(uid); return x ? { status: x.status, custom_status: x.custom_status } : { status: null }; }
function matrixMember(bot, roomId, ev) {
  if (typeof ev?.state_key !== 'string' || ev.state_key === bot.id) return;
  for (const b of mxServers(bot, roomId)) {
    const r = rosters.get(mxKey(b.community_id));
    if (!r?.at) continue;
    const uid = ev.state_key, set = r.rooms.get(roomId) || new Set();
    r.rooms.set(roomId, set);
    if (ev.content?.membership === 'join') {
      set.add(uid);
      const old = r.members.get(uid);
      const person = { ...(old || presenceOf(bot, uid)), id: uid, username: uid, name: clean(ev.content.displayname, 80) || uid.replace(/^@/, '').split(':')[0], mxc: MX().MXC.test(ev.content.avatar_url || '') ? ev.content.avatar_url : null, bot: false };
      if (!old) r.count++;
      if (old || r.members.size < CAP) { r.members.set(uid, person); queue('matrix', b.community_id, [person], []); }
    } else {
      set.delete(uid);
      if ([...r.rooms.values()].some(s => s.has(uid))) continue; // still in another linked room
      if (r.members.delete(uid)) { r.count = Math.max(0, r.count - 1); queue('matrix', b.community_id, [], [uid]); }
    }
  }
}
function matrixPresence(bot, ev) {
  const uid = ev?.sender;
  if (typeof uid !== 'string' || uid === bot.id) return;
  const st = MX_STATUS[ev.content?.presence] || 'offline';
  const msg = st === 'offline' ? undefined : clean(ev.content?.status_msg, 128) || undefined;
  if (!bot.presence) bot.presence = new Map();
  bot.presence.set(uid, { status: st, custom_status: msg });
  if (bot.presence.size > 20000) bot.presence.delete(bot.presence.keys().next().value);
  for (const [k, r] of rosters) {
    if (!k.startsWith('matrix:') || MX().botFor(Number(r.gid)) !== bot) continue;
    const person = r.members.get(uid);
    if (!person || (person.status === st && person.custom_status === msg)) continue;
    person.status = st; person.custom_status = msg;
    queue('matrix', r.gid, [person], []);
  }
}

// ---------------------------------------------------------------- views
// avatars are fetched (and kept) here the first time someone looks: the key only opens a picture of someone listed
const avatarKeys = new Map(); // key -> { p, id, avatar | mxc, cid }
function avatarUrl(p, person, cid) {
  const src = p === 'matrix' ? person.mxc : person.avatar;
  if (!src) return null;
  const key = crypto.createHash('sha256').update(`${p}\n${person.id}\n${src}`).digest('hex').slice(0, 24);
  if (!avatarKeys.has(key)) { avatarKeys.set(key, { p, id: person.id, src, cid }); if (avatarKeys.size > 50000) avatarKeys.delete(avatarKeys.keys().next().value); }
  return `${origin()}/api/v1/bridge/avatars/${key}`;
}
async function avatar(key, res) {
  const a = avatarKeys.get(String(key));
  if (!a) throw err('not_found', 404);
  const url = a.p === 'matrix' ? await MX().hostAvatar(a.src, MX().botFor(a.cid)) : await B().hostAvatar(a.p, { id: a.id, avatar: a.src });
  if (!url) throw err('not_found', 404);
  res.writeHead(302, { Location: url, 'Cache-Control': 'public, max-age=86400' });
  res.end();
}
const profileUrl = (p, id) => (p === 'discord' ? `https://discord.com/users/${id}` : p === 'matrix' ? `https://matrix.to/#/${id}` : null);
function personView(p, person, cid, withPresence) {
  return {
    id: `${p}:${person.id}`, ext_id: person.id, platform: p, name: person.name, username: person.username, avatar: avatarUrl(p, person, cid),
    ...(person.bot ? { bot: true } : {}), ...(profileUrl(p, person.id) ? { url: profileUrl(p, person.id) } : {}),
    ...(withPresence ? { status: person.status || null, ...(person.activity ? { activity: person.activity } : {}), ...(person.custom_status ? { custom_status: person.custom_status } : {}) } : {}),
  };
}
const nameOf = p => (p === 'matrix' ? 'Matrix' : PL.platform(p)?.name || p);
// GET /servers/:sid/bridged-members: every bridge of the server that shows its members
async function list(sid, me) {
  const { c } = C().memberCommunity(sid, me);
  ensureCols();
  const out = [];
  for (const b of db.all('SELECT * FROM bridge_guilds WHERE community_id = ? AND enabled = 1 AND show_members = 1 ORDER BY id', c.id)) {
    const channels = db.all('SELECT ch.cid FROM bridge_channels bc JOIN channels ch ON ch.id = bc.channel_id WHERE bc.bridge_id = ?', b.id).map(x => x.cid);
    let r = null, why = null;
    if (b.platform === 'matrix') {
      if (!MX().configured(c.id)) why = 'bridge_not_set_up';
      else r = await mxLoad(c.id).catch(() => null);
    } else if (!enabledFor(b.platform)) why = 'members_off';
    else if (refused.has(b.platform)) why = 'intents_refused';
    else { r = rosters.get(`${b.platform}:${b.guild_id}`) || null; if (!r?.members.size) ask(b.platform, b.guild_id); }
    const withPresence = !!b.show_presence;
    const isBig = !!r && big(r);
    let people = r ? [...r.members.values()] : [];
    if (isBig) people = people.filter(x => x.status && x.status !== 'offline');
    if (!withPresence && isBig) people = [];
    out.push({
      platform: b.platform, platform_name: nameOf(b.platform), guild_name: b.platform === 'matrix' ? 'Matrix rooms' : b.guild_name || '', channels, // (a Matrix link's guild_name is its bot)
      presence: withPresence, big: isBig, count: r ? Math.max(r.count, r.members.size) : 0, ...(why ? { unavailable: why } : {}), ...(r && !r.at ? { loading: true } : {}),
      members: people.map(x => personView(b.platform, x, c.id, withPresence)),
    });
  }
  return { server: c.sid, bridges: out };
}

// ---------------------------------------------------------------- live changes: one frame per server every 3 s
const pending = new Map(); // community id -> { platform -> { changed: Map, gone: Set } }
let flushTimer = null;
function queue(p, gid, changed, gone) {
  const targets = p === 'matrix' ? (ensureCols(), db.all("SELECT * FROM bridge_guilds WHERE community_id = ? AND platform = 'matrix' AND enabled = 1 AND show_members = 1", Number(gid))) : bridgesOf(p, gid);
  const r = rosters.get(`${p}:${gid}`);
  for (const b of targets) {
    const per = pending.get(b.community_id) || {};
    const q = per[p] || (per[p] = { changed: new Map(), gone: new Set() });
    q.presence = !!b.show_presence; q.big = !!r && big(r); // (as they are now)
    for (const x of changed) { q.changed.set(x.id, x); q.gone.delete(x.id); }
    for (const id of gone) { q.gone.add(id); q.changed.delete(id); }
    pending.set(b.community_id, per);
  }
  if (!flushTimer && pending.size) { flushTimer = setTimeout(flush, FLUSH); flushTimer.unref?.(); }
}
function flush() {
  flushTimer = null;
  const all = [...pending]; pending.clear();
  for (const [cid, per] of all) {
    const c = db.get('SELECT id, sid FROM communities WHERE id = ?', cid);
    if (!c) continue;
    for (const [p, q] of Object.entries(per)) {
      // a big guild lists who is on: someone going offline there leaves the list
      const gone = [...q.gone];
      let changed = [...q.changed.values()];
      if (q.big) { for (const x of changed) if (x.status === 'offline') gone.push(x.id); changed = changed.filter(x => x.status !== 'offline'); }
      if (!q.presence && !changed.length && !gone.length) continue;
      const views = changed.map(x => personView(p, x, cid, q.presence));
      for (let i = 0; i < Math.max(views.length, gone.length); i += PER_FRAME) {
        G().emit(c.id, { type: 'chat_bridged_presence', server: c.sid, platform: p, members: views.slice(i, i + PER_FRAME), gone: gone.slice(i, i + PER_FRAME).map(id => `${p}:${id}`) });
      }
    }
  }
}

// ---------------------------------------------------------------- settings (Manage server, bridge.js status())
function switches(b) { ensureCols(); const row = db.get('SELECT show_members, show_presence FROM bridge_guilds WHERE id = ?', b.id) || {}; return { show_members: row.show_members !== 0, show_presence: row.show_presence !== 0 }; }
function setSwitches(b, body = {}) {
  ensureCols();
  if ('show_members' in body) db.run('UPDATE bridge_guilds SET show_members = ? WHERE id = ?', body.show_members ? 1 : 0, b.id);
  if ('show_presence' in body) db.run('UPDATE bridge_guilds SET show_presence = ? WHERE id = ?', body.show_presence ? 1 : 0, b.id);
  const c = db.get('SELECT id, sid FROM communities WHERE id = ?', b.community_id);
  if (c) G().emit(c.id, { type: 'chat_bridged_members_stale', server: c.sid, platform: b.platform });
  if (body.show_members && b.platform !== 'matrix') ask(b.platform, b.guild_id);
}
// a bridge was linked / switched on (bridge.js): ask for its people now, the GUILD_CREATE having come long ago
function linked(p, gid, cid) {
  if (p === 'matrix') { rosters.delete(mxKey(cid)); return; }
  ask(p, gid);
}
function unlinked(p, gid, cid) { rosters.delete(p === 'matrix' ? mxKey(cid) : `${p}:${gid}`); }

function reset() { rosters.clear(); pending.clear(); clearTimeout(flushTimer); flushTimer = null; clearTimeout(askTimer); askTimer = null; asks.length = 0; refused.clear(); avatarKeys.clear(); for (const t of stale.values()) clearTimeout(t); stale.clear(); lookups.clear(); }

module.exports = {
  enabledFor, setEnabled, extraIntents, onRefused, state, MEMBER_INTENTS, onDispatch, matrixMember, matrixPresence, list, avatar, switches, setSwitches, linked, unlinked,
  activityOf, reset, flush, ask, BIG, CAP, _rosters: rosters,
};
