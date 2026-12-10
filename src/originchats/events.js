'use strict';
// What happens in a server: the gateway's frames, in originChats' words (PROTOCOL §21). type: (x: the Conn, f: the frame).
// A frame got here because its person may see it; what their app has no word for, and channels it can't show, are left out.
const auth = require('../auth');
const X = require('./index');
const T = require('./map');

const sec = T.sec;
// the channel a frame is about, when their app shows it
const of = (x, cid) => { const s = X.spaceOf(x.cid), ch = s?.snap.channels.find(v => v.cid === cid); return ch && T.Space.talks(ch) ? { s, ch, channel: s.channelNames.get(ch.id) } : null; };
const status = x => u => X.statusOf(u, x.me);
const who = f => auth.userByPrincipal(f.user_id);
// (lists are sent again whole, once, when a burst of changes is over)
const channels = x => x.later('channels', s => ({ cmd: 'channels_get', val: s.channels(x.me.id) }));
const roles = x => x.later('roles', s => ({ cmd: 'roles_list', roles: s.roles() }));
const changed = v => ({ cmd: 'user_update', user: v.username, nickname: v.nickname, updates: { nickname: v.nickname }, ...(v.pfp ? { pfp: v.pfp } : {}) });
const pinned = (a, id, on) => ({ cmd: on ? 'message_pin' : 'message_unpin', channel: a.channel, id: String(id), pinned: !!on });

module.exports = {
  chat_message: (x, f) => { const a = of(x, f.message.channel); if (a) x.say({ cmd: 'message_new', channel: a.channel, message: a.s.message(f.message, x.me, x.place) }); },
  chat_message_update: (x, f) => {
    const a = of(x, f.message.channel); if (!a) return;
    const message = a.s.message(f.message, x.me, x.place, { live: true });
    x.updated = { id: message.id, pinned: message.pinned };
    x.say({ cmd: 'message_edit', channel: a.channel, id: message.id, content: message.content, message });
  },
  // a pin is an update and then this, and only this one says that it was about a pin
  chat_pins_update: (x, f) => { const a = of(x, f.channel), m = x.updated; x.updated = null; if (a && m) x.say(pinned(a, m.id, m.pinned)); },
  chat_message_pinned: (x, f) => { const a = of(x, f.channel); if (a) x.say(pinned(a, f.id, f.pinned)); },
  // a bot's private answer to a command this person ran (interactions.js push), and later changes to it; never stored
  chat_interaction_message: (x, f) => {
    const a = f.server === x.sid && of(x, f.channel); if (!a) return;
    if (f.op === 'delete') return x.say({ cmd: 'message_delete', channel: a.channel, id: String(f.message.id) });
    const message = a.s.message(f.message, x.me, x.place, { live: true });
    x.say(f.op === 'create' ? { cmd: 'message_new', channel: a.channel, message } : { cmd: 'message_edit', channel: a.channel, id: message.id, content: message.content, message });
  },
  // the bots' commands changed (one joined, left or registered new ones): the whole list again
  chat_commands_update: x => x.later('slash', s => ({ cmd: 'slash_list', commands: require('./slash').list(s, x.me) })),
  chat_message_delete: (x, f) => { const a = of(x, f.channel); if (a) x.say({ cmd: 'message_delete', channel: a.channel, id: String(f.id) }); },
  chat_reactions: (x, f) => {
    const a = of(x, f.channel); if (!a) return;
    const r = (f.reactions || []).find(v => v.emoji === f.emoji);
    x.say({ cmd: f.add ? 'reaction_add' : 'reaction_remove', channel: a.channel, id: String(f.id), emoji: a.s.reactionOut(f.emoji, x.place), from: T.nameOf({ principal: f.user_id, username: f.username }), total: r?.count || 0, global: true });
  },
  chat_typing: (x, f) => {
    const a = of(x, f.channel), u = a && f.user_id !== x.me.principal && who(f);
    if (!u) return;
    const v = a.s.user(u, () => null);
    x.say({ cmd: 'typing', channel: a.channel, user: v.username, duration: f.typing === false ? 1 : 6000, ...(v.nickname ? { nickname: v.nickname } : {}), ...(v.pfp ? { pfp: v.pfp } : {}) }); // (their app counts it in milliseconds)
  },
  chat_presence: (x, f) => {
    const u = who(f), s = X.spaceOf(x.cid);
    if (!u || !s || u.id === x.me.id) return;
    x.say(f.presence === 'offline' ? { cmd: 'user_disconnect', username: T.nameOf(u) } : { cmd: 'user_connect', user: s.user(u, status(x)) });
  },
  chat_member_update: (x, f) => {
    X.fresh();
    const u = who(f), s = X.spaceOf(x.cid);
    if (!u || !s) return;
    if (['left', 'kicked', 'banned'].includes(f.change)) return x.say({ cmd: 'user_leave', username: T.nameOf(u) });
    const v = s.user(u, status(x));
    if (f.change === 'joined') return x.say({ cmd: 'user_join', user: v });
    x.say({ cmd: 'user_roles_set', user: v.username, roles: v.roles });
    x.say(changed(v));
    if (u.id === x.me.id) channels(x);
  },
  chat_identity_update: (x, f) => {
    X.fresh();
    const u = auth.userByPrincipal(f.user?.id), s = X.spaceOf(x.cid);
    if (!u || !s?.snap.isMember(u.id)) return;
    const v = s.user(u, status(x)), old = f.previous_username && T.nameOf({ principal: u.principal, username: f.previous_username });
    if (!old || old.toLowerCase() === v.username.toLowerCase()) return x.say(changed(v));
    x.say({ cmd: 'user_leave', username: old }); // (people are their names there)
    x.say({ cmd: 'user_join', user: v });
  },
  chat_channels_update: x => channels(x),
  chat_perms_changed: x => { channels(x); roles(x); },
  chat_roles_update: x => { roles(x); channels(x); },
  chat_server_update: x => x.later('server', s => ({ cmd: 'server_update', ...x.info(s.c) })),
  chat_emojis_update: x => x.later('emojis', s => ({ cmd: 'emoji_list', emojis: s.emojiList() })),
  chat_stickers_update: x => x.later('stickers', s => ({ cmd: 'sticker_list', stickers: s.stickerList() })),
  // read on another device. Their app can only take a whole channel as read
  chat_read_sync: (x, f) => { const a = of(x, f.channel); if (a && Number(f.id) >= Number(a.ch.last_message_id)) x.say({ cmd: 'unreads_update', channel: a.channel, last_viewed: sec(Date.now()) }); },
  chat_timeout: (x, f) => x.say({ cmd: 'rate_limit', length: f.until ? Math.max(0, f.until - Date.now()) : 0, ...(f.until ? { reason: `You are timed out on this server${f.reason ? `: ${f.reason}` : ''}.` } : {}) }),
};
