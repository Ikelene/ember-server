'use strict';
// What originChats' app can ask of an Ember server (PROTOCOL §21), each done by the function Ember's own requests use, with its checks.
// name: (x: the Conn, p: the packet, s: the server as a map.js Space) -> what is answered (conn.js adds cmd and listener),
// or null when the answer is already out. Errors are Ember's codes, errors.js words them.
// Their protocol of 2026-12-17: every answer's payload is in `val`, people are named by a reference ({ id, username }), and the older
// command names are aliases that answer under their own name, in the same shape (ALIAS at the end).
const auth = require('../auth');
const config = require('../config');
const db = require('../db');
const { err } = require('../util');
const X = require('./index');
const T = require('./map');
const looks = require('./looks');

const C = () => require('../communities');
const M = () => require('../messages');
const mod = () => require('../moderation');
const SL = () => require('./slash');
const str = v => (typeof v === 'string' ? v : '');
const sec = T.sec;
const ID = /^\d{1,15}$/;
const list = (v, max = 10) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]).slice(0, max).map(String);
const size = v => Math.min(Math.max(Math.trunc(Number(v)) || 100, 1), 200);
const statusFor = x => u => X.statusOf(u, x.me);
const SCOPES = ['chat', 'media'];
// an attachment named by its id alone (map.js attachmentOut): the file's address
const fileOf = id => (/^[A-Za-z0-9_-]{4,300}$/.test(str(id)) ? `${new URL(config.publicUrl()).origin}/uploads/${Buffer.from(id, 'base64url').toString()}` : '');

const MODE = { open: 'open', request: 'application', password: 'password', allowlist: 'whitelist', invite: 'invite' };
const accessOf = c => ({ mode: MODE[c.join_policy] || 'invite', has_password: c.join_policy === 'password' });
const ASSETS = { emoji: ['emojis', s => s.emojiList()], sticker: ['stickers', s => s.stickerList()] };
const assets = (s, type) => { const [key, of] = ASSETS[type] || ASSETS.emoji; return { type: ASSETS[type] ? type : 'emoji', [key]: of(s) }; };
const at = (s, ch) => ({ channel: s.channelNames.get(ch.id) });
const shown = (x, s, all) => all.map(m => s.message(m, x.me, x.place));

// ---------- messages_get, which does what five commands did ----------
// start: a message's id (what came before it), or how many of the newest to leave out
function page(x, p, s, ch) {
  const limit = size(p.limit), byId = typeof p.start === 'string' && ID.test(p.start);
  const skip = byId ? 0 : Math.max(0, Math.min(Math.trunc(Number(p.start)) || 0, 1e6));
  let before = byId ? p.start : undefined;
  if (skip) before = db.get('SELECT id FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?', ch.id, skip - 1)?.id ?? 1;
  const h = M().history(ch.cid, x.me, { before, limit });
  return { ...at(s, ch), val: { messages: shown(x, s, h.messages), range: { start: byId ? p.start : skip, end: byId ? p.start : skip + h.messages.length, limit }, at_start: !h.has_more, at_end: !byId && !skip } };
}
// bounds, their way round: below = how many older ones, above = how many newer
function around(x, p, s, ch) {
  const { above, below } = p.bounds && typeof p.bounds === 'object' ? p.bounds : {}, id = String(p.around ?? '').trim();
  const it = x.view(id, ch, s), n = v => Math.max(0, Math.min(Math.trunc(Number(v ?? 50)) || 0, 200));
  const older = n(below) ? M().history(ch.cid, x.me, { before: id, limit: n(below) }) : null, newer = n(above) ? M().history(ch.cid, x.me, { after: id, limit: n(above) }) : null;
  const all = shown(x, s, [...(older?.messages || []), it, ...(newer?.messages || [])]);
  return { ...at(s, ch), val: { messages: all, range: { start: all[0].id, end: all.at(-1).id }, at_start: older ? !older.has_more : false, at_end: newer ? !newer.has_more : false } };
}
function byIds(x, p, s, ch) {
  const got = [];
  for (const id of [...new Set(list(p.ids, 100))]) { try { got.push(s.message(x.view(id, ch, s), x.me, x.place)); } catch (e) { if (!e.code) throw e; } }
  return { ...at(s, ch), val: got };
}
const pinned = (x, p, s, ch) => ({ ...at(s, ch), val: shown(x, s, M().pins(ch.cid, x.me).messages) });
function search(x, p, s) {
  const ch = p.channel ? x.channel(p, s) : null, f = p.filters && typeof p.filters === 'object' ? p.filters : {}, extra = [];
  const any = (parts, params) => extra.push({ sql: parts.length ? `(${parts.join(' OR ')})` : '0', params }); // (nobody / no role of that name: nothing is found)
  const people = v => list(v).map(w => w.replace(/^<@!?([^>]+)>$/, '$1')).map(T.userFrom).filter(Boolean);
  if (list(f.from).length) { const who = people(f.from); any(who.map(() => 'm.user_id = ?'), who.map(u => u.id)); }
  if (list(f.mentions).length) { const who = people(f.mentions); any(who.map(() => 'instr(m.body, ?) > 0'), who.map(u => `<@${u.principal}>`)); }
  if (list(f.mentions_role).length) {
    const want = list(f.mentions_role).map(r => r.replace(/^<@&|^@&?|>$/g, '').toLowerCase()), roles = s.snap.roles.filter(r => want.includes(String(s.roleNames.get(r.id)).toLowerCase()) || want.includes(r.rid));
    any(roles.map(() => "(',' || m.mention_roles || ',') LIKE ?"), roles.map(r => `%,${r.id},%`));
  }
  if (typeof f.pinned === 'boolean') extra.push({ sql: `m.pinned_at IS ${f.pinned ? 'NOT ' : ''}NULL` });
  if (typeof f.edited === 'boolean') extra.push({ sql: `m.edited_at IS ${f.edited ? 'NOT ' : ''}NULL` });
  const when = v => { const n = Number(v); return n > 1e11 ? n : n * 1000; }; // (seconds, or what looks like milliseconds)
  if (Number(f.before) > 0) extra.push({ sql: 'm.created_at < ?', params: [when(f.before)] });
  if (Number(f.after) > 0) extra.push({ sql: 'm.created_at >= ?', params: [when(f.after)] });
  const has = list(f.has).map(h => h.toLowerCase()).filter(h => /^(image|video|file|attachment|link|embed|audio|sound)$/.test(h)).map(h => (h === 'attachment' ? 'file' : h));
  // (the filters go first: the query is cut off at 200 characters)
  const q = [f.pinged === true ? 'mentions:me' : '', ...has.map(h => `has:${h}`), str(p.query).trim()].filter(Boolean).join(' ');
  return { ...(ch ? at(s, ch) : {}), val: { query: str(p.query), ...x.found(s, q, p.offset, 'results', { extra, cid: ch?.cid || null }) } };
}
const searching = p => !!str(p.query).trim() || (p.filters && typeof p.filters === 'object' && Object.keys(p.filters).length > 0);

// ---------- people ----------
async function users(x, p, s) {
  if (p.banned === true) {
    C().banList(s.c.sid, x.me); // (that is who may see it)
    const out = db.all('SELECT user_id FROM bans WHERE community_id = ? ORDER BY created_at DESC', s.c.id).map(r => auth.userById(r.user_id)).filter(Boolean);
    return { val: out.map(u => s.user(u, () => ({ status: 'offline', text: '' }))) };
  }
  const all = p.online === true ? x.members().filter(u => X.statusOf(u, x.me).status !== 'offline') : x.members();
  await looks.warmUsers(all);
  return { val: all.map(u => s.user(u, statusFor(x))).sort((a, b) => a.username.toLowerCase().localeCompare(b.username.toLowerCase())) };
}
// user_edit: a nickname, a timeout, a ban. Roles and usernames are Ember's to change, not their app's
function edit(x, p, s) {
  const up = p.updates && typeof p.updates === 'object' ? p.updates : null, timeout = p.timeout ?? p.duration;
  if (typeof p.banned === 'boolean') {
    if (up || timeout !== undefined) throw err('bad_request', 400);
    const u = x.person(p.user), was = !!db.get('SELECT 1 FROM bans WHERE community_id = ? AND user_id = ?', s.c.id, u.id);
    C().moderateMember(s.c.sid, x.me, u.principal, p.banned ? 'ban' : 'unban');
    return { val: { user: T.refOf(u), [p.banned ? 'banned' : 'unbanned']: p.banned ? !was : was } };
  }
  const u = p.user ? x.member(p.user, s) : x.me, val = { user: T.refOf(u) };
  if (!up && timeout === undefined) throw err('bad_request', 400);
  if (up && (Object.keys(up).some(k => k !== 'nickname') || !('nickname' in up))) throw err('not_allowed', 403);
  if (timeout !== undefined) {
    const seconds = Math.trunc(Number(timeout)) || 0;
    if (seconds > 0) mod().timeOutBy(s.c.sid, x.me, { user_id: u.principal, seconds, reason: str(p.reason) });
    else if (p.cmd === 'user_timeout') mod().liftTimeout(s.c.sid, x.me, u.principal); // (the old name could lift one with 0)
    else throw err('bad_request', 400);
    Object.assign(val, { timed_out: seconds > 0, duration: seconds });
  }
  if (up) {
    C().setNick(s.c.sid, x.me, Number(u.id) === Number(x.me.id) ? '@me' : u.principal, up.nickname === null ? null : String(up.nickname));
    val.nickname = x.space().user(u, statusFor(x)).nickname || '';
  }
  return { val };
}

const DO = {
  // what their app can take: kept for the connection (the reaction events' names go by it), and nothing is answered
  capabilities: (x, p) => { const v = Array.isArray(p.val) ? p.val : Array.isArray(p.capabilities) ? p.capabilities : null; if (!v) throw err('bad_request', 400); x.reported = new Set(v.filter(n => typeof n === 'string').slice(0, 200)); return null; },
  channels_get: (x, p, s) => ({ val: s.channels(x.me.id) }),
  channel_get: (x, p, s) => ({ val: s.channelView(x.channel(p, s), x.me.id) }),
  roles_get: (x, p, s) => { x.shown.roles = s.roles(); return { val: { payee: null, roles: x.shown.roles } }; }, // (what changes later is told from here: events.js)
  assets_get: (x, p, s) => ({ val: assets(s, p.type) }),
  emoji_list: (x, p, s) => ({ val: assets(s, 'emoji') }),
  sticker_list: (x, p, s) => ({ val: assets(s, 'sticker') }),
  access_get: (x, p, s) => ({ val: accessOf(s.c) }),
  users_get: users,
  users_online: (x, p, s) => users(x, { ...p, online: true }, s),
  users_banned: (x, p, s) => users(x, { ...p, banned: true }, s),
  user_get: async (x, p, s) => { const u = x.member(p.user ?? p.username, s); await looks.warmUsers([u]); return { val: s.user(u, statusFor(x)) }; },
  user_roles_get: (x, p, s) => { const u = x.member(p.user, s), v = s.user(u, statusFor(x)); return { val: { user: T.refOf(u), roles: v.roles, color: v.color } }; },
  status_get: (x, p, s) => { const u = p.user || p.username ? x.member(p.user || p.username, s) : x.me; return { val: { user: T.refOf(u), status: X.statusOf(u, x.me) } }; },
  status_edit: (x, p) => {
    const want = p.status === 'offline' ? 'invisible' : p.status;
    const status = { status: ['online', 'idle', 'dnd', 'invisible'].includes(want) ? want : 'online', text: str(p.text).replace(/\s+/g, ' ').trim().slice(0, 100) };
    X.setStatus(x, status);
    return { val: status };
  },

  // ---------- reading ----------
  unreads_get: (x, p, s) => ({ val: x.unreads(s) }),
  unreads_ack: (x, p, s) => {
    const ch = x.channel(p, s);
    M().markRead(ch.cid, x.me, ID.test(String(p.message_id ?? '')) ? p.message_id : undefined);
    return { ...at(s, ch), val: sec(Date.now()) };
  },
  messages_get: (x, p, s) => {
    if (searching(p)) return search(x, p, s);
    const ch = x.channel(p, s);
    if (p.around !== undefined) return around(x, p, s, ch);
    if (p.ids !== undefined) return byIds(x, p, s, ch);
    if (p.pinned === true) return pinned(x, p, s, ch);
    return page(x, p, s, ch);
  },
  messages_around: (x, p, s) => around(x, p, s, x.channel(p, s)),
  messages_batch: (x, p, s) => byIds(x, p, s, x.channel(p, s)),
  messages_pinned: (x, p, s) => pinned(x, p, s, x.channel(p, s)),
  messages_search: (x, p, s) => search(x, p, s),
  message_get: (x, p, s) => { const ch = x.channel(p, s); return { ...at(s, ch), val: s.message(x.view(String(p.id ?? ''), ch, s), x.me, x.place) }; },
  // the messages that answer this one (their app asks before it lets anyone reply)
  message_replies: (x, p, s) => {
    const ch = x.channel(p, s), id = String(p.id ?? ''), got = [];
    x.view(id, ch, s);
    for (const r of db.all('SELECT id FROM messages WHERE channel_id = ? AND reply_to = ? ORDER BY id LIMIT 100', ch.id, Number(id))) {
      try { got.push(s.message(x.view(String(r.id), ch, s), x.me, x.place)); } catch (e) { if (!e.code) throw e; }
    }
    return { ...at(s, ch), val: got };
  },
  pings_get: (x, p, s) => { const r = x.found(s, 'mentions:me', p.offset, 'messages'); return { val: { offset: r.offset, limit: r.limit, messages: r.messages } }; },

  // ---------- bot slash commands (slash.js): the list, and running one as Ember's own / menu does ----------
  slashes_get: (x, p, s) => { x.shown.slash = SL().list(s, x.me); return { val: x.shown.slash }; },
  slash_use: (x, p, s) => SL().call(x, p, s),

  // ---------- writing: the event everyone gets is the answer too (conn.js echo) ----------
  message_new: async (x, p, s) => {
    const ch = x.channel(p, s), key = /^[\w:.-]{1,100}$/.test(str(p.request_id)) ? `${x.me.id}:${s.c.id}:${p.request_id}` : null;
    const packet = id => { const now = x.space(); return { ...at(now, ch), val: now.message(x.view(String(id), ch, now, true), x.me, x.place) }; };
    const { id, again } = X.once(key, async () => {
      const t = s.textIn(p.content, x.place), reply = p.reply_to && typeof p.reply_to === 'object' ? p.reply_to.id : p.reply_to;
      const files = (Array.isArray(p.attachments) ? p.attachments : []).map(a => ({ url: str(a?.url) || fileOf(a?.id), name: str(a?.name), type: str(a?.type) }));
      const post = () => M().postMessage(x.me, { ch, c: s.c, snap: s.snap }, t.body, { replyTo: reply, attachments: files, scopes: SCOPES, origin: x.origin, ua: x.ua, sticker: t.sticker });
      return (await x.echo(p, (o, m) => o.cmd === 'message_new' && o.val?.id === String(m.id), post, m => packet(m.id))).id;
    });
    const mid = await id;
    return again ? packet(mid) : null; // (it came before, and the answer was late: the same message again)
  },
  // an edit, or (with pinned) a pin
  message_edit: async (x, p, s) => {
    if (typeof p.pinned === 'boolean') return pin(x, p, s, p.pinned);
    const { id, ch } = x.own(p, s), body = s.textIn(p.content, x.place).body;
    await x.echo(p, o => o.cmd === 'message_edit' && o.val?.id === id && o.val.content !== undefined, () => M().editMessage(id, x.me, body, { scopes: SCOPES }), () => {
      const now = x.space();
      return { ...at(now, ch), val: now.message(x.view(id, ch, now, true), x.me, x.place) };
    });
    return null;
  },
  message_delete: async (x, p, s) => {
    const { id, ch } = x.own(p, s);
    await x.echo(p, o => o.cmd === 'message_delete' && o.val === id, () => M().deleteMessage(id, x.me), () => ({ ...at(s, ch), val: id }));
    return null;
  },
  message_pin: (x, p, s) => pin(x, p, s, true),
  message_unpin: (x, p, s) => pin(x, p, s, false),
  reaction_new: (x, p, s) => react(x, p, s, true),
  reaction_delete: (x, p, s) => react(x, p, s, false),
  typing: (x, p, s) => {
    const when = Date.now(), ch = x.channel(p, s);
    x.sock?.emit('message', JSON.stringify({ type: 'chat_typing', channel: ch.cid }));
    return { ...at(s, ch), val: { user: T.refOf(x.me), duration: 6000, ...(Number.isFinite(p.sent_at) ? { sent_at: p.sent_at, server_received_at: sec(when), server_sent_at: sec(Date.now()) } : {}) } };
  },

  // ---------- people ----------
  user_edit: edit,
  user_leave: (x, p, s) => {
    x.leaving = true;
    try { C().leaveServer(s.c.sid, x.me); } catch (e) { x.leaving = false; throw e; }
    auth.revokeSession(x.token);
    x.answer(p, { val: { user: T.refOf(x.me), messages_deleted: 0 } });
    x.end(1000, 'left');
    return null;
  },
  user_kick: (x, p, s) => { const u = x.member(p.user, s); C().moderateMember(s.c.sid, x.me, u.principal, 'kick'); return { val: { user: T.refOf(u), kicked: true } }; },
  report_new: (x, p, s) => {
    const about = p.target_type === 'message' ? { message_id: x.own({ id: p.target_id }, s).id } : { user_id: x.member(p.target_id, s).principal };
    const r = mod().createReport(s.c.sid, x.me, { ...about, reason: str(p.reason) });
    return { val: { id: String(r.report.id), reporter: T.nameOf(x.me), target_type: p.target_type === 'message' ? 'message' : 'user', target_id: String(p.target_id ?? ''), reason: str(p.reason), status: 'open', created_at: sec(Date.now()), resolved_by: null, resolved_at: null } };
  },
};
// the older names: the same command, answered under the name it was asked by
const ALIAS = {
  roles_list: 'roles_get', access_mode_get: 'access_get', users_list: 'users_get', status_set: 'status_edit', slash_list: 'slashes_get', slash_call: 'slash_use',
  reaction_add: 'reaction_new', reaction_remove: 'reaction_delete', message_react_add: 'reaction_new', message_react_remove: 'reaction_delete',
  user_update: 'user_edit', user_timeout: 'user_edit', report_create: 'report_new',
  user_ban: (x, p, s) => edit(x, { user: p.user, banned: true }, s), user_unban: (x, p, s) => edit(x, { user: p.user, banned: false }, s),
};
for (const [old, now] of Object.entries(ALIAS)) DO[old] = typeof now === 'function' ? now : DO[now];

function pin(x, p, s, on) {
  const { id, ch } = x.own(p, s);
  return x.echo(p, o => /^message_(edit|pin|unpin)$/.test(o.cmd) && o.val?.id === id && o.val.pinned === on, () => M().pinMessage(id, x.me, on), () => ({ ...at(s, ch), val: { id, pinned: on } })).then(() => null);
}
async function react(x, p, s, on) {
  const { id, ch } = x.own(p, s), emoji = s.reactionIn(p.emoji, x.place), me = T.refOf(x.me);
  await x.echo(p, o => /^(reaction_(new|delete)|message_react_(add|remove))$/.test(o.cmd) && o.val?.id === id && o.val.user?.id === me.id, () => M().react(id, x.me, emoji, on),
    () => { const r = M().withReactions([M().viewById(Number(id), s.snap)])[0]?.reactions?.find(v => v.emoji === emoji); return { ...at(s, ch), val: { id, emoji: str(p.emoji), user: me, total: r?.count || 0 } }; });
  return null;
}

// the handshake's list: the commands, and what their app may count on (the 2026-12-17 names)
const CAPABILITIES = [...Object.keys(DO), 'ping', 'auth', 'application_new', 'application_submit', 'session_auth_v1', 'user_metadata_v1', 'mention_tokens_v1', 'attachment_upload', 'unreads_update', 'unreads_http_v1',
  'message_pinning', 'message_search', 'user_timeouts', 'user_bans', 'asset_types'];
module.exports = { DO, CAPABILITIES, SCOPES, accessOf, assets };
