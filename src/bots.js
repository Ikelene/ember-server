'use strict';
// Instance-local bot accounts + the Discord-dialect bot API (ported from Nookara's bot module).
// A bot is a user row of kind 'bot' (principal b:<n>, shown with a BOT tag) plus a `bots` row (hashed token, description, public flag).
// Community managers (MANAGE_SERVER) and instance admins create / manage them; a manager adds a bot to the community.
//   REST     INSTANCE/bot/v1/...      Authorization: Bot <token>      (rate limit 150 requests / 10 s per bot)
//   gateway  INSTANCE/bot/gateway     op 10 hello -> op 2 identify -> READY, GUILD_CREATE, MESSAGE_CREATE / UPDATE / DELETE,
//                                     MESSAGE_REACTION_ADD / REMOVE, GUILD_MEMBER_ADD / REMOVE, GUILD_UPDATE, GUILD_DELETE; op 1 heartbeat
//   token    base64url(<bot n>) + '.' + random, stored as sha256
// Ids are numbers like Discord's: guild = the community row id, channel / message / user = row ids, roles = 1000000000 + role row id,
// @everyone = the guild id.
const { BOT_API } = require('./compat');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const managed = require('./managed');
const C = require('./communities');
const uploads = require('./uploads');
const { P } = require('./perms');
const { err, sha256, now, normalizeOrigin, b64url } = require('./util');
const { presence } = require('./bot-presence');
const botVoice = require('./bot-voice');

const M = () => require('./messages');
const ROLE_BASE = 1000000000, MAX_BOTS = 25, NAME = /^[A-Za-z0-9_.-]{2,32}$/, HEARTBEAT = 41250;
const L = require('./limits');
// the server a bots limit is counted in: the one named, else the only one there is, else none (the homeserver's defaults)
const limitCid = sid => (sid ? db.get("SELECT id FROM communities WHERE sid = ? AND kind = 'server'", String(sid))?.id : C.communityCount() === 1 ? db.get("SELECT id FROM communities WHERE kind = 'server'").id : null) ?? null;
const maxBots = cid => Math.min(MAX_BOTS, L.limit('bots', cid) ?? MAX_BOTS);
const origin = () => normalizeOrigin(config.publicUrl());
const apiUrl = () => `${origin()}/bot/v1`;
const gatewayUrl = () => origin().replace(/^http/, 'ws') + '/bot/gateway';

// ---------- accounts ----------
const newToken = userId => `${b64url(String(userId))}.${b64url(crypto.randomBytes(30))}`;
const botRow = id => db.get('SELECT b.*, u.username, u.pfp, u.principal FROM bots b JOIN users u ON u.id = b.user_id WHERE b.user_id = ?', Number(id));
// route params: "b:3" or "3"
const parseId = ref => { const m = /^(?:b:)?(\d{1,15})$/.exec(String(ref || '')); return m ? Number(m[1]) : 0; };
const view = r => ({
  id: r.principal, username: r.username, pfp: r.pfp || null, description: r.description, public: !!r.public,
  servers: db.get('SELECT COUNT(*) AS n FROM members WHERE user_id = ?', r.user_id).n,
  owner: auth.userView(auth.userById(r.owner_id))?.id || null, created_at: r.created_at,
  verified: !!r.gallery_verified, ...(r.gallery_id ? { trusted_in: require('./relay/gallery').trustedIn(r.gallery_id) } : {}), gallery: r.gallery_id ? { id: r.gallery_id, test: !!r.gallery_test } : null, // added from Nookara's bot gallery: its profile / token come from Nookara
});
const managedByGallery = r => { if (r.gallery_id) throw err('gallery_bot_managed', 403); };
// the servers where `me` has Manage server
const managedBy = me => db.all("SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE c.kind = 'server' AND m.user_id = ? ORDER BY c.id", me.id).filter(c => C.snapOf(c).can(me.id, P.MANAGE_SERVER));
// who may make bots: instance admins, or anyone with Manage server in `sid` (no sid: in any server here)
function canManage(me, sid) {
  if (auth.isAdmin(me)) return true;
  if (sid) { const c = db.get("SELECT * FROM communities WHERE sid = ? AND kind = 'server'", String(sid)); return !!c && C.snapOf(c).can(me.id, P.MANAGE_SERVER); }
  return managedBy(me).length > 0;
}
function guard(me, sid) { if (!canManage(me, sid)) throw err('not_allowed', 403); }
// bots are accounts of the whole homeserver: instance admins manage all of them, a server's managers the ones they made.
// (With a single server, as in protocol 1, its managers manage every bot.)
const managesAll = me => auth.isAdmin(me) || (C.communityCount() === 1 && canManage(me));
function own(me, ref) {
  guard(me);
  const r = botRow(parseId(ref));
  if (!r || r.system_sid != null) throw err('bot_not_found', 404); // (a system bot has its own page: system-bots.js)
  if (!managesAll(me) && Number(r.owner_id) !== Number(me.id)) throw err('not_allowed', 403);
  return r;
}
// the manage page lists only bots created on this server; gallery bots (gallery_id set) are managed from Nookara, never here
const mine = (me, sid) => {
  guard(me, sid);
  let rows = managesAll(me) ? db.all('SELECT user_id, owner_id FROM bots WHERE gallery_id IS NULL AND system_sid IS NULL ORDER BY user_id') : db.all('SELECT user_id, owner_id FROM bots WHERE gallery_id IS NULL AND system_sid IS NULL AND owner_id = ? ORDER BY user_id', me.id);
  // a server's Bots page (sid): the bots in that server, and my own bots that are in no server yet (to add them). Not every
  // bot of the homeserver: one homeserver holds many servers, and another server's bots don't belong on this page.
  const cid = sid ? limitCid(sid) : null;
  if (cid != null) {
    const inHere = new Set(db.all('SELECT user_id FROM members WHERE community_id = ?', cid).map(m => m.user_id));
    const inAny = new Set(db.all('SELECT DISTINCT m.user_id FROM members m JOIN bots b ON b.user_id = m.user_id').map(m => m.user_id));
    rows = rows.filter(r => inHere.has(r.user_id) || (Number(r.owner_id) === Number(me.id) && !inAny.has(r.user_id)));
    return { bots: rows.map(r => ({ ...view(botRow(r.user_id)), in_server: inHere.has(r.user_id) })), max: maxBots(cid), used: managed.botCount(cid) };
  }
  return { bots: rows.map(r => view(botRow(r.user_id))), max: maxBots(limitCid(sid)), used: managed.botCount(sid ? limitCid(sid) : null) };
};
function checkName(name, exceptId = 0) {
  if (!NAME.test(name)) throw err('bad_bot_name');
  if (db.get('SELECT 1 FROM users WHERE LOWER(username) = ? AND id <> ?', name.toLowerCase(), exceptId)) throw err('name_taken');
}
function create(me, { name, description, sid } = {}) {
  guard(me, sid);
  name = String(name || '').trim();
  checkName(name);
  const cid = limitCid(sid);
  L.assertRoom('bots', managed.botCount(sid ? cid : null), cid);
  // (MAX_BOTS is per owner: a homeserver holds the bots of all its accounts, so a cap for the whole homeserver would stop everyone)
  if (db.get('SELECT COUNT(*) AS n FROM bots WHERE owner_id = ?', me.id).n >= MAX_BOTS) throw err('too_many_bots');
  const id = db.tx(() => {
    const r = db.run("INSERT INTO users (principal, kind, username, display_name, username_lc, created_at) VALUES ('pending', 'bot', ?, ?, ?, ?)", name, name, name.toLowerCase(), now());
    db.run('UPDATE users SET principal = ? WHERE id = ?', 'b:' + r.lastInsertRowid, r.lastInsertRowid);
    return Number(r.lastInsertRowid);
  });
  const token = newToken(id);
  db.run('INSERT INTO bots (user_id, owner_id, token_hash, description, created_at) VALUES (?, ?, ?, ?, ?)', id, me.id, sha256(token), String(description || '').slice(0, 300), now());
  return { bot: view(botRow(id)), token };
}
function update(me, ref, body = {}) {
  const r = own(me, ref);
  managedByGallery(r);
  if (body.description !== undefined) db.run('UPDATE bots SET description = ? WHERE user_id = ?', String(body.description || '').slice(0, 300), r.user_id);
  if (body.public !== undefined) db.run('UPDATE bots SET public = ? WHERE user_id = ?', body.public ? 1 : 0, r.user_id);
  if (body.name !== undefined) {
    const name = String(body.name || '').trim();
    checkName(name, r.user_id);
    db.run('UPDATE users SET username = ?, display_name = ?, username_lc = ? WHERE id = ?', name, name, name.toLowerCase(), r.user_id);
    auth.identityChanged(auth.userById(r.user_id), r.username);
  }
  return { bot: view(botRow(r.user_id)) };
}
function setAvatar(me, ref, buffer) {
  const r = own(me, ref);
  managedByGallery(r);
  if (!buffer) throw err('no_file');
  db.run('UPDATE users SET pfp = ? WHERE id = ?', uploads.saveImage(buffer, 'bot'), r.user_id);
  auth.identityChanged(auth.userById(r.user_id), r.username);
  return { bot: view(botRow(r.user_id)) };
}
function resetToken(me, ref) {
  const r = own(me, ref);
  managedByGallery(r);
  const token = newToken(r.user_id);
  db.run('UPDATE bots SET token_hash = ? WHERE user_id = ?', sha256(token), r.user_id);
  db.run('DELETE FROM bot_tokens WHERE user_id = ?', r.user_id); // (the tokens it came here with stop too)
  closeGateways(r.user_id, 4004, 'token reset');
  return { token };
}
function remove(me, ref) {
  const r = own(me, ref);
  managedByGallery(r); // remove it from the server with Kick / Ban under Members; the gallery install itself belongs to Nookara
  for (const m of db.all('SELECT community_id FROM members WHERE user_id = ?', r.user_id)) C.removeMember(db.get('SELECT * FROM communities WHERE id = ?', m.community_id), r.user_id, 'left');
  closeGateways(r.user_id, 4004, 'deleted');
  db.run('DELETE FROM users WHERE id = ? AND kind = ?', r.user_id, 'bot');
}
// a bot's profile + the communities you could add it to
function info(me, username) {
  const u = db.get("SELECT id FROM users WHERE kind = 'bot' AND LOWER(username) = ?", String(username || '').toLowerCase());
  const r = u && botRow(u.id);
  if (!r || r.system_sid != null) throw err('bot_not_found', 404);
  // every server where you have Manage server and the bot is not in yet
  const usable = r.public || Number(r.owner_id) === me.id || auth.isAdmin(me);
  const addTo = usable ? managedBy(me).filter(c => !db.get('SELECT 1 FROM members WHERE community_id = ? AND user_id = ?', c.id, r.user_id)) : [];
  return { bot: { id: r.principal, username: r.username, description: r.description, public: !!r.public, verified: !!r.gallery_verified, gallery_id: r.gallery_id ? String(r.gallery_id) : null, ...(r.gallery_id ? { trusted_in: require('./relay/gallery').trustedIn(r.gallery_id) } : {}), owner: auth.userById(r.owner_id)?.username || null, mine: Number(r.owner_id) === me.id }, can_add_to: addTo.map(c => ({ sid: c.sid, slug: c.slug, name: c.name, icon: c.icon_url || null })) };
}
function addToServer(me, username, sid) {
  const u = db.get("SELECT id FROM users WHERE kind = 'bot' AND LOWER(username) = ?", String(username || '').toLowerCase());
  const r = u && botRow(u.id);
  if (!r || r.system_sid != null) throw err('bot_not_found', 404);
  const { c, snap } = C.memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  if (!r.public && Number(r.owner_id) !== me.id && !auth.isAdmin(me)) throw err('bot_is_private', 403);
  if (db.get('SELECT 1 FROM bans WHERE community_id = ? AND user_id = ?', c.id, r.user_id)) throw err('banned_from_server', 403);
  if (snap.isMember(r.user_id)) throw err('already_in_server');
  if (r.gallery_id) throw err('gallery_bot_managed', 403); // re-add requires a fresh Nookara ticket
  C.addMember(c, r.user_id);
}

// ---------- API auth ----------
// "Bot <token>" -> the bot's user row | null
function fromHeader(h) {
  const m = /^Bot\s+(\S+)$/i.exec(String(h || ''));
  if (!m || m[1].length > 200) return null;
  const th = sha256(m[1]);
  const r = db.get('SELECT user_id, gallery_active FROM bots WHERE token_hash = ?', th) || db.get('SELECT b.user_id, b.gallery_active FROM bot_tokens t JOIN bots b ON b.user_id = t.user_id WHERE t.token_hash = ?', th);
  if (r && r.gallery_active === 0) return null; // a gallery bot Nookara took away
  const u = r && auth.userById(r.user_id);
  return u && !u.banned ? u : null;
}

// ---------- Discord-shaped objects ----------
const uidOf = (() => { return principal => db.get('SELECT id FROM users WHERE principal = ?', String(principal))?.id; })();
// a message's alias for the bot API: principals become numeric ids like every other id there (member_id = the matched member)
const botAlias = a => (a ? { name: a.name, avatar_url: a.avatar_url || null, unmarked: !!a.unmarked, ...(a.member_id && uidOf(a.member_id) ? { member_id: String(uidOf(a.member_id)) } : {}) } : null);
// a message's captcha for the bot API (PROTOCOL §6.10): the person it is for as a numeric id
const captchaObj = k => ({ user_id: k.user?.id && uidOf(k.user.id) ? String(uidOf(k.user.id)) : null, ends_at: k.ends_at ? new Date(k.ends_at).toISOString() : null, closed_at: k.closed_at ? new Date(k.closed_at).toISOString() : null, outcome: k.outcome || null, solved: k.solved || 0 });
// (a system bot shows as its server: the server's name and icon, system: true - PROTOCOL §14.4)
const userObj = u => {
  const sys = u.kind === 'bot' ? db.get('SELECT c.name, c.icon_url FROM bots b JOIN communities c ON c.id = b.system_sid WHERE b.user_id = ?', Number(u.id)) : null;
  const name = sys ? sys.name : u.username, pfp = sys ? sys.icon_url : u.pfp;
  return { id: String(u.id), username: name, global_name: sys ? name : u.display_name || u.username, discriminator: '0', avatar: pfp ? BOT_API.avatar : null, avatar_url: pfp || null, bot: u.kind === 'bot', ...(sys ? { system: true } : {}), ...(db.get('SELECT 1 FROM bots WHERE user_id = ? AND gallery_verified = 1', Number(u.id)) ? { verified: true } : {}) };
};
// Ember permission bits -> Discord's. Channel permissions map to Discord's own (Video and Stream both to Discord's Stream);
// a role or member that had the old always-on four (view, history, embeds, reactions) has them through @everyone now
const DISCORD_BITS = [[P.SEND, 2048n], [P.MANAGE_CHANNELS, 16n], [P.MANAGE_SERVER, 32n], [P.MANAGE_ROLES, 1n << 28n], [P.KICK, 2n], [P.BAN, 4n],
  [P.MANAGE_MESSAGES, 8192n], [P.MENTION_EVERYONE, 131072n], [P.ATTACH, 32768n], [P.CHANGE_NICKNAME, 1n << 26n], [P.MANAGE_NICKNAMES, 1n << 27n],
  [P.VIEW, 1024n], [P.ADD_REACTIONS, 64n], [P.EMBED_LINKS, 16384n], [P.READ_HISTORY, 65536n], [P.USE_EXTERNAL_EMOJIS, 262144n | (1n << 37n)],
  [P.PIN_MESSAGES, 1n << 51n], [P.CONNECT, 1n << 20n], [P.SPEAK, 1n << 21n], [P.VIDEO, 512n], [P.STREAM, 512n], [P.USE_SOUNDBOARD, 1n << 42n]];
function bitsToDiscord(p) {
  let d = 0n;
  for (const [b, x] of DISCORD_BITS) if (p & b) d |= x;
  return d;
}
function permsToDiscord(p) {
  let d = 1024n | bitsToDiscord(p); // (view: every member sees the server's channels unless an overwrite hides one)
  if (p & P.ADMIN) d |= 8n;
  return String(d);
}
// a channel's overwrites as Discord's permission_overwrites (type 0 = role, 1 = member)
const discordOverwrites = (snap, c, ch) => {
  const o = snap.owFor(ch);
  if (!o) return [];
  return [...[...o.roles].map(([id, x]) => { const r = snap.roles.find(k => k.id === id); return r ? { id: roleId(c, r), type: 0, allow: String(bitsToDiscord(x.allow)), deny: String(bitsToDiscord(x.deny)) } : null; }),
    ...[...o.members].map(([id, x]) => ({ id: String(id), type: 1, allow: String(bitsToDiscord(x.allow)), deny: String(bitsToDiscord(x.deny)) }))].filter(Boolean);
};
const roleId = (c, r) => (r.is_default ? String(c.id) : String(ROLE_BASE + r.id));
const roleObj = (c, r) => ({ id: roleId(c, r), name: r.name, color: r.color ? parseInt(r.color.slice(1), 16) : 0, position: r.position, permissions: permsToDiscord(Number(r.permissions)), hoist: !!r.hoist, mentionable: !!r.mentionable, managed: false });
const channelObj = (ch, c, snap = null) => ({ id: String(ch.id), type: ch.type === 'voice' ? 2 : ch.type === 'forum' ? 15 : ch.parent_id != null ? 11 : 0, guild_id: String(c.id), rate_limit_per_user: ch.slowmode || 0, name: ch.name, topic: ch.topic || null, position: ch.position, parent_id: ch.parent_id != null ? String(ch.parent_id) : null, ...require('./forums').botFields(ch), nsfw: false, permission_overwrites: snap ? discordOverwrites(snap, c, ch) : [], [BOT_API.channelType]: ch.type || 'text', last_message_id: ch.last_message_id ? String(ch.last_message_id) : null });
const guildObj = (c, snap, full, bot) => {
  const out = { id: String(c.id), name: c.name, icon: c.icon_url ? BOT_API.avatar : null, icon_url: c.icon_url || null, owner_id: String(c.owner_id), description: c.description || null, member_count: C.memberCount(c.id), roles: snap.roles.map(r => roleObj(c, r)) };
  if (full) { out.channels = snap.channels.filter(ch => !bot || snap.canView(ch, bot.id)).map(ch => channelObj(ch, c, snap)); out.voice_states = bot && snap.isSystemBot(bot.id) ? [] : botVoice.voiceStates(c, snap, uidOf, bot ? bot.id : null); }
  return out;
};
const mimeOf = a => (a.type === 'gif' ? 'image/gif' : a.type === 'image' ? (/\.webp(\?|$)/i.test(a.url) ? 'image/webp' : /\.jpe?g(\?|$)/i.test(a.url) ? 'image/jpeg' : 'image/png') : a.type === 'video' ? 'video/mp4' : a.type === 'audio' ? 'audio/mpeg' : 'application/octet-stream');
const nameCache = new Map(); // community id -> { at, map(lowercase username -> user id) }
function memberNames(communityId) {
  const hit = nameCache.get(communityId);
  if (hit && Date.now() - hit.at < 30000) return hit.map;
  const map = new Map(db.all('SELECT u.id, u.username FROM members m JOIN users u ON u.id = m.user_id WHERE m.community_id = ?', communityId).map(r => [String(r.username).toLowerCase(), r.id]));
  nameCache.set(communityId, { at: Date.now(), map });
  return map;
}
// messages from this moment on carry <@principal> / <#cid> tokens; before it a plain @name was a mention
const TOKENS_SINCE = Date.parse('2026-11-17T00:00:00Z');
// an Ember message view -> a Discord message object
// the key a reaction is counted under: the character, or c:<eid> for a custom emoji
const reactKey = raw => { const e = /^(?:c:)?(e[0-9a-f]{10})$/.exec(raw)?.[1] || /^<a?:\w{1,32}:(e[0-9a-f]{10})>$/.exec(raw)?.[1] || /^\w{1,32}:(e[0-9a-f]{10})$/.exec(raw)?.[1]; return e ? 'c:' + e : raw; };
// viewer (a bot's user row, REST only): reactions say `me` for it
function messageObj(m, c, snap, viewer = null) {
  const ch = snap.byCid(m.channel);
  const names = memberNames(c.id), mentions = [];
  const addMention = (id, name, kind) => { if (!mentions.some(x => x.id === String(id))) mentions.push({ id: String(id), username: name, global_name: name, bot: kind === 'bot' }); };
  let content = String(m.body || '')
    // Ember's <@principal> -> the bot API's numeric <@id>
    .replace(/<@!?((?:[vlb]:)?\d{1,20}(?:@[a-z0-9.-]{1,253})?|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}@[a-z0-9.-]{1,253})>/g, (all, p) => {
      const u = db.get('SELECT id, username, kind FROM users WHERE principal = ?', p);
      if (!u || (u.kind === 'bot' && auth.systemOf(p))) return all;
      addMention(u.id, u.username, u.kind);
      return `<@${u.id}>`;
    })
    .replace(/<#(c[0-9a-f]{10})>/g, (all, cid) => { const x = snap.byCid(cid); return x ? `<#${x.id}>` : all; });
  if (new Date(m.created_at).getTime() < TOKENS_SINCE) {
    content = content.replace(/(^|[^\w<])@([\w.-]{2,32})/g, (all, pre, name) => {
      const id = names.get(name.toLowerCase());
      if (!id) return all;
      addMention(id, name, db.get('SELECT kind FROM users WHERE id = ?', id)?.kind);
      return `${pre}<@${id}>`;
    });
  }
  content = content
    .replace(/<@&(r[0-9a-f]{10})>/g, (all, rid) => { const r = snap.roles.find(x => x.rid === rid); return r ? `<@&${ROLE_BASE + r.id}>` : all; });
  const mine = viewer && m.reactions?.length ? new Set(db.all('SELECT emoji FROM reactions WHERE message_id = ? AND user_id = ?', Number(m.id), viewer.id).map(r => reactKey(r.emoji))) : null;
  const au = m.author, auId = au?.id ? uidOf(au.id) : null;
  const author = au ? (auId ? userObj({ ...au, id: auId }) : { id: '0', username: au.username, global_name: au.username, discriminator: '0', avatar: null, avatar_url: au.pfp || null, bot: !!au.webhook })
    : { id: '0', username: 'Ember', bot: true };
  const out = {
    id: String(m.id), channel_id: String(ch?.id), guild_id: String(c.id), type: m.system ? 6 : m.reply ? 19 : 0, content, author, mentions,
    mention_roles: (m.mention_roles || []).map(rid => { const r = snap.roles.find(x => x.rid === rid); return r ? String(ROLE_BASE + r.id) : null; }).filter(Boolean),
    mention_everyone: !!m.mention_everyone,
    attachments: (m.attachments || []).map((a, i) => ({ id: String(i), filename: a.name || String(a.url).split('?')[0].split('/').pop(), url: a.url, proxy_url: a.url, size: a.size || 0, content_type: mimeOf(a), width: a.width, height: a.height })),
    embeds: m.embeds || [], pinned: !!m.pinned, tts: false, components: m.components || [], ...(m.app?.ui ? { ui: m.app.ui } : {}), ...(m.poll ? { poll: require('./polls').toBot(m.poll, content) } : {}), ...(m.captcha ? { captcha: captchaObj(m.captcha) } : {}), application_id: au?.kind === 'bot' && auId ? String(auId) : undefined,
    ...(m.interaction ? { interaction: { id: m.interaction.id, type: m.interaction.type, name: m.interaction.name, user: m.interaction.user ? { id: String(uidOf(m.interaction.user.id) || 0), username: m.interaction.user.username } : undefined }, interaction_metadata: { id: m.interaction.id, type: m.interaction.type } } : {}),
    reactions: (m.reactions || []).map(x => {
      const id = /^c:(e[0-9a-f]{10})$/.exec(x.emoji)?.[1] || /^<a?:\w+:(e[0-9a-f]{10})>$/.exec(x.emoji)?.[1];
      return { emoji: id ? { id, name: x.name || /^<a?:(\w+):/.exec(x.emoji)?.[1] || 'emoji' } : { id: null, name: x.emoji }, count: x.count, me: mine ? mine.has(x.emoji) : false };
    }),
    timestamp: new Date(m.created_at).toISOString(), edited_timestamp: m.edited_at ? new Date(m.edited_at).toISOString() : null,
    member: auId ? { roles: [...snap.roleIds(auId)].map(id => String(ROLE_BASE + id)), nick: snap.nick(auId) } : undefined,
    channel_name: ch?.name, guild_name: c.name, [BOT_API.extra]: { cid: m.channel, sid: c.sid, bridge: au?.bridge || undefined },
    alias: botAlias(m.alias), // Ember extension: { name, avatar_url, unmarked, member_id? } when a bot posted under an alias; author is still the real bot
  };
  if (au?.webhook && !au.bridge) out.webhook_id = '1';
  if (m.reply) {
    out.message_reference = { message_id: String(m.reply.id), channel_id: String(ch?.id), guild_id: String(c.id) };
    const ra = m.reply.author, raId = ra?.id ? uidOf(ra.id) : null;
    out.referenced_message = { id: String(m.reply.id), channel_id: String(ch?.id), content: m.reply.body || '', author: ra ? { id: String(raId || 0), username: ra.username, avatar_url: ra.pfp || null, bot: raId ? db.get('SELECT kind FROM users WHERE id = ?', raId)?.kind === 'bot' : true } : null, alias: botAlias(m.reply.alias) };
    if (raId) out.message_reference.author_id = String(raId);
  }
  return out;
}
// Discord-style text from a bot -> Ember text
function textIn(c, snap, text, allowed) {
  let t = String(text ?? '').slice(0, M().MSG_MAX);
  const ids = [...new Set([...t.matchAll(/<@!?(\d+)>/g)].map(x => Number(x[1])))].slice(0, 50);
  const names = new Map(ids.length ? db.all(`SELECT u.id, u.username, u.principal FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ? AND u.id IN (${db.inList(ids)})`, c.id, ...ids).map(r => [r.id, r]) : []);
  const pingUsers = !allowed || !Array.isArray(allowed.parse) || allowed.parse.includes('users');
  const okIds = new Set((allowed?.users || []).map(String));
  // a ping becomes Ember's <@principal> token; one allowed_mentions turns off is just the name (no ping)
  t = t.replace(/<@!?(\d+)>/g, (all, id) => { const n = names.get(Number(id)); return !n ? '@someone' : pingUsers || okIds.has(id) ? `<@${n.principal}>` : `@​${n.username}`; });
  t = t.replace(/<@&(\d+)>/g, (all, id) => { const r = snap.roles.find(x => ROLE_BASE + x.id === Number(id)); return r ? `<@&${r.rid}>` : '@role'; });
  t = t.replace(/<#(\d+)>/g, (all, id) => { const ch = snap.channel(Number(id)); return ch ? `<#${ch.cid}>` : '#channel'; });
  if (allowed && Array.isArray(allowed.parse) && !allowed.parse.includes('everyone')) t = t.replace(/@(everyone|here)\b/g, '@​$1');
  return t;
}

// ---------- gateway (/bot/gateway) ----------
const gateways = new Set(); // { ws, botId, seq, last }
let wss = null, presenceSweep = null;
const gwSend = (g, t, d) => { if (g.ws.readyState !== 1) return; g.seq++; g.ws.send(JSON.stringify({ op: 0, t, s: g.seq, d })); };
const isOnline = botId => { for (const g of gateways) if (g.botId === Number(botId)) return true; return false; };
// newest connection gets it, like a single shard
function sendToBot(botId, t, d) {
  let last = null;
  for (const g of gateways) if (g.botId === Number(botId) && g.ws.readyState === 1) last = g;
  if (last) gwSend(last, t, d);
  return !!last;
}
function closeGateways(botId, code, reason) { for (const g of gateways) if (g.botId === Number(botId)) { g.dispose(); g.ws.close(code, reason); } }
function memberRemoved(botId, communityId, reason) {
  for (const g of gateways) if (g.botId === Number(botId)) gwSend(g, 'GUILD_DELETE', { id: String(communityId), unavailable: false });
  if (!db.get('SELECT 1 FROM members WHERE user_id = ?', Number(botId))) closeGateways(botId, 4003, 'community membership removed: ' + reason);
}
// the servers a bot is in: its members rows, or (a system bot) the one server it belongs to
function guildsOf(userId) {
  return db.all("SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE c.kind = 'server' AND m.user_id = ? UNION SELECT c.* FROM communities c JOIN bots b ON b.system_sid = c.id WHERE c.kind = 'server' AND b.user_id = ? ORDER BY 1", userId, userId);
}
// a bot's live connections (clients.js: the Clients row of its profile, for Manage users holders)
const gatewaysOf = botId => [...gateways].filter(g => g.botId === Number(botId) && g.ws.readyState === 1);
function onConnection(ws, req) {
  const g = { ws, botId: null, seq: 0, last: Date.now(), origin: req?.headers?.origin || null, ua: req?.headers?.['user-agent'] || null, connectedAt: null };
  g.send = (t, d) => gwSend(g, t, d);
  gateways.add(g);
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: HEARTBEAT } }));
  if (!presenceSweep) { presenceSweep = setInterval(() => presence.sweep(), 15000); presenceSweep.unref(); }
  const noIdentify = setTimeout(() => { if (!g.botId) { g.dispose(); ws.close(4003, 'not authenticated'); } }, 20000);
  g.dispose = () => {
    clearTimeout(noIdentify); presence.remove(g); const had = gateways.delete(g); botVoice.drop(g);
    if (had && g.botId) try { require('./clients').changed(g.botId); } catch { /* shutting down */ }
    if (!gateways.size) { clearInterval(presenceSweep); presenceSweep = null; }
  };
  ws.on('message', raw => {
    let ev; try { ev = JSON.parse(raw); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    if (!gateways.has(g) || ws.readyState !== 1) return;
    if (ev.op === 1) { g.last = Date.now(); ws.send(JSON.stringify({ op: 11 })); return; }
    if (ev.op === 3) { // UPDATE_PRESENCE: only the custom status is used (a READY bot is always online, §14)
      if (!g.botId || g.system) return; // (a system bot has no presence)
      const now = Date.now();
      g.presenceAt = (g.presenceAt || []).filter(t => now - t < 60000);
      if (g.presenceAt.length >= 5) return; // (Discord's limit: 5 a minute; more are dropped)
      g.presenceAt.push(now);
      presence.setCustom(g.botId, ev.d);
      return;
    }
    if (ev.op === 4 || ev.op === 40) {
      const me = g.botId && auth.userById(g.botId);
      if (me && !auth.systemOf(me.principal)) botVoice.handleOp(g, me, ev); // (a system bot has no voice)
      return;
    }
    if (ev.op === 2 || ev.op === 6) {
      if (g.botId) { g.dispose(); ws.close(4005, 'already authenticated'); return; }
      const u = fromHeader(`Bot ${String(ev.d?.token || '').replace(/^Bot\s+/i, '')}`);
      if (!u) { ws.close(4004, 'authentication failed'); return; }
      g.botId = u.id; g.last = Date.now(); g.connectedAt = Date.now();
      require('./clients').changed(u.id);
      clearTimeout(noIdentify);
      const list = guildsOf(u.id);
      gwSend(g, 'READY', { v: 1, user: userObj(u), guilds: list.map(c => ({ id: String(c.id), unavailable: true })), session_id: crypto.randomBytes(8).toString('hex'), resume_gateway_url: gatewayUrl(), application: { id: String(u.id), flags: 0 } });
      g.system = !!auth.systemOf(u.principal);
      if (ev.d?.presence && !g.system) presence.setCustom(u.id, ev.d.presence); // (before add: the online notice carries it)
      presence.add(g);
      for (const c of list) gwSend(g, 'GUILD_CREATE', guildObj(c, C.snapOf(c), true, u));
    }
  });
  ws.on('close', g.dispose);
  ws.on('error', () => { g.dispose(); ws.terminate(); });
}
function handleUpgrade(req, socket, head) {
  if (!wss) { wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 }); wss.on('connection', onConnection); }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
}
function shutdown() { for (const g of gateways) { g.dispose(); try { g.ws.close(1001, 'shutdown'); g.ws.terminate(); } catch { /* gone */ } } presence.clear(); wss?.close(); wss = null; }

// gateway.emit hands us every community event; bots that are members get it in Discord's shape
function dispatch(communityId, obj) {
  const voiceDiff = obj?.type === 'chat_voice_state' ? botVoice.diff(obj) : null;
  if (!gateways.size || !obj) return;
  const here = [...gateways].filter(g => g.botId && db.get('SELECT 1 FROM members WHERE community_id = ? AND user_id = ?', communityId, g.botId));
  // a system bot hears nothing but changes to the server's channels (no messages, reactions, members or voice)
  const sys = obj.type === 'chat_channels_update' ? [...gateways].filter(g => g.botId && db.get('SELECT 1 FROM bots WHERE user_id = ? AND system_sid = ?', g.botId, communityId)) : [];
  if (!here.length && !sys.length && !(obj.type === 'chat_member_update' && String(obj.user_id).startsWith('b:'))) return;
  const c = db.get('SELECT * FROM communities WHERE id = ?', communityId);
  if (!c) return;
  const snap = C.snapOf(c);
  const chOf = cid => snap.byCid(cid);
  const sees = (g, ch) => !ch || snap.canView(ch, g.botId);
  let t, d, only = null, ch = null;
  const principalId = p => uidOf(p) ?? 0;
  if (obj.type === 'chat_message' || obj.type === 'chat_message_update') {
    ch = chOf(obj.message?.channel);
    if (!ch) return;
    t = obj.type === 'chat_message' ? 'MESSAGE_CREATE' : 'MESSAGE_UPDATE'; d = messageObj(obj.message, c, snap);
  } else if (obj.type === 'chat_message_delete') {
    ch = chOf(obj.channel);
    if (!ch) return;
    t = 'MESSAGE_DELETE'; d = { id: String(obj.id), channel_id: String(ch.id), guild_id: String(c.id) };
  } else if (obj.type === 'chat_reactions') {
    ch = chOf(obj.channel);
    if (!ch) return;
    const cm = /^<a?:(\w+):(e[0-9a-f]{10})>$/.exec(obj.emoji);
    t = obj.add ? 'MESSAGE_REACTION_ADD' : 'MESSAGE_REACTION_REMOVE';
    d = { user_id: String(principalId(obj.user_id)), channel_id: String(ch.id), message_id: String(obj.id), guild_id: String(c.id), emoji: cm ? { id: cm[2], name: cm[1] } : { id: null, name: obj.emoji } };
  } else if (obj.type === 'chat_poll') {
    ch = chOf(obj.channel);
    if (!ch || !obj.user_id) return; // (anonymous, or it ended: the message about that comes by itself)
    const about = { user_id: String(principalId(obj.user_id)), channel_id: String(ch.id), message_id: String(obj.id), guild_id: String(c.id) };
    for (const [name, list] of [['MESSAGE_POLL_VOTE_REMOVE', obj.removed], ['MESSAGE_POLL_VOTE_ADD', obj.added]]) for (const a of list || []) here.filter(g => sees(g, ch)).forEach(g => gwSend(g, name, { ...about, answer_id: a }));
    return;
  } else if (obj.type === 'chat_captcha') { // (PROTOCOL §6.10) someone solved one, or one for a person ran out unsolved
    ch = chOf(obj.channel);
    if (!ch || !(obj.solved || obj.expired)) return;
    const who = obj.user_id ? auth.userByPrincipal(obj.user_id) : null;
    const about = { message_id: String(obj.id), channel_id: String(ch.id), guild_id: String(c.id), user_id: who ? String(who.id) : null, user: who ? userObj(who) : null, captcha: captchaObj(obj.captcha || {}), mine: false };
    here.filter(g => sees(g, ch)).forEach(g => gwSend(g, obj.solved ? 'CAPTCHA_SOLVE' : 'CAPTCHA_EXPIRE', { ...about, mine: Number(obj.bot) === Number(g.botId) }));
    return;
  } else if (obj.type === 'chat_member_update' && ['joined', 'left', 'kicked', 'banned'].includes(obj.change)) {
    const uid = principalId(obj.user_id);
    nameCache.delete(c.id);
    if (obj.change === 'joined') {
      here.filter(g => g.botId === uid).forEach(g => gwSend(g, 'GUILD_CREATE', guildObj(c, snap, true, auth.userById(uid)))); // the bot itself was added: it gets everything
      only = g => g.botId !== uid;
      t = 'GUILD_MEMBER_ADD'; d = { guild_id: String(c.id), user: { id: String(uid), username: obj.username, bot: String(obj.user_id).startsWith('b:'), avatar_url: obj.member?.pfp || null }, roles: [], joined_at: new Date().toISOString() };
    } else {
      only = g => g.botId !== uid;
      t = 'GUILD_MEMBER_REMOVE'; d = { guild_id: String(c.id), user: { id: String(uid), username: obj.username } };
    }
  } else if (voiceDiff) {
    ch = chOf(obj.channel);
    if (!ch) return;
    for (const u of voiceDiff) here.filter(g => sees(g, ch)).forEach(g => gwSend(g, 'VOICE_STATE_UPDATE', botVoice.stateObj(c, ch, uidOf, u, u.present)));
    return;
  } else if (obj.type === 'chat_forum_post') {
    ch = chOf(obj.post.cid);
    if (!ch) return;
    t = obj.created ? 'THREAD_CREATE' : 'THREAD_UPDATE'; d = { ...channelObj(ch, c, snap), ...(obj.created ? { newly_created: true } : {}) };
  } else if (obj.type === 'chat_forum_post_delete') {
    ch = chOf(obj.channel);
    if (!ch) return;
    t = 'THREAD_DELETE'; d = { id: String(obj.row), guild_id: String(c.id), parent_id: String(ch.id), type: 11 };
  } else if (obj.type === 'chat_channels_update') {
    here.concat(sys).forEach(g => gwSend(g, 'GUILD_UPDATE', guildObj(c, snap, true, auth.userById(g.botId))));
    return;
  } else return;
  // a bot without Read message history there (PROTOCOL §6.5): a new message without the earlier one it replies to
  // (referenced_message null, as Discord sends when it is not available), no edits
  const reads = g => !ch || !(t === 'MESSAGE_CREATE' || t === 'MESSAGE_UPDATE') || snap.chCan(ch, g.botId, P.READ_HISTORY);
  const bare = t === 'MESSAGE_CREATE' ? { ...d, referenced_message: d.referenced_message ? null : d.referenced_message } : null;
  here.filter(g => sees(g, ch) && (!only || only(g))).forEach(g => { if (reads(g)) gwSend(g, t, d); else if (bare) gwSend(g, t, bare); });
}

module.exports = {
  canManage, mine, create, update, setAvatar, resetToken, remove, info, addToServer, fromHeader, parseId, viewOf: id => view(botRow(id)), closeGatewaysOf: closeGateways,
  userObj, guildObj, channelObj, roleObj, messageObj, textIn, handleUpgrade, shutdown, dispatch, uidOf, permsToDiscord, isOnline, sendToBot,
  ROLE_BASE, MAX_BOTS, apiUrl, gatewayUrl, memberRemoved, gatewaysOf, guildsOf,
};
