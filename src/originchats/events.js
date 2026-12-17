'use strict';
// What happens in a server: the gateway's frames, in originChats' words (PROTOCOL §21). type: (x: the Conn, f: the frame).
// A frame got here because its person may see it; what their app has no word for, and channels it can't show, are left out.
// Their protocol of 2026-12-17: an event's payload is in `val`, and people in it are references ({ id, username }).
const auth = require('../auth');
const X = require('./index');
const T = require('./map');

const sec = T.sec;
// the channel a frame is about, when their app shows it
const of = (x, cid) => { const s = X.spaceOf(x.cid), ch = s?.snap.channels.find(v => v.cid === cid); return ch && T.Space.talks(ch) ? { s, ch, channel: s.channelNames.get(ch.id) } : null; };
const status = x => u => X.statusOf(u, x.me);
const who = f => auth.userByPrincipal(f.user_id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// (lists are sent again whole, once, when a burst of changes is over)
const channels = x => x.later('channels', s => ({ cmd: 'channels_get', val: s.channels(x.me.id) }));
// roles and slash commands go out as what changed since this connection last saw them (x.shown, kept by commands.js too)
const roles = x => x.later('roles', s => rolesChanged(x, s.roles()));
function rolesChanged(x, now) {
  const before = x.shown.roles || {}, out = [];
  for (const [name, r] of Object.entries(now)) if (!before[name]) out.push({ cmd: 'role_create', val: r }); else if (!same(before[name], r)) out.push({ cmd: 'role_update', val: r });
  for (const [name, r] of Object.entries(before)) if (!now[name]) out.push({ cmd: 'role_delete', val: r });
  const order = o => Object.values(o).sort((a, b) => a.position - b.position).map(r => r.name);
  if (Object.keys(before).length && !same(order(before).filter(n => now[n]), order(now).filter(n => before[n]))) out.push({ cmd: 'role_reorder', val: order(now) });
  x.shown.roles = now;
  return out;
}
function slashChanged(x, now) {
  const before = x.shown.slash || [], key = c => JSON.stringify(c), had = new Set(before.map(key)), has = new Set(now.map(key));
  const gone = before.filter(c => !has.has(key(c))), added = now.filter(c => !had.has(key(c)));
  x.shown.slash = now;
  return [...(gone.length ? [{ cmd: 'slash_remove', val: gone }] : []), ...(added.length ? [{ cmd: 'slash_add', val: added }] : [])];
}
const changed = (u, v) => ({ cmd: 'user_update', val: { user: T.refOf(u), nickname: v.nickname || '', ...(v.pfp ? { pfp: v.pfp } : {}) } });
const pinned = (a, id, on) => ({ cmd: 'message_edit', channel: a.channel, val: { id: String(id), pinned: !!on } });
// their app says which names it takes for reactions (capabilities): reaction_new, or the older message_react_add
const reactionName = (x, add) => (x.reported?.has('reaction_new') || !x.reported?.has('message_react_add') ? (add ? 'reaction_new' : 'reaction_delete') : add ? 'message_react_add' : 'message_react_remove');

module.exports = {
  chat_message: (x, f) => { const a = of(x, f.message.channel); if (a) x.say({ cmd: 'message_new', channel: a.channel, val: a.s.message(f.message, x.me, x.place) }); },
  chat_message_update: (x, f) => {
    const a = of(x, f.message.channel); if (!a) return;
    const message = a.s.message(f.message, x.me, x.place, { live: true });
    x.updated = { id: message.id, pinned: message.pinned };
    x.say({ cmd: 'message_edit', channel: a.channel, val: message });
  },
  // a pin is an update and then this, and only this one says that it was about a pin
  chat_pins_update: (x, f) => { const a = of(x, f.channel), m = x.updated; x.updated = null; if (a && m) x.say(pinned(a, m.id, m.pinned)); },
  chat_message_pinned: (x, f) => { const a = of(x, f.channel); if (a) x.say(pinned(a, f.id, f.pinned)); },
  // a bot's private answer to a command this person ran (interactions.js push), and later changes to it; never stored
  chat_interaction_message: (x, f) => {
    const a = f.server === x.sid && of(x, f.channel); if (!a) return;
    if (f.op === 'delete') return x.say({ cmd: 'message_delete', channel: a.channel, val: String(f.message.id) });
    const message = { ...a.s.message(f.message, x.me, x.place, { live: true }), ephemeral: true };
    x.say({ cmd: f.op === 'create' ? 'message_new' : 'message_edit', channel: a.channel, val: message });
  },
  // the bots' commands changed (one joined, left or registered new ones)
  chat_commands_update: x => x.later('slash', s => slashChanged(x, require('./slash').list(s, x.me))),
  chat_message_delete: (x, f) => { const a = of(x, f.channel); if (a) x.say({ cmd: 'message_delete', channel: a.channel, val: String(f.id) }); },
  chat_reactions: (x, f) => {
    const a = of(x, f.channel); if (!a) return;
    const r = (f.reactions || []).find(v => v.emoji === f.emoji), u = auth.userByPrincipal(f.user_id) || { principal: f.user_id, username: f.username };
    x.say({ cmd: reactionName(x, f.add), channel: a.channel, val: { id: String(f.id), emoji: a.s.reactionOut(f.emoji, x.place), user: T.refOf(u), total: r?.count || 0 } });
  },
  chat_typing: (x, f) => {
    const a = of(x, f.channel), u = a && f.user_id !== x.me.principal && who(f);
    if (u) x.say({ cmd: 'typing', channel: a.channel, val: { user: T.refOf(u), duration: f.typing === false ? 0 : 6000 } }); // (milliseconds; 0: stopped)
  },
  chat_presence: (x, f) => {
    const u = who(f), s = X.spaceOf(x.cid);
    if (!u || !s || u.id === x.me.id) return;
    x.say({ cmd: f.presence === 'offline' ? 'user_disconnect' : 'user_connect', val: s.user(u, status(x)) });
  },
  chat_member_update: (x, f) => {
    X.fresh();
    const u = who(f), s = X.spaceOf(x.cid);
    if (!u || !s) return;
    if (['left', 'kicked', 'banned'].includes(f.change)) return x.say({ cmd: 'user_leave', val: T.refOf(u) });
    const v = s.user(u, status(x));
    if (f.change === 'joined') return x.say({ cmd: 'user_join', val: v });
    x.say({ cmd: 'user_update', val: { user: T.refOf(u), nickname: v.nickname || '', roles: v.roles, color: v.color, gradient: null, ...(v.pfp ? { pfp: v.pfp } : {}) } });
    if (u.id === x.me.id) channels(x);
  },
  chat_identity_update: (x, f) => {
    X.fresh();
    const u = auth.userByPrincipal(f.user?.id), s = X.spaceOf(x.cid);
    if (!u || !s?.snap.isMember(u.id)) return;
    const v = s.user(u, status(x)), old = f.previous_username && T.nameOf({ principal: u.principal, username: f.previous_username });
    if (!old || old.toLowerCase() === v.username.toLowerCase()) return x.say(changed(u, v));
    x.say({ cmd: 'user_leave', val: { id: v.id, username: old } }); // (people are their names there)
    x.say({ cmd: 'user_join', val: v });
  },
  chat_channels_update: x => channels(x),
  chat_perms_changed: x => { channels(x); roles(x); },
  chat_roles_update: x => { roles(x); channels(x); },
  chat_server_update: x => x.later('server', s => ({ cmd: 'server_update', val: { ...x.info(s.c), thread_tags: [] } })),
  // (their server tells nobody when its emojis change; ours does, in the shape assets_get answers)
  chat_emojis_update: x => x.later('emojis', s => ({ cmd: 'assets_get', val: require('./commands').assets(s, 'emoji') })),
  chat_stickers_update: x => x.later('stickers', s => ({ cmd: 'assets_get', val: require('./commands').assets(s, 'sticker') })),
  // read on another device. Their app can only take a whole channel as read
  chat_read_sync: (x, f) => { const a = of(x, f.channel); if (a && Number(f.id) >= Number(a.ch.last_message_id)) x.say({ cmd: 'unreads_update', channel: a.channel, val: sec(Date.now()) }); },
  chat_timeout: (x, f) => x.say({ cmd: 'rate_limit', val: { length: f.until ? Math.max(0, f.until - Date.now()) : 0, ...(f.until ? { reason: `You are timed out on this server${f.reason ? `: ${f.reason}` : ''}.` } : {}) } }),
};
module.exports._test = { rolesChanged, slashChanged };
