'use strict';
// What originChats' app can ask of an Ember server (PROTOCOL §21), each done by the function Ember's own requests use, with its checks.
// name: (x: the Conn, p: the packet, s: the server as a map.js Space) -> what is answered (conn.js adds cmd and listener),
// or null when the answer is already out. Errors are Ember's codes, errors.js words them.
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
const size = v => Math.min(Math.max(Math.trunc(Number(v)) || 50, 1), 100);
const statusFor = x => u => X.statusOf(u, x.me);
const SCOPES = ['chat', 'media'];
// an attachment named by its id alone (map.js attachmentOut): the file's address
const fileOf = id => (/^[A-Za-z0-9_-]{4,300}$/.test(str(id)) ? `${new URL(config.publicUrl()).origin}/uploads/${Buffer.from(id, 'base64url').toString()}` : '');

const MODE = { open: 'open', request: 'application', password: 'password', allowlist: 'whitelist', invite: 'invite' };
const accessOf = c => ({ mode: MODE[c.join_policy] || 'invite', has_password: c.join_policy === 'password' });

const DO = {
  capabilities: () => ({ val: CAPABILITIES }),
  channels_get: (x, p, s) => ({ val: s.channels(x.me.id) }),
  channel_get: (x, p, s) => ({ channel: s.channelView(x.channel(p, s), x.me.id) }),
  roles_list: (x, p, s) => ({ roles: s.roles() }),
  emoji_list: (x, p, s) => ({ emojis: s.emojiList() }),
  sticker_list: (x, p, s) => ({ stickers: s.stickerList() }),
  access_mode_get: (x, p, s) => accessOf(s.c),
  users_list: async (x, p, s) => { const all = x.members(); await looks.warmUsers(all); return { users: all.map(u => s.user(u, statusFor(x))) }; },
  users_online: async (x, p, s) => { const on = x.members().filter(u => X.statusOf(u, x.me).status !== 'offline'); await looks.warmUsers(on); return { users: on.map(u => s.user(u, statusFor(x))) }; },
  user_roles_get: (x, p, s) => { const u = x.member(p.user, s), v = s.user(u, statusFor(x)); return { user: v.username, roles: v.roles, color: v.color }; },
  status_get: (x, p, s) => { const u = p.user || p.username ? x.member(p.user || p.username, s) : x.me; return { username: T.nameOf(u), status: X.statusOf(u, x.me) }; },
  status_set: (x, p) => {
    const want = p.status === 'offline' ? 'invisible' : p.status;
    const status = { status: ['online', 'idle', 'dnd', 'invisible'].includes(want) ? want : 'online', text: str(p.text).replace(/\s+/g, ' ').trim().slice(0, 100) };
    X.setStatus(x, status);
    return { status };
  },

  // ---------- reading ----------
  unreads_get: (x, p, s) => ({ unreads: x.unreads(s) }),
  unreads_ack: (x, p, s) => {
    const ch = x.channel(p, s);
    M().markRead(ch.cid, x.me, ID.test(String(p.message_id ?? '')) ? p.message_id : undefined);
    return { channel: s.channelNames.get(ch.id), last_viewed: sec(Date.now()) };
  },
  // start: a message's id (what came before it), or how many of the newest to leave out
  messages_get: (x, p, s) => {
    const ch = x.channel(p, s), limit = size(p.limit), byId = typeof p.start === 'string' && ID.test(p.start);
    const skip = byId ? 0 : Math.max(0, Math.min(Math.trunc(Number(p.start)) || 0, 1e6));
    let before = byId ? p.start : undefined;
    if (skip) before = db.get('SELECT id FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?', ch.id, skip - 1)?.id ?? 1;
    const h = M().history(ch.cid, x.me, { before, limit });
    return { channel: s.channelNames.get(ch.id), val: h.messages.map(m => s.message(m, x.me, x.place)), range: { start: byId ? p.start : skip, end: byId ? p.start : skip + h.messages.length, limit }, at_start: !h.has_more, at_end: !byId && !skip };
  },
  // bounds, their way round: below = how many older ones, above = how many newer
  messages_around: (x, p, s) => {
    const ch = x.channel(p, s), { above, below } = p.bounds && typeof p.bounds === 'object' ? p.bounds : {}, id = String(p.around ?? '');
    const at = x.view(id, ch, s), n = v => Math.max(0, Math.min(Math.trunc(Number(v ?? 50)) || 0, 100));
    const older = n(below) ? M().history(ch.cid, x.me, { before: id, limit: n(below) }) : null, newer = n(above) ? M().history(ch.cid, x.me, { after: id, limit: n(above) }) : null;
    const all = [...(older?.messages || []), at, ...(newer?.messages || [])].map(m => s.message(m, x.me, x.place));
    return { channel: s.channelNames.get(ch.id), messages: all, range: { start: all[0].id, end: all.at(-1).id }, ...(older ? { at_start: !older.has_more } : {}), ...(newer ? { at_end: !newer.has_more } : {}) };
  },
  message_get: (x, p, s) => { const ch = x.channel(p, s); return { channel: s.channelNames.get(ch.id), message: s.message(x.view(String(p.id ?? ''), ch, s), x.me, x.place) }; },
  messages_batch: (x, p, s) => {
    const ch = x.channel(p, s), got = [];
    for (const id of list(p.ids, 50)) { try { got.push(s.message(x.view(id, ch, s), x.me, x.place)); } catch (e) { if (!e.code) throw e; } }
    return { channel: s.channelNames.get(ch.id), messages: got };
  },
  // the messages that answer this one (their app asks before it lets anyone reply)
  message_replies: (x, p, s) => {
    const ch = x.channel(p, s), id = String(p.id ?? ''), got = [];
    x.view(id, ch, s);
    for (const r of db.all('SELECT id FROM messages WHERE channel_id = ? AND reply_to = ? ORDER BY id LIMIT 100', ch.id, Number(id))) {
      try { got.push(s.message(x.view(String(r.id), ch, s), x.me, x.place)); } catch (e) { if (!e.code) throw e; }
    }
    return { channel: s.channelNames.get(ch.id), val: got };
  },
  messages_pinned: (x, p, s) => { const ch = x.channel(p, s); return { channel: s.channelNames.get(ch.id), messages: M().pins(ch.cid, x.me).messages.map(m => s.message(m, x.me, x.place)) }; },
  messages_search: (x, p, s) => {
    const ch = p.channel ? x.channel(p, s) : null, f = p.filters && typeof p.filters === 'object' ? p.filters : {}, extra = [];
    const any = (parts, params) => extra.push({ sql: parts.length ? `(${parts.join(' OR ')})` : '0', params }); // (nobody / no role of that name: nothing is found)
    const people = v => list(v).map(T.userFrom).filter(Boolean);
    if (list(f.from).length) { const who = people(f.from); any(who.map(() => 'm.user_id = ?'), who.map(u => u.id)); }
    if (list(f.mentions).length) { const who = people(f.mentions); any(who.map(() => 'instr(m.body, ?) > 0'), who.map(u => `<@${u.principal}>`)); }
    if (list(f.mentions_role).length) {
      const want = list(f.mentions_role).map(r => r.toLowerCase()), roles = s.snap.roles.filter(r => want.includes(String(s.roleNames.get(r.id)).toLowerCase()) || want.includes(r.rid));
      any(roles.map(() => "(',' || m.mention_roles || ',') LIKE ?"), roles.map(r => `%,${r.id},%`));
    }
    if (typeof f.pinned === 'boolean') extra.push({ sql: `m.pinned_at IS ${f.pinned ? 'NOT ' : ''}NULL` });
    if (typeof f.edited === 'boolean') extra.push({ sql: `m.edited_at IS ${f.edited ? 'NOT ' : ''}NULL` });
    if (Number(f.before) > 0) extra.push({ sql: 'm.created_at < ?', params: [Number(f.before) * 1000] });
    if (Number(f.after) > 0) extra.push({ sql: 'm.created_at >= ?', params: [Number(f.after) * 1000] });
    const has = list(f.has).map(h => h.toLowerCase()).filter(h => /^(image|video|file|link|embed|audio|sound)$/.test(h));
    // (the filters go first: the query is cut off at 200 characters)
    const q = [f.pinged === true ? 'mentions:me' : '', ...has.map(h => `has:${h}`), str(p.query)].filter(Boolean).join(' ');
    return { ...x.found(s, q, p.offset, 'results', { extra, cid: ch?.cid || null }), query: str(p.query) };
  },
  pings_get: (x, p, s) => x.found(s, 'mentions:me', p.offset, 'messages'),

  // ---------- bot slash commands (slash.js): the list, and running one as Ember's own / menu does ----------
  slash_list: (x, p, s) => ({ commands: SL().list(s, x.me) }),
  slash_call: (x, p, s) => SL().call(x, p, s),

  // ---------- writing: the event everyone gets is the answer too (conn.js echo) ----------
  message_new: async (x, p, s) => {
    const ch = x.channel(p, s), key = /^[\w:.-]{1,100}$/.test(str(p.request_id)) ? `${x.me.id}:${s.c.id}:${p.request_id}` : null;
    const packet = id => { const now = x.space(); return { channel: now.channelNames.get(ch.id), message: now.message(x.view(String(id), ch, now, true), x.me, x.place) }; };
    const { id, again } = X.once(key, async () => {
      const t = s.textIn(p.content, x.place), reply = p.reply_to && typeof p.reply_to === 'object' ? p.reply_to.id : p.reply_to;
      const files = (Array.isArray(p.attachments) ? p.attachments : []).map(a => ({ url: str(a?.url) || fileOf(a?.id), name: str(a?.name), type: str(a?.type) }));
      const post = () => M().postMessage(x.me, { ch, c: s.c, snap: s.snap }, t.body, { replyTo: reply, attachments: files, scopes: SCOPES, origin: x.origin, ua: x.ua, sticker: t.sticker });
      return (await x.echo(p, (o, m) => o.cmd === 'message_new' && o.message.id === String(m.id), post, m => packet(m.id))).id;
    });
    const mid = await id;
    return again ? packet(mid) : null; // (it came before, and the answer was late: the same message again)
  },
  message_edit: async (x, p, s) => {
    const { id, ch } = x.own(p, s), body = s.textIn(p.content, x.place).body;
    await x.echo(p, o => o.cmd === 'message_edit' && o.id === id, () => M().editMessage(id, x.me, body, { scopes: SCOPES }), () => {
      const now = x.space(), message = now.message(x.view(id, ch, now, true), x.me, x.place);
      return { id, channel: now.channelNames.get(ch.id), content: message.content, message };
    });
    return null;
  },
  message_delete: async (x, p, s) => {
    const { id, ch } = x.own(p, s);
    await x.echo(p, o => o.cmd === 'message_delete' && o.id === id, () => M().deleteMessage(id, x.me), () => ({ id, channel: s.channelNames.get(ch.id) }));
    return null;
  },
  message_pin: (x, p, s) => pin(x, p, s, true),
  message_unpin: (x, p, s) => pin(x, p, s, false),
  reaction_add: (x, p, s) => react(x, p, s, true),
  reaction_remove: (x, p, s) => react(x, p, s, false),
  typing: (x, p, s) => {
    const at = Date.now(), ch = x.channel(p, s);
    x.sock?.emit('message', JSON.stringify({ type: 'chat_typing', channel: ch.cid }));
    return { user: T.nameOf(x.me), channel: s.channelNames.get(ch.id), ...(Number.isFinite(p.sent_at) ? { sent_at: p.sent_at, server_received_at: sec(at), server_sent_at: sec(Date.now()) } : {}) };
  },

  // ---------- people ----------
  user_update: (x, p, s) => {
    const u = p.user ? x.member(p.user, s) : x.me, up = p.updates && typeof p.updates === 'object' ? p.updates : {};
    if (!('nickname' in up)) throw err('not_allowed', 403);
    C().setNick(s.c.sid, x.me, Number(u.id) === Number(x.me.id) ? '@me' : u.principal, up.nickname === null ? null : String(up.nickname));
    const v = x.space().user(u, statusFor(x));
    return { user: v.username, updates: { nickname: v.nickname } };
  },
  user_leave: (x, p, s) => {
    x.leaving = true;
    try { C().leaveServer(s.c.sid, x.me); } catch (e) { x.leaving = false; throw e; }
    auth.revokeSession(x.token);
    x.answer(p, { username: T.nameOf(x.me) });
    x.end(1000, 'left');
    return null;
  },
  user_kick: (x, p, s) => { const u = x.member(p.user, s); C().moderateMember(s.c.sid, x.me, u.principal, 'kick'); return { user: T.nameOf(u), kicked: true }; },
  user_ban: (x, p, s) => { const u = x.person(p.user); C().moderateMember(s.c.sid, x.me, u.principal, 'ban'); return { user: T.nameOf(u), banned: true }; },
  user_unban: (x, p, s) => { const u = x.person(p.user); C().moderateMember(s.c.sid, x.me, u.principal, 'unban'); return { user: T.nameOf(u), unbanned: true }; },
  users_banned: (x, p, s) => ({ users: C().banList(s.c.sid, x.me).bans.map(b => b.user && T.nameOf(b.user)).filter(Boolean) }),
  user_timeout: (x, p, s) => {
    const u = x.member(p.user, s), seconds = Math.trunc(Number(p.timeout ?? p.duration)) || 0;
    if (seconds > 0) mod().timeOutBy(s.c.sid, x.me, { user_id: u.principal, seconds, reason: str(p.reason) }); else mod().liftTimeout(s.c.sid, x.me, u.principal);
    return { user: T.nameOf(u), timeout: seconds };
  },
  report_create: (x, p, s) => {
    const about = p.target_type === 'message' ? { message_id: x.own({ id: p.target_id }, s).id } : { user_id: x.member(p.target_id, s).principal };
    const r = mod().createReport(s.c.sid, x.me, { ...about, reason: str(p.reason) });
    return { report: { id: r.report.id, status: 'open' } };
  },
};
DO.message_react_add = DO.reaction_add; DO.message_react_remove = DO.reaction_remove;

function pin(x, p, s, on) {
  const { id, ch } = x.own(p, s);
  M().pinMessage(id, x.me, on);
  return { id, channel: s.channelNames.get(ch.id), pinned: on };
}
async function react(x, p, s, on) {
  const { id, ch } = x.own(p, s), emoji = s.reactionIn(p.emoji, x.place), from = T.nameOf(x.me);
  await x.echo(p, o => /^reaction_(add|remove)$/.test(o.cmd) && o.id === id && o.from === from, () => M().react(id, x.me, emoji, on), () => ({ id, channel: s.channelNames.get(ch.id), emoji: str(p.emoji), from, global: true }));
  return null;
}

const CAPABILITIES = [...Object.keys(DO), 'ping', 'auth', 'application_submit', 'session_auth_v1', 'user_metadata_v1', 'mention_tokens_v1', 'attachment_upload', 'unreads_update'];
module.exports = { DO, CAPABILITIES, SCOPES, accessOf };
