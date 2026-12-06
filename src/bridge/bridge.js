'use strict';
// Discord / Fluxer <-> this instance's community (ported from Nookara's bridge.js; PROTOCOL §16).
//   Discord/Fluxer -> here: the owner's bot reads its gateway; messages from linked channels are posted with
//                           messages.postBridged as the person (name + picture), tagged with the platform
//   here -> Discord/Fluxer: a webhook ("Ember bridge") in each linked channel posts as the Ember person
// Loop prevention: posts through our own webhooks and ids we just sent are never taken back in, and a bridged message is
// never sent back to the platform it came from. Edits and deletes are mirrored through the bridge_msgs id map.
const fs = require('fs');
const path = require('path');
const db = require('../db');
const config = require('../config');
const C = require('../communities');
const uploads = require('../uploads');
const store = require('./store');
const PL = require('./platform');
const { P } = require('../perms');
const { err, now, clean, normalizeOrigin, log } = require('../util');

const M = () => require('../messages');
const VB = () => require('./voice-bridge');
const W = () => require('../webhooks');
const CL = () => require('./claims'); // proof of control before a guild is linked
const MX = () => require('./matrix'); // the Matrix bridge (matrix.js): same tables and routes, its own plumbing
const MB = () => require('./members'); // who is in the bridged server (members.js)
const MATRIX = 'matrix';
const ZW = '\u200b';
const RETENTION = 60 * 24 * 3600 * 1000; // id map rows live 60 days
const TEXTISH = [0, 5]; // text, announcement
const FORUMS = [15, 16]; // Discord forum + media channels: each post is a thread (bridged to a forum here, its posts to threads)
const THREADS = [10, 11, 12]; // announcement / public / private thread
const FORUM_PLATFORMS = ['discord'];
const extKind = t => (TEXTISH.includes(t) ? 'text' : FORUMS.includes(t) ? 'forum' : 'voice');
const origin = () => normalizeOrigin(config.publicUrl());

// ---------------------------------------------------------------- gateway clients (one per configured platform)
const clients = new Map(); // platform -> GatewayClient (the first shard)
const shards = new Map(); // platform -> { list: [GatewayClient], timers }
const selfUser = new Map(); // platform -> { at, user }
// Discord may ask a big bot to split its guilds over several connections (bridges.discord_shards): one client each
const shardCount = p => (p === 'discord' ? Math.max(1, Number(config.get().bridges.discord_shards) || 1) : 1);
function startClient(p) {
  stopClient(p);
  const tok = PL.tokenOf(p);
  if (!tok) return;
  const n = shardCount(p), gap = PL.platform(p).identifyGap || 0;
  const list = Array.from({ length: n }, (_, i) => new PL.GatewayClient(p, tok, onEvent, n > 1 ? [i, n] : null));
  // (Discord takes one identify every 5 s)
  const timers = list.slice(1).map((c, i) => { const t = setTimeout(() => c.start(), (i + 1) * gap); t.unref?.(); return t; });
  shards.set(p, { list, timers });
  clients.set(p, list[0]);
  list[0].start();
}
function stopClient(p) {
  const s = shards.get(p);
  if (s) { s.timers.forEach(clearTimeout); s.list.forEach(c => c.stop()); }
  shards.delete(p); clients.delete(p); selfUser.delete(p);
}
// the connection a guild's events and voice state updates go through
function clientFor(p, gid) {
  const list = shards.get(p)?.list || [];
  if (list.length < 2) return list[0] || null;
  try { return list[Number((BigInt(gid) >> 22n) % BigInt(list.length))]; } catch { return list[0]; }
}
async function botUser(p) {
  const hit = selfUser.get(p);
  if (hit && Date.now() - hit.at < 3600e3) return hit.user;
  const user = await PL.rest(p, 'GET', '/users/@me');
  selfUser.set(p, { at: Date.now(), user });
  return user;
}
// cid: the server asking (Matrix: it may have its own bot, matrix.js)
const configured = (p, cid = null) => (p === MATRIX ? MX().configured(cid) : !!PL.tokenOf(p));
function needPlatform(p) {
  if (!PL.IDS.includes(p)) throw err('bad_platform', 404);
  if (!configured(p)) throw err('bridge_not_set_up', 503);
  return PL.platform(p);
}
const platformName = p => (p === MATRIX ? 'Matrix' : PL.platform(p)?.name);

// ---------------------------------------------------------------- instance settings (admins): the bot tokens, write-only
const mask = t => (t ? `${'*'.repeat(8)}${String(t).slice(-4)}` : null);
function settingsView() {
  const out = {};
  for (const p of PL.IDS) {
    const list = shards.get(p)?.list || [];
    const c = list.find(x => x.state !== 'ready') || list[0]; // (the shard that is worst off speaks for all)
    out[p] = {
      configured: configured(p), token: mask(PL.tokenOf(p)), source: PL.tokenSource(p),
      state: c ? c.state : 'off', error: c?.error || null, ...(list.length > 1 ? { shards: list.length } : {}), members: MB().state(p),
      bot: clients.get(p)?.user ? { id: String(clients.get(p).user.id), username: clients.get(p).user.username } : selfUser.get(p)?.user ? { id: String(selfUser.get(p).user.id), username: selfUser.get(p).user.username } : null,
    };
  }
  out[MATRIX] = MX().settingsView();
  return out;
}
// patch: { discord: { token: "<new>" | null (remove) | "" (keep) }, fluxer: { ... } }. A new token is checked first (GET /users/@me).
async function saveSettings(patch = {}) {
  for (const p of PL.IDS) {
    const v = patch?.[p];
    if (v && typeof v === 'object' && 'members' in v && !!v.members !== MB().enabledFor(p)) { MB().setEnabled(p, !!v.members); if (PL.tokenOf(p) && !('token' in v && v.token)) startClient(p); } // (identify again with / without the member intents)
    if (!v || typeof v !== 'object' || !('token' in v)) continue;
    if (v.token === null) { store.setSetting(`${p}.token`, null); stopClient(p); if (PL.tokenOf(p)) startClient(p); continue; }
    if (typeof v.token !== 'string') throw err('invalid_token', 400, { platform: p });
    const tok = v.token.trim().replace(/^Bot\s+/i, '');
    if (!tok) continue; // empty = keep
    if (tok.length > 200 || /\s/.test(tok)) throw err('invalid_token', 400, { platform: p });
    let user;
    try { user = await PL.rest(p, 'GET', '/users/@me', null, { token: tok }); } catch (e) {
      if (e.status === 401 || e.status === 403) throw err('invalid_token', 400, { platform: p });
      throw err('platform_unreachable', 502, { platform: p });
    }
    store.setSetting(`${p}.token`, tok);
    startClient(p);
    selfUser.set(p, { at: Date.now(), user });
  }
  await MX().saveSettings(patch?.[MATRIX]); // { homeserver, token }
  return settingsView();
}

// ---------------------------------------------------------------- links (bridge_guilds + bridge_channels)
const LINK_SQL = `SELECT bc.*, bg.platform, bg.guild_id, bg.community_id, bg.enabled FROM bridge_channels bc JOIN bridge_guilds bg ON bg.id = bc.bridge_id`;
const linkByExt = (p, extCh) => { store.ensure(); return db.get(`${LINK_SQL} WHERE bg.platform = ? AND bc.ext_channel_id = ?`, p, String(extCh)); };
const linksOfChannel = channelId => { store.ensure(); return db.all(`${LINK_SQL} WHERE bc.channel_id = ?`, Number(channelId)); };
// a forum post here <-> a thread in the linked Discord forum (bridge_threads). Such a link looks like a channel link whose
// channel is the post and whose ext channel is the thread; forum_channel_id / forum_ext_id point at the forum link (its webhook)
const THREAD_SQL = `SELECT bt.post_id, bt.ext_thread_id, bc.*, bg.platform, bg.guild_id, bg.community_id, bg.enabled FROM bridge_threads bt
  JOIN bridge_guilds bg ON bg.id = bt.bridge_id JOIN channels post ON post.id = bt.post_id JOIN bridge_channels bc ON bc.bridge_id = bt.bridge_id AND bc.channel_id = post.parent_id`;
const asThread = (r, post = r?.post_id, thread = r?.ext_thread_id) => r && { ...r, forum_channel_id: r.channel_id, forum_ext_id: r.ext_channel_id, channel_id: Number(post), ext_channel_id: thread ? String(thread) : null, thread_id: thread ? String(thread) : null };
const threadByExt = (p, ext) => { store.ensure(); return asThread(db.get(`${THREAD_SQL} WHERE bg.platform = ? AND bt.ext_thread_id = ?`, p, String(ext))); };
const linkIn = (p, ext) => linkByExt(p, ext) || threadByExt(p, ext);
// the links of a channel here; for a forum post, its forum's links as thread links (thread_id null: no thread yet, the next message makes it)
function linksFor(ch) {
  if (ch?.parent_id == null) return linksOfChannel(ch.id);
  return linksOfChannel(ch.parent_id).filter(l => FORUM_PLATFORMS.includes(l.platform)).map(l => {
    const t = db.get('SELECT ext_thread_id FROM bridge_threads WHERE post_id = ? AND bridge_id = ?', ch.id, l.bridge_id);
    return asThread(l, ch.id, t?.ext_thread_id);
  });
}
const pair = (postId, bridgeId, thread) => db.run('INSERT OR REPLACE INTO bridge_threads (post_id, bridge_id, ext_thread_id, created_at) VALUES (?, ?, ?, ?)', Number(postId), bridgeId, String(thread), now());
// the forum link's webhook (a thread link posts through its forum's)
const hookRow = link => db.get('SELECT hook_id, hook_token FROM bridge_channels WHERE channel_id = ? AND bridge_id = ?', link.forum_channel_id ?? link.channel_id, link.bridge_id);
const inThread = link => (link.thread_id ? `thread_id=${link.thread_id}` : '');
const isOurHook = hookId => { store.ensure(); return !!db.get('SELECT 1 FROM bridge_channels WHERE hook_id = ?', String(hookId)); };
// channel view tag: [{ platform, name }] for the channel header (communities.channelView)
function channelTag(channelId) {
  try { return linksOfChannel(channelId).filter(l => l.enabled).map(l => ({ platform: l.platform, name: l.ext_name })); } catch { return []; }
}

// small per-guild caches (roles / channels / emojis change rarely)
const guildCache = new Map();
async function guildThing(p, gid, what, fresh = false) {
  const k = `${p}:${gid}:${what}`;
  const hit = guildCache.get(k);
  if (!fresh && hit && Date.now() - hit.at < 10 * 60e3) return hit.v;
  const v = await PL.rest(p, 'GET', `/guilds/${gid}${what ? `/${what}` : ''}`);
  guildCache.set(k, { at: Date.now(), v });
  if (guildCache.size > 500) guildCache.delete(guildCache.keys().next().value);
  return v;
}

// ---------------------------------------------------------------- files: avatars + attachments are re-hosted here
async function download(url, max) {
  const r = await fetch(url, { headers: { 'User-Agent': PL.UA }, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`download ${r.status}`);
  const len = Number(r.headers.get('content-length') || 0);
  if (len && len > max) throw err('too_big');
  const chunks = []; let n = 0;
  for await (const c of r.body) { n += c.length; if (n > max) throw err('too_big'); chunks.push(Buffer.from(c)); }
  return Buffer.concat(chunks);
}
async function hostAvatar(p, user) {
  if (!user?.id || !user.avatar) return null;
  const key = `${p}_${String(user.id).replace(/\D/g, '')}_${String(user.avatar).replace(/[^a-z0-9_]/gi, '').slice(0, 40)}.png`;
  const rel = `bridge/avatars/${key}`;
  if (!fs.existsSync(path.join(uploads.root(), rel))) {
    try {
      const buf = await download(`${PL.platform(p).cdn}/avatars/${user.id}/${user.avatar}.png?size=128`, 4 << 20);
      const sn = uploads.sniff(buf);
      if (!sn || !['image', 'gif'].includes(sn.type)) return null;
      uploads.writeStored(rel, buf);
    } catch { return null; }
  }
  return `${origin()}/uploads/${rel}`;
}
// an attachment over there -> an upload here (capped by the community's / instance's upload limit, 25 MB at most)
const hostedName = n => String(n || 'file').replace(/[^\w.-]+/g, '_').slice(-80) || 'file';
async function hostFile(p, a, maxBytes, communityId = null) {
  const url = String(a.url || a.proxy_url || '');
  if (!PL.platform(p).media.test(url) || (Number(a.size) || 0) > maxBytes) return null;
  try {
    const buf = await download(url, maxBytes);
    const up = uploads.storeUpload(buf, hostedName(a.filename), null, { communityId });
    return { url: up.url, type: up.type, name: up.name, size: up.size, width: up.width || a.width || undefined, height: up.height || a.height || undefined };
  } catch { return null; }
}

// A Discord file link pasted into a message only opens inside Discord (it needs a signature that runs out), so the file is copied here
// like an attachment: the bot asks Discord for a working link. <link> and ||link|| stay links.
const FILE_LINK = /(^|[^<|\w])(https?:\/\/[^\s<>|]+\/(?:ephemeral-)?attachments\/\d+\/\d+\/[^\s<>|)\]"'`*]+)(?![>|])/g;
const fileLinks = t => [...new Set([...String(t || '').matchAll(FILE_LINK)].map(m => m[2]))].filter(u => PL.platform('discord').media.test(u));
const linkName = u => { try { return decodeURIComponent(new URL(u).pathname.split('/').pop()); } catch { return 'file'; } };
async function hostLinks(body, room, maxBytes, communityId) {
  const links = fileLinks(body).slice(0, room), out = [];
  if (!links.length) return out;
  const fresh = new Map();
  if (PL.tokenOf('discord')) {
    const r = await PL.rest('discord', 'POST', '/attachments/refresh-urls', { attachment_urls: links }).catch(e => { log('bridge', `refresh file links: ${e.message}`); return null; });
    for (const x of r?.refreshed_urls || []) if (x?.refreshed) fresh.set(String(x.original), String(x.refreshed));
  }
  for (const u of links) {
    const h = await hostFile('discord', { url: fresh.get(u) || u, filename: linkName(u) }, maxBytes, communityId);
    if (h) out.push(h);
  }
  return out;
}
// the text without the links (alone on their line) whose file is attached. An edit, or Discord's own update when it adds a preview, has them again
function withoutHosted(body, atts) {
  const names = (atts || []).map(a => a.name);
  return String(body).split('\n').filter(line => {
    const u = line.trim(), i = fileLinks(u)[0] === u ? names.indexOf(hostedName(linkName(u))) : -1;
    if (i < 0) return true;
    names.splice(i, 1);
    return false;
  }).join('\n');
}

// ---------------------------------------------------------------- text both ways
const emojisOf = communityId => db.all('SELECT eid, name, animated FROM emojis WHERE community_id = ?', communityId);
// an emoji from over there that this server doesn't have: copied here once (uploads/emojis/<eid>.<ext>, the eid made from
// where it came from, so the same emoji always gets the same one) so <:name:eid> shows it in Ember like any custom emoji.
// It isn't one of the server's emojis (no slot used, not in its list); /emojis/:eid/info says where it came from.
const crypto = require('crypto');
const foreignName = n => String(n || 'emoji').replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || 'emoji';
async function foreignEmoji(link, extId, name, animated) {
  store.ensure();
  const p = link.platform;
  const eid = `e${crypto.createHash('sha256').update(`bridge:${p}:${extId}`).digest('hex').slice(0, 10)}`;
  const tok = a => `<${a ? 'a' : ''}:${foreignName(name)}:${eid}>`;
  const have = db.get('SELECT animated FROM bridge_emojis WHERE eid = ?', eid);
  if (have) return tok(!!have.animated);
  try {
    const buf = await download(`${PL.platform(p).cdn}/emojis/${extId}.${animated ? 'gif' : 'png'}?size=128`, 2 << 20);
    const { file, animated: anim } = uploads.saveEmoji(buf, eid);
    const g = db.get('SELECT guild_name FROM bridge_guilds WHERE id = ?', link.bridge_id);
    db.run('INSERT OR IGNORE INTO bridge_emojis (eid, platform, ext_id, name, animated, file, guild_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      eid, p, String(extId), foreignName(name), anim ? 1 : 0, file, g?.guild_name || '', now());
    return tok(!!anim);
  } catch (e) { log('bridge', `foreign emoji ${p} ${extId}: ${e.message}`); return null; }
}
function foreignEmojiInfo(eid) {
  store.ensure();
  const r = db.get('SELECT eid, platform, name, animated, guild_name FROM bridge_emojis WHERE eid = ?', String(eid));
  return r ? { emoji: { eid: r.eid, name: r.name, animated: !!r.animated }, server: null, external: { platform: (() => { try { return PL.platform(r.platform).name; } catch { return r.platform; } })(), server: r.guild_name || null } } : null;
}
// Discord / Fluxer text -> Ember text. Mentions become plain names (with a zero-width space after @), so nothing pings here.
async function textIn(link, d) {
  let t = String(d.content || '');
  const p = link.platform;
  const names = new Map((d.mentions || []).map(u => [String(u.id), u.member?.nick || u.global_name || u.username]));
  t = t.replace(/<@!?(\d+)>/g, (_, id) => `@${ZW}${names.get(id) || 'someone'}`);
  if (/<@&\d+>/.test(t)) {
    const roles = await guildThing(p, link.guild_id, 'roles').catch(() => []);
    t = t.replace(/<@&(\d+)>/g, (_, id) => `@${ZW}${(Array.isArray(roles) ? roles : []).find(r => String(r.id) === id)?.name || 'role'}`);
  }
  if (/<#\d+>/.test(t)) {
    const chans = await guildThing(p, link.guild_id, 'channels').catch(() => []);
    t = t.replace(/<#(\d+)>/g, (_, id) => {
      const here = linkByExt(p, id);
      const ch = here && db.get('SELECT cid, name FROM channels WHERE id = ?', here.channel_id);
      return ch ? `<#${ch.cid}>` : `#${(Array.isArray(chans) ? chans : []).find(x => String(x.id) === id)?.name || 'channel'}`; // a linked channel is a real Ember channel
    });
  }
  if (/<a?:\w+:\d+>/.test(t)) {
    const mine = emojisOf(link.community_id);
    const found = new Map();
    for (const [, a, n, id] of t.matchAll(/<(a?):(\w+):(\d+)>/g)) {
      if (found.has(id) || found.size >= 30) continue;
      const e = mine.find(x => x.name.toLowerCase() === n.toLowerCase());
      found.set(id, e ? `<${e.animated ? 'a' : ''}:${e.name}:${e.eid}>` : (await foreignEmoji(link, id, n, !!a)) || `:${n}:`);
    }
    t = t.replace(/<(a?):(\w+):(\d+)>/g, (all, a, n, id) => found.get(id) || `:${n}:`);
  }
  // nothing that pings: @everyone / @here, and Ember's own role / user tokens typed over there
  return t.replace(/@(everyone|here)\b/g, `@${ZW}$1`).replace(/<@&/g, `<${ZW}@&`).replace(/<@([vlb]:)/g, `<${ZW}@$1`);
}
// Ember text -> Discord / Fluxer text (role tokens as names, custom emojis matched by name)
// files: given, our emojis they don't have are collected there as files to send (and left as :name: in the text)
async function textOut(link, body, communityId, files = null) {
  let t = String(body || '');
  const roles = db.all('SELECT rid, name FROM roles WHERE community_id = ?', communityId);
  t = t.replace(/<@&(r[0-9a-f]{10})>/g, (_, rid) => `@${roles.find(r => r.rid === rid)?.name || 'role'}`);
  // <@principal> -> @name (webhooks post with allowed_mentions off, so it never pings over there)
  t = t.replace(/<@!?((?:[vlb]:)?\d{1,20}(?:@[a-z0-9.-]{1,253})?|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}@[a-z0-9.-]{1,253})>/g, (_, p) => `@${db.get('SELECT username FROM users WHERE principal = ?', p)?.username || 'someone'}`);
  // <#cid> -> their channel when it's linked there too, else #name
  t = t.replace(/<#(c[0-9a-f]{10})>/g, (_, cid) => {
    const ch = db.get('SELECT id, name FROM channels WHERE cid = ?', cid);
    const there = ch && linksOfChannel(ch.id).find(l => l.bridge_id === link.bridge_id);
    return there ? `<#${there.ext_channel_id}>` : `#${ch ? ch.name : 'channel'}`;
  });
  if (/<a?:\w+:e[0-9a-f]{10}>/.test(t)) {
    const theirs = await guildThing(link.platform, link.guild_id, 'emojis').catch(() => []);
    // the picture of one of our emojis (the server's own, or one a bridge brought in)
    const urlOf = eid => {
      const row = db.get('SELECT file FROM emojis WHERE eid = ?', eid) || (store.ensure(), db.get('SELECT file FROM bridge_emojis WHERE eid = ?', eid));
      return row ? `${origin()}/uploads/${row.file}` : null;
    };
    // a message that's only emojis: the pictures themselves (Discord / Fluxer show a lone picture link as the picture)
    const only = /^\s*(?:<a?:\w+:e[0-9a-f]{10}>\s*)+$/.test(t);
    const missing = [];
    t = t.replace(/<(a?):(\w+):(e[0-9a-f]{10})>/g, (all, a, n, eid) => {
      const e = (Array.isArray(theirs) ? theirs : []).find(x => String(x.name).toLowerCase() === n.toLowerCase());
      if (e) return `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`;
      if (files) { const f = MX().emojiFile(eid, n); if (f) { if (!files.some(x => x.url === f.url) && files.length < 5) files.push(f); return only ? '' : `:${n}:`; } }
      const url = urlOf(eid);
      if (!url) return `:${n}:`;
      if (only) { missing.push(url); return ''; }
      return `[:${n}:](<${url}>)`; // they don't have it: its name, linking to the picture
    });
    if (only && missing.length) t = `${t.trim()} ${[...new Set(missing)].slice(0, 4).join(' ')}`.trim();
  }
  return t;
}
const snippet = (s, n = 90) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}...` : s; };

// ---------------------------------------------------------------- Discord / Fluxer -> here
const queues = new Map(); // key -> promise chain (keeps each channel's order)
function enqueue(key, fn) {
  const next = (queues.get(key) || Promise.resolve()).then(fn, fn).catch(e => console.error('[bridge]', e.message));
  queues.set(key, next);
  next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}
const recentOut = new Set(); // ext message ids we just sent through a webhook
function rememberOut(id) { recentOut.add(String(id)); setTimeout(() => recentOut.delete(String(id)), 120e3).unref?.(); }

// ---------------------------------------------------------------- who is typing, both ways
// over there -> here: clients here show the person (name + picture, as with a bridged message) and forget a typer after 7 s,
// so it is said again while it lasts. key: `${platform}:${their channel}:${their user}`
const typers = new Map(); // key -> { ch, c, who, until, timer }
function emitTyping(t, on) {
  require('../gateway').emit(t.c.id, { type: 'chat_typing', server: t.c.sid, channel: t.ch.cid, username: t.who.name, user_id: null, typing: on, bridged: t.who });
}
// who: { platform, name, avatar }; lasts: how long their side shows it for without hearing more (ms)
function typingStart(p, ext, uid, who, lasts) {
  const link = linkIn(p, ext);
  if (!link || !link.enabled || !who?.name) return;
  const key = `${p}:${ext}:${uid}`;
  const old = typers.get(key);
  if (old) { old.until = Date.now() + lasts; old.who = who; return; }
  const ch = db.get('SELECT id, cid, community_id FROM channels WHERE id = ?', link.channel_id);
  const c = ch && db.get('SELECT id, sid FROM communities WHERE id = ?', ch.community_id);
  if (!c) return;
  const t = { ch, c, who, until: Date.now() + lasts, timer: null };
  t.timer = setInterval(() => { if (Date.now() >= t.until) { clearInterval(t.timer); typers.delete(key); } else emitTyping(t, true); }, 5000);
  t.timer.unref?.();
  typers.set(key, t);
  if (typers.size > 2000) typingStop(...typers.keys().next().value.split(':'));
  emitTyping(t, true);
}
function typingStop(p, ext, uid) {
  const key = `${p}:${ext}:${uid}`;
  const t = typers.get(key);
  if (!t) return;
  clearInterval(t.timer);
  typers.delete(key);
  emitTyping(t, false);
}
const botIdOf = p => String(clients.get(p)?.user?.id || selfUser.get(p)?.user?.id || '');
const extMembers = new Map(); // `${p}:${guild}:${user}` -> { at, v } (a TYPING_START that names nobody)
async function typingIn(p, d) {
  const link = linkIn(p, d.channel_id);
  if (!link || !link.enabled) return;
  const uid = String(d.user_id || d.member?.user?.id || '');
  if (!uid || uid === botIdOf(p)) return; // (the bot types over there for people here)
  let m = d.member?.user ? d.member : null;
  if (!m) {
    const k = `${p}:${link.guild_id}:${uid}`, hit = extMembers.get(k);
    if (hit && Date.now() - hit.at < 600e3) m = hit.v;
    else {
      m = await PL.rest(p, 'GET', `/guilds/${link.guild_id}/members/${uid}`).catch(() => null);
      extMembers.set(k, { at: Date.now(), v: m });
      if (extMembers.size > 2000) extMembers.delete(extMembers.keys().next().value);
    }
  }
  const u = m?.user;
  const name = clean(m?.nick || u?.global_name || u?.username, 80);
  if (!name) return;
  typingStart(p, d.channel_id, uid, { platform: p, name, avatar: await hostAvatar(p, u) }, 10000);
}
// here -> over there: the bot shows as typing (it is the only one who can), at most once every 8 s per channel
const typedOut = new Map(); // `${channel id}:${platform}` -> when
function onTyping(ch, on = true) {
  if (!require('../managed').allows('bridges') || ch.type === 'voice') return;
  for (const link of linksFor(ch)) {
    if (!link.enabled || !configured(link.platform, link.community_id) || !link.ext_channel_id) continue;
    if (link.platform === MATRIX) { MX().typingOut(link, on); continue; }
    const k = `${ch.id}:${link.platform}`, t = Date.now();
    if (!on || t - (typedOut.get(k) || 0) < 8000) continue;
    typedOut.set(k, t);
    if (typedOut.size > 5000) typedOut.delete(typedOut.keys().next().value);
    PL.rest(link.platform, 'POST', `/channels/${link.ext_channel_id}/typing`).catch(() => {});
  }
}

function onEvent(p, t, d) {
  if (!PL.IDS.includes(p) || !d) return;
  if (/^(GUILD_|PRESENCE_)/.test(t)) MB().onDispatch(p, t, d); // bridged members (members.js)
  if (/^GUILD_(MEMBER|MEMBERS_)|^PRESENCE_/.test(t)) return;
  if (t === 'GUILD_CREATE' && Array.isArray(d.threads)) d.threads.forEach(x => noteThread(p, { ...x, guild_id: d.id }));
  if (/^THREAD_/.test(t)) return onThread(p, t, d);
  if (/^(GUILD_|VOICE_)/.test(t)) { if (p === 'discord') VB().onDispatch(t, d); return; } // voice links (voice-bridge.js)
  if (t === 'TYPING_START') { typingIn(p, d).catch(e => console.error('[bridge] typing', e.message)); return; }
  const key = `in:${p}:${d.channel_id}`;
  if (t === 'MESSAGE_CREATE') {
    const cmd = CL().command(d); // a claim code or !ember-unlink: ours, never bridged
    if (cmd) return enqueue(`cmd:${p}:${d.guild_id}`, () => CL().run(p, d, cmd));
  }
  if (t === 'MESSAGE_CREATE') { if (d.author?.id) typingStop(p, d.channel_id, String(d.author.id)); return enqueue(key, () => inbound(p, d)); }
  if (t === 'MESSAGE_UPDATE') {
    return enqueue(key, async () => {
      if (d.content === undefined) return;
      const link = linkIn(p, d.channel_id);
      const m = db.get('SELECT message_id FROM bridge_msgs WHERE ext_message_id = ? AND platform = ? AND outbound = 0', String(d.id), p);
      if (!link || !m) return;
      let atts = []; try { atts = JSON.parse(db.get('SELECT attachments FROM messages WHERE id = ?', m.message_id)?.attachments || '[]'); } catch { /* none */ }
      M().editBridged(m.message_id, withoutHosted(await textIn(link, d), atts));
    });
  }
  if (t === 'MESSAGE_DELETE' || t === 'MESSAGE_DELETE_BULK') {
    return enqueue(key, async () => {
      const ids = (t === 'MESSAGE_DELETE' ? [d.id] : d.ids || []).map(String).slice(0, 200);
      for (const id of ids) {
        const m = db.get('SELECT message_id FROM bridge_msgs WHERE ext_message_id = ? AND platform = ? AND outbound = 0', id, p);
        if (m) { db.run('DELETE FROM bridge_msgs WHERE message_id = ? AND platform = ?', m.message_id, p); M().deleteBridged(m.message_id); }
      }
    });
  }
}
async function inbound(p, d) {
  if (d.webhook_id && isOurHook(d.webhook_id)) return; // our own posts from here
  if (recentOut.has(String(d.id))) return;
  if (![0, 19, 20].includes(Number(d.type ?? 0))) return; // normal messages, replies, slash command replies
  const link = linkIn(p, d.channel_id) || await threadLink(p, d);
  if (!link || !link.enabled) return;
  const ch = db.get('SELECT * FROM channels WHERE id = ?', link.channel_id);
  const c = ch && db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  if (!c) return;
  const a = d.author || {};
  const name = (d.webhook_id ? a.username : d.member?.nick || a.global_name || a.username) || 'someone';
  const avatar = await hostAvatar(p, a);
  let body = await textIn(link, d);
  const maxBytes = Math.min(25, c.upload_max_mb || 25, config.get().max_upload_mb || 25) * 1024 * 1024;
  const atts = [], extra = [];
  for (const x of (d.attachments || []).slice(0, 8)) {
    const h = atts.length < 4 && c.allow_uploads ? await hostFile(p, x, maxBytes, c.id) : null;
    if (h) atts.push(h); else if (x.url) extra.push(String(x.url));
  }
  for (const s of (d.sticker_items || d.stickers || []).slice(0, 2)) {
    const h = atts.length < 4 && c.allow_uploads ? await hostFile(p, { url: `${PL.platform(p).cdn}/stickers/${s.id}.png`, filename: `${s.name || 'sticker'}.png` }, maxBytes, c.id) : null;
    if (h) atts.push(h);
  }
  if (c.allow_uploads && atts.length < 4) {
    const linked = await hostLinks(body, 4 - atts.length, maxBytes, c.id);
    if (linked.length) { atts.push(...linked); body = withoutHosted(body, linked); }
  }
  if (extra.length) body = [body, ...extra].filter(Boolean).join('\n');
  // replies: to a bridged message = a real reply; otherwise quote what they answered
  let replyTo = null;
  const ref = d.message_reference?.message_id;
  if (ref) {
    const m = db.get('SELECT message_id FROM bridge_msgs WHERE ext_message_id = ? AND platform = ?', String(ref), p);
    if (m) replyTo = m.message_id;
    else if (d.referenced_message) {
      const r = d.referenced_message;
      body = `> **${r.member?.nick || r.author?.global_name || r.author?.username || 'someone'}** ${snippet(await textIn(link, r) || '(Attachment)')}\n${body}`;
    }
  }
  const embeds = W().cleanEmbeds((d.embeds || []).filter(e => e && (e.type === 'rich' || !e.type)).slice(0, 5));
  if (!body.trim() && !atts.length && !embeds.length) return;
  const msg = M().postBridged(ch, { platform: p, name: String(name).slice(0, 80), avatar, body, attachments: atts, embeds: embeds.length ? embeds : undefined, replyTo });
  db.run('INSERT OR IGNORE INTO bridge_msgs (message_id, platform, ext_message_id, ext_channel_id, outbound, created_at) VALUES (?, ?, ?, ?, 0, ?)', Number(msg.id), p, String(d.id), String(d.channel_id), now());
}

// ---------------------------------------------------------------- here -> Discord / Fluxer (a webhook per linked channel)
// webhook names can't contain "discord" or "clyde"
const hookName = s => String(s || '').replace(/discord|clyde/gi, '').trim().slice(0, 80) || 'Ember';
const absUrl = u => (!u ? undefined : /^https?:/i.test(u) ? u : `${origin()}${u.startsWith('/') ? '' : '/'}${u}`);
async function ensureHook(link) {
  if (link.hook_id && link.hook_token) return link;
  const h = await PL.rest(link.platform, 'POST', `/channels/${link.forum_ext_id ?? link.ext_channel_id}/webhooks`, { name: 'Ember bridge' });
  db.run('UPDATE bridge_channels SET hook_id = ?, hook_token = ? WHERE channel_id = ? AND bridge_id = ?', String(h.id), String(h.token), link.forum_channel_id ?? link.channel_id, link.bridge_id);
  link.hook_id = String(h.id); link.hook_token = String(h.token);
  return link;
}
// files: [{ a, local }] uploaded with the message (multipart); none: plain JSON
async function execHook(link, payload, files = []) {
  const route = `/webhooks/${link.hook_id}/${link.hook_token}?wait=true${link.thread_id ? `&thread_id=${link.thread_id}` : ''}`;
  if (!files.length) return PL.rest(link.platform, 'POST', route, payload, { auth: false });
  const fs = require('fs');
  const form = new FormData();
  const names = files.map(x => clean(x.a.name, 100).replace(/[^\w.-]+/g, '_') || 'file');
  form.append('payload_json', JSON.stringify({ ...payload, attachments: files.map((x, i) => ({ id: i, filename: names[i] })) }));
  files.forEach((x, i) => form.append(`files[${i}]`, new Blob([fs.readFileSync(x.local.file)], { type: x.a.mime || 'application/octet-stream' }), names[i]));
  return PL.rest(link.platform, 'POST', route, payload, { auth: false, form, timeout: 120000 });
}
// a platform refusing the files for their size (Discord: 413, or 400 with code 40005)
const tooBig = e => e.status === 413 || (e.status === 400 && /40005|too large|entity/i.test(e.message));
// messages.onPost: everything posted here goes to the linked channels, except system lines, instance webhooks and
// (for a bridged message) the platform it came from
function onPost(msg, ctx, meta) {
  if (meta.system || meta.webhook) return;
  if (ctx.ch.type === 'voice' || ctx.ch.type === 'forum') return; // a voice link carries the voice only (voice-bridge.js); a forum has no messages of its own
  const links = linksFor(ctx.ch);
  if (!links.length) return;
  for (const link of links) {
    if (!link.enabled || link.platform === meta.bridged || !configured(link.platform, link.community_id)) continue;
    // (a post's link is read again in the queue: the message before this one may have just made its thread)
    enqueue(`out:${ctx.ch.id}:${link.platform}`, () => (link.platform === MATRIX ? MX().outbound(link, ctx, msg) : outbound(link.forum_channel_id ? linksFor(ctx.ch).find(l => l.bridge_id === link.bridge_id) || link : link, ctx, msg)));
  }
}
async function outbound(link, ctx, msg) {
  if (link.forum_channel_id) Object.assign(link, hookRow(link) || {}); // (the forum's webhook)
  await ensureHook(link);
  const extras = [];
  let text = await textOut(link, require('../polls').plain(msg), ctx.c.id, extras);
  const sticker = MX().stickerFile(msg);
  if (sticker) extras.push(sticker);
  if (msg.reply) {
    const m = db.get('SELECT ext_message_id FROM bridge_msgs WHERE message_id = ? AND platform = ?', Number(msg.reply.id), link.platform);
    const who = msg.reply.author?.username || 'Ember';
    text = `> **${who}** ${snippet(msg.reply.body || '(Attachment)')}${m ? ` [jump](<${PL.platform(link.platform).jump(link.guild_id, link.ext_channel_id, m.ext_message_id)}>)` : ''}\n${text}`;
  }
  // files kept on this homeserver go over as files (10 at most, 100 MB at most each); over the platform's limit they go as links
  const all = [...(msg.attachments || []), ...extras];
  const files = all.map(x => ({ a: x, local: x?.url && !x.expired ? MX().localFile(x, 100 << 20) : null })).filter(x => x.local).slice(0, 10);
  const linked = list => { let t = text; for (const x of all) if (x?.url && !list.some(f => f.a === x)) t += `\n${absUrl(x.url)}`; return t.length > 2000 ? `${t.slice(0, 1990)}...` : t; };
  const a = msg.author || {};
  // a post here with no thread over there yet: this message starts one, titled and tagged like the post
  const opener = link.forum_channel_id && !link.thread_id ? { thread_name: clean(ctx.ch.name, 100) || 'Post', applied_tags: await extTags(link, ctx.ch) } : null;
  const payloadOf = list => ({
    content: linked(list), username: hookName(a.display_name || a.username), avatar_url: absUrl(a.pfp) || absUrl(config.get().icon_url) || undefined,
    allowed_mentions: { parse: [] }, embeds: msg.embeds?.length ? msg.embeds.slice(0, 10) : undefined, ...(opener || {}),
  });
  if (!payloadOf([]).content.trim() && !msg.embeds?.length && !files.length) return;
  const post = async list => {
    try { return await execHook(link, payloadOf(list), list); } catch (e) {
      if (list.length && tooBig(e)) return post([]); // over the upload limit there: links instead
      throw e;
    }
  };
  let sent;
  try { sent = await post(files); } catch (e) {
    if (link.thread_id && /10003|Unknown Channel/i.test(e.message)) return reopen(link, ctx, msg); // the thread was deleted over there
    if (link.thread_id && /50083|archived/i.test(e.message)) { // an archived thread: open it again (the bot needs Manage threads), once
      await PL.rest(link.platform, 'PATCH', `/channels/${link.thread_id}`, { archived: false }).catch(() => {});
      sent = await post(files);
    } else {
      if (e.status !== 404 && e.status !== 401) throw e;
      link.hook_id = null; link.hook_token = null; // the webhook was deleted over there: make a new one
      await ensureHook(link);
      sent = await post(files);
    }
  }
  if (sent?.id) {
    rememberOut(sent.id);
    if (opener && sent.channel_id) pair(ctx.ch.id, link.bridge_id, sent.channel_id);
    db.run('INSERT OR IGNORE INTO bridge_msgs (message_id, platform, ext_message_id, ext_channel_id, outbound, created_at) VALUES (?, ?, ?, ?, 1, ?)', Number(msg.id), link.platform, String(sent.id), String((opener && sent.channel_id) || link.ext_channel_id), now());
  }
}
// messages.onEdit / onDelete: edits / deletes here go over too (deleting someone's Discord message needs Manage messages there)
function onEdit(msg, ctx) {
  for (const link of linksFor(ctx.ch)) {
    if (!configured(link.platform, link.community_id)) continue;
    if (link.platform === MATRIX) { enqueue(`out:${ctx.ch.id}:${MATRIX}`, () => MX().editOut(link, ctx, msg)); continue; }
    enqueue(`out:${ctx.ch.id}:${link.platform}`, async () => {
      const m = db.get('SELECT ext_message_id, outbound FROM bridge_msgs WHERE message_id = ? AND platform = ?', Number(msg.id), link.platform);
      const fresh = hookRow(link);
      if (!m || !m.outbound || !fresh?.hook_id) return;
      await PL.rest(link.platform, 'PATCH', `/webhooks/${fresh.hook_id}/${fresh.hook_token}/messages/${m.ext_message_id}${link.thread_id ? `?${inThread(link)}` : ''}`, { content: (await textOut(link, require('../polls').plain(msg), ctx.c.id)).slice(0, 2000), allowed_mentions: { parse: [] } }, { auth: false });
    });
  }
}
function onDelete({ id, ch }) {
  for (const link of linksFor(ch)) {
    if (!configured(link.platform, link.community_id)) continue;
    if (link.platform === MATRIX) { enqueue(`out:${ch.id}:${MATRIX}`, () => MX().deleteOut(link, id)); continue; }
    enqueue(`out:${ch.id}:${link.platform}`, async () => {
      const m = db.get('SELECT ext_message_id, ext_channel_id, outbound FROM bridge_msgs WHERE message_id = ? AND platform = ?', Number(id), link.platform);
      if (!m) return;
      db.run('DELETE FROM bridge_msgs WHERE message_id = ? AND platform = ?', Number(id), link.platform);
      const fresh = hookRow(link);
      if (m.outbound && fresh?.hook_id) await PL.rest(link.platform, 'DELETE', `/webhooks/${fresh.hook_id}/${fresh.hook_token}/messages/${m.ext_message_id}${link.thread_id ? `?${inThread(link)}` : ''}`, null, { auth: false }).catch(() => {});
      else await PL.rest(link.platform, 'DELETE', `/channels/${m.ext_channel_id || link.ext_channel_id}/messages/${m.ext_message_id}`).catch(() => {});
    });
  }
}

// ---------------------------------------------------------------- forums: Discord threads <-> posts here
// A Discord forum linked to a forum here: each thread there is a post here and the other way round, paired in bridge_threads
// when the first message crosses (a thread's first message from there makes the post; a post's first message from here
// makes the thread through the forum's webhook, `thread_name`). Threads under ordinary text channels have nothing to go
// into here and stay over there. A thread deleted over there only unpairs (the post and what was said here stay); a post
// deleted here leaves the thread there.
const F = () => require('../forums');
const threads = new Map(); // `${p}:${thread id}` -> { parent_id, name, applied_tags, locked } (from GUILD_CREATE / THREAD_* events)
const notThread = new Map(); // `${p}:${channel id}` -> when we looked it up and it wasn't a thread
function noteThread(p, x) {
  if (!x?.id || !THREADS.includes(Number(x.type ?? 11))) return null;
  const v = { parent_id: x.parent_id ? String(x.parent_id) : null, name: x.name || '', applied_tags: (x.applied_tags || []).map(String), locked: !!x.thread_metadata?.locked };
  threads.set(`${p}:${x.id}`, v);
  if (threads.size > 20000) threads.delete(threads.keys().next().value);
  return v;
}
// what a channel id from a MESSAGE_CREATE is, when it isn't linked: a thread (asked once, only in a guild with a linked forum)
async function threadInfo(p, chId, guildId) {
  const k = `${p}:${chId}`;
  if (threads.has(k)) return threads.get(k);
  if (!FORUM_PLATFORMS.includes(p) || !guildId) return null;
  const miss = notThread.get(k);
  if (miss && Date.now() - miss < 600e3) return null;
  store.ensure();
  if (!db.get("SELECT 1 FROM bridge_channels bc JOIN bridge_guilds bg ON bg.id = bc.bridge_id JOIN channels ch ON ch.id = bc.channel_id WHERE bg.platform = ? AND bg.guild_id = ? AND ch.type = 'forum' LIMIT 1", p, String(guildId))) return null;
  const x = await PL.rest(p, 'GET', `/channels/${chId}`).catch(() => null);
  const v = x && THREADS.includes(Number(x.type)) ? noteThread(p, x) : null;
  if (!v) { notThread.set(k, Date.now()); if (notThread.size > 20000) notThread.delete(notThread.keys().next().value); }
  return v;
}
// a forum's tags over there: ids -> names (asked again once when one is new)
async function tagNamesOf(p, gid, forumExt, ids) {
  if (!ids?.length) return [];
  for (const fresh of [false, true]) {
    const f = (await guildThing(p, gid, 'channels', fresh).catch(() => [])).find(x => String(x.id) === String(forumExt));
    const tags = f?.available_tags || [];
    if (fresh || ids.every(id => tags.some(t => String(t.id) === id))) return tags.filter(t => ids.includes(String(t.id))).map(t => t.name);
  }
  return [];
}
// a post's tags here -> the ids of the same-named tags of the forum over there (undefined: none)
async function extTags(link, post) {
  const forum = db.get('SELECT * FROM channels WHERE id = ?', link.forum_channel_id);
  let ids = []; try { ids = JSON.parse(post.post || '{}').tags || []; } catch { /* none */ }
  const names = F().tagsOf(forum).filter(t => ids.includes(t.id)).map(t => t.name.toLowerCase());
  if (!names.length) return undefined;
  const f = (await guildThing(link.platform, link.guild_id, 'channels').catch(() => [])).find(x => String(x.id) === String(link.forum_ext_id));
  const out = (f?.available_tags || []).filter(t => names.includes(String(t.name).toLowerCase())).map(t => String(t.id)).slice(0, 5);
  return out.length ? out : undefined;
}
// a message in a thread nobody paired yet: a thread of a linked forum gets its post here
async function threadLink(p, d) {
  const info = await threadInfo(p, d.channel_id, d.guild_id);
  if (!info?.parent_id) return null;
  const forum = linkByExt(p, info.parent_id);
  if (!forum || !forum.enabled) return null;
  const fch = db.get('SELECT * FROM channels WHERE id = ?', forum.channel_id);
  if (fch?.type !== 'forum') return null; // (a thread under a text channel: nothing to put it in here)
  const again = threadByExt(p, d.channel_id);
  if (again) return again;
  const c = db.get('SELECT * FROM communities WHERE id = ?', fch.community_id);
  if (!c) return null;
  const row = F().createBridged(fch, c, { name: info.name, tagNames: await tagNamesOf(p, forum.guild_id, info.parent_id, info.applied_tags) });
  pair(row.id, forum.bridge_id, d.channel_id);
  return threadByExt(p, d.channel_id);
}
function onThread(p, t, d) {
  if (t === 'THREAD_LIST_SYNC') { (d.threads || []).forEach(x => noteThread(p, x)); return; }
  if (t === 'THREAD_DELETE') { threads.delete(`${p}:${d.id}`); store.ensure(); db.run('DELETE FROM bridge_threads WHERE ext_thread_id = ? AND bridge_id IN (SELECT id FROM bridge_guilds WHERE platform = ?)', String(d.id), p); return; }
  if (t !== 'THREAD_CREATE' && t !== 'THREAD_UPDATE') return;
  const info = noteThread(p, d);
  if (t !== 'THREAD_UPDATE' || !info) return;
  enqueue(`in:${p}:${d.id}`, async () => { // renamed / locked / retagged over there
    const link = threadByExt(p, d.id);
    if (!link || !link.enabled) return;
    F().updateBridged(link.channel_id, { name: info.name, locked: info.locked, tagNames: d.applied_tags ? await tagNamesOf(p, link.guild_id, link.forum_ext_id, info.applied_tags) : undefined });
  });
}
// a post here renamed / locked / retagged (forums.onPostChange): its thread too (the bot needs Manage threads over there)
function onPostChange(row) {
  for (const link of linksFor(row)) {
    if (!link.thread_id || !link.enabled || !configured(link.platform, link.community_id)) continue;
    enqueue(`out:${row.id}:${link.platform}`, async () => {
      const tags = await extTags(link, row);
      await PL.rest(link.platform, 'PATCH', `/channels/${link.thread_id}`, { name: clean(row.name, 100) || 'Post', locked: !!row.locked, ...(tags ? { applied_tags: tags } : {}) })
        .catch(e => console.error('[bridge] thread update', e.message));
    });
  }
}
// the thread went away over there: this message starts a new one
function reopen(link, ctx, msg) {
  db.run('DELETE FROM bridge_threads WHERE post_id = ? AND bridge_id = ?', ctx.ch.id, link.bridge_id);
  return outbound({ ...link, thread_id: null, ext_channel_id: null }, ctx, msg);
}

// ---------------------------------------------------------------- settings routes' logic (Manage server)
function manageable(me, sid) {
  const { c, snap } = C.memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  return { c, snap };
}
// sid: the server asking, when the client says (its own Matrix bot shows instead of the homeserver's)
async function platforms(me, sid) {
  const cid = sid ? manageable(me, sid).c.id : null;
  const out = [];
  for (const p of PL.IDS) {
    const x = PL.platform(p);
    if (!configured(p)) { out.push({ id: p, name: x.name, ready: false, bot: null, invite: null, linked: true }); continue; }
    const bot = await botUser(p).catch(() => null);
    // `linked` is always true: it's the instance owner's own bot, there is no account to link (Nookara checks a linked account)
    out.push({ id: p, name: x.name, ready: !!bot, bot: bot ? bot.username : null, invite: bot ? x.invite(bot.id) : null, linked: true, ...(p === 'discord' && CL().oauthSettings() ? { oauth: true } : {}) });
  }
  // Matrix has no add-to-server link: the bot is invited to a room like anyone else (`rooms: true`), and accepts
  out.push({ id: MATRIX, name: 'Matrix', ready: configured(MATRIX, cid) && !!MX().botId(cid), bot: configured(MATRIX, cid) ? MX().botId(cid) : null, invite: null, linked: true, rooms: true, ...(MX().hasOwn(cid) ? { own: true } : {}) });
  return { platforms: out };
}
// the bot's servers over there (any of them can be linked: the bot is the owner's)
async function guilds(me, p, sid) {
  const c = C.pickCommunity(sid); // ?sid=, or the only server there is (400 sid_required with several)
  if (!c) throw err('server_not_found', 404);
  manageable(me, c.sid);
  if (p === MATRIX) { // no servers over there: the one thing to link is "the rooms the bot is in"
    if (!configured(p, c.id)) throw err('bridge_not_set_up', 503);
    return { guilds: [{ id: 'rooms', name: `Rooms ${MX().botId(c.id) || 'the bot'} is in`, icon: null }] };
  }
  const x = needPlatform(p);
  const list = await PL.rest(p, 'GET', '/users/@me/guilds');
  return { guilds: (Array.isArray(list) ? list : []).slice(0, 200).map(g => ({ id: String(g.id), name: g.name, icon: g.icon ? `${x.cdn}/icons/${g.id}/${g.icon}.png?size=96` : null })) };
}
async function status(me, sid) {
  const { c } = manageable(me, sid);
  store.ensure();
  const rows = db.all('SELECT * FROM bridge_guilds WHERE community_id = ? ORDER BY id', c.id);
  const bridges = await Promise.all(rows.map(async b => {
    const links = db.all('SELECT bc.*, ch.cid, ch.type FROM bridge_channels bc JOIN channels ch ON ch.id = bc.channel_id WHERE bc.bridge_id = ?', b.id);
    let ext = [], problem = null;
    if (!configured(b.platform, c.id)) problem = 'bridge_not_set_up';
    else if (b.platform === MATRIX) {
      try { ext = (await MX().rooms(false, c.id)).map(r => ({ id: r.id, name: r.name, category: '', kind: 'text', ...(r.encrypted ? { encrypted: true } : {}) })); } catch { problem = 'unreachable'; }
    } else {
      try {
        const chans = await guildThing(b.platform, b.guild_id, 'channels', true);
        const cats = new Map(chans.filter(x => x.type === 4).map(x => [String(x.id), x.name]));
        const voiceOk = b.platform === 'discord', forumOk = FORUM_PLATFORMS.includes(b.platform);
        ext = chans.filter(x => TEXTISH.includes(x.type) || (voiceOk && VB().VOICE_TYPES.includes(x.type)) || (forumOk && FORUMS.includes(x.type))).sort((x, y) => x.position - y.position)
          .map(x => ({ id: String(x.id), name: x.name, category: cats.get(String(x.parent_id)) || '', kind: extKind(x.type) }));
      } catch (e) { problem = e.status === 404 || e.status === 403 ? 'bot_not_in_server' : 'unreachable'; }
    }
    return {
      platform: b.platform, platform_name: platformName(b.platform), guild_id: b.guild_id, guild_name: b.guild_name, enabled: !!b.enabled, problem, ...MB().switches(b),
      members: b.platform === MATRIX ? 'on' : MB().state(b.platform),
      links: links.map(l => ({ cid: l.cid, ext_channel_id: l.ext_channel_id, ext_name: l.ext_name, hook: !!l.hook_id, kind: l.type === 'voice' ? 'voice' : l.type === 'forum' ? 'forum' : 'text' })),
      ext_channels: ext,
    };
  }));
  return { bridges, bridge: bridges[0] || null, links: bridges[0]?.links || [], ext_channels: bridges[0]?.ext_channels || [], voice_links: VB().canRun() };
}
const norm = n => String(n).toLowerCase().replace(/[^a-z0-9]/g, '');
async function link(me, sid, p, gid, automap = true) {
  const { c, snap } = manageable(me, sid);
  if (p === MATRIX) {
    if (!configured(p, c.id)) throw err('bridge_not_set_up', 503);
    store.ensure();
    if (db.get('SELECT 1 FROM bridge_guilds WHERE community_id = ? AND platform = ?', c.id, p)) throw err('already_bridged');
    const all = await MX().rooms(true, c.id).catch(() => { throw err('platform_unreachable', 502); });
    const id = Number(db.run('INSERT INTO bridge_guilds (community_id, platform, guild_id, guild_name, created_by, created_at, verified) VALUES (?, ?, ?, ?, ?, ?, 1)', c.id, p, 'rooms', clean(MX().botId(c.id), 100), me.id, now()).lastInsertRowid);
    if (automap) { // a room and a text channel with the same name (lowercase, letters and digits only) = linked
      for (const ch of snap.channels.filter(x => (x.type || 'text') === 'text')) {
        const m = all.find(x => !x.encrypted && norm(x.name) && norm(x.name) === norm(ch.name));
        if (m && !linkByExt(p, m.id)) db.run('INSERT OR IGNORE INTO bridge_channels (channel_id, bridge_id, ext_channel_id, ext_name) VALUES (?, ?, ?, ?)', ch.id, id, m.id, clean(m.name, 100));
      }
    }
    C.channelsChanged(c);
    return status(me, sid);
  }
  needPlatform(p);
  if (!/^\d{1,24}$/.test(String(gid))) throw err('bad_guild');
  store.ensure();
  if (db.get('SELECT 1 FROM bridge_guilds WHERE community_id = ? AND platform = ?', c.id, p)) throw err('already_bridged');
  // the bot is shared by every server here: a guild goes to one server, and only to someone who showed they run it over there
  const other = CL().linkedElsewhere(c.id, p, gid);
  if (other) throw err('guild_already_linked', 409, { sid: other.sid });
  if (!require('../auth').isAdmin(me) && !CL().verified(c.id, p, gid)) throw err('guild_not_verified', 403, { platform: p, guild_id: String(gid) });
  let g;
  try { g = await guildThing(p, gid, '', true); } catch (e) { if (e.status === 404 || e.status === 403) throw err('bot_not_in_server', 404); throw err('platform_unreachable', 502); }
  const id = Number(db.run('INSERT INTO bridge_guilds (community_id, platform, guild_id, guild_name, created_by, created_at, verified) VALUES (?, ?, ?, ?, ?, ?, 1)', c.id, p, String(gid), clean(g.name, 100), me.id, now()).lastInsertRowid);
  CL().spend(c.id, p, gid);
  if (automap) { // same name (lowercase, letters and digits only) = linked
    const all = await guildThing(p, gid, 'channels', true).catch(() => []);
    for (const ch of snap.channels.filter(x => (x.type || 'text') === 'text' || (p === 'discord' && x.type === 'voice') || (FORUM_PLATFORMS.includes(p) && x.type === 'forum'))) {
      const kinds = ch.type === 'voice' ? VB().VOICE_TYPES : ch.type === 'forum' ? FORUMS : TEXTISH;
      const m = all.find(x => kinds.includes(x.type) && norm(x.name) === norm(ch.name));
      if (m && !linkByExt(p, m.id)) db.run('INSERT OR IGNORE INTO bridge_channels (channel_id, bridge_id, ext_channel_id, ext_name) VALUES (?, ?, ?, ?)', ch.id, id, String(m.id), clean(m.name, 100));
    }
    for (const l of db.all(`${LINK_SQL} JOIN channels ch ON ch.id = bc.channel_id WHERE bc.bridge_id = ? AND ch.type != 'voice'`, id)) await ensureHook(l).catch(e => console.error('[bridge] hook', e.message));
  }
  C.channelsChanged(c);
  VB().linksChanged();
  MB().linked(p, String(gid), c.id);
  return status(me, sid);
}
function bridgeRow(c, p) {
  store.ensure();
  if (!p) p = db.get('SELECT platform FROM bridge_guilds WHERE community_id = ? ORDER BY id LIMIT 1', c.id)?.platform;
  if (p && p !== MATRIX && !PL.IDS.includes(p)) throw err('bad_platform', 404);
  return p ? db.get('SELECT * FROM bridge_guilds WHERE community_id = ? AND platform = ?', c.id, p) : null;
}
async function setEnabled(me, sid, p, on) {
  const { c } = manageable(me, sid);
  const b = bridgeRow(c, p);
  if (!b) throw err('not_bridged');
  db.run('UPDATE bridge_guilds SET enabled = ? WHERE id = ?', on ? 1 : 0, b.id);
  C.channelsChanged(c);
  VB().linksChanged();
  if (on) MB().linked(b.platform, b.guild_id, c.id); else MB().unlinked(b.platform, b.guild_id, c.id);
  return status(me, sid);
}
async function unlink(me, sid, p) {
  const { c } = manageable(me, sid);
  const b = bridgeRow(c, p);
  if (!b) return status(me, sid);
  await removeBridge(b);
  return status(me, sid);
}
// a link goes (unlinked here, or `!ember-unlink` over there): its webhooks are deleted
async function removeBridge(b) {
  for (const l of db.all('SELECT * FROM bridge_channels WHERE bridge_id = ?', b.id)) {
    if (l.hook_id && configured(b.platform)) await PL.rest(b.platform, 'DELETE', `/webhooks/${l.hook_id}/${l.hook_token}`, null, { auth: false }).catch(() => {});
  }
  db.run('DELETE FROM bridge_guilds WHERE id = ?', b.id);
  MB().unlinked(b.platform, b.guild_id, b.community_id);
  const c = db.get('SELECT * FROM communities WHERE id = ?', b.community_id);
  if (c) C.channelsChanged(c);
  VB().linksChanged();
}
async function setChannel(me, sid, cid, p, extId) {
  const { c } = manageable(me, sid);
  const b = bridgeRow(c, p);
  if (!b) throw err('not_bridged');
  const { ch } = C.findChannel(cid, me);
  if (ch.community_id !== c.id) throw err('channel_not_found', 404);
  const old = db.get('SELECT * FROM bridge_channels WHERE channel_id = ? AND bridge_id = ?', ch.id, b.id);
  if (old?.hook_id && String(old.ext_channel_id) !== String(extId || '') && configured(b.platform)) await PL.rest(b.platform, 'DELETE', `/webhooks/${old.hook_id}/${old.hook_token}`, null, { auth: false }).catch(() => {});
  // a forum linked somewhere else (or not at all): its posts' threads belonged to the old one
  if (old && String(old.ext_channel_id) !== String(extId || '') && ch.type === 'forum') db.run('DELETE FROM bridge_threads WHERE bridge_id = ? AND post_id IN (SELECT id FROM channels WHERE parent_id = ?)', b.id, ch.id);
  if (!extId) db.run('DELETE FROM bridge_channels WHERE channel_id = ? AND bridge_id = ?', ch.id, b.id);
  else if (b.platform === MATRIX) {
    if (!configured(MATRIX, c.id)) throw err('bridge_not_set_up', 503);
    if ((ch.type || 'text') !== 'text') throw err('text_channels_only');
    const all = await MX().rooms(true, c.id).catch(() => { throw err('platform_unreachable', 502); });
    const x = all.find(r => r.id === String(extId));
    if (!x) throw err('channel_not_found', 404);
    if (x.encrypted) throw err('room_encrypted'); // the bot holds no keys: it could neither read nor be read there
    const taken = linkByExt(MATRIX, x.id);
    if (taken && taken.channel_id !== ch.id) throw err('already_linked');
    if (String(old?.ext_channel_id) !== x.id) db.run('REPLACE INTO bridge_channels (channel_id, bridge_id, ext_channel_id, ext_name) VALUES (?, ?, ?, ?)', ch.id, b.id, x.id, clean(x.name, 100));
  } else {
    needPlatform(b.platform);
    const isVoice = ch.type === 'voice', isForum = ch.type === 'forum';
    if (isVoice && b.platform !== 'discord') throw err('text_channels_only');
    if (isForum && !FORUM_PLATFORMS.includes(b.platform)) throw err('forums_discord_only');
    if (!isVoice && !isForum && (ch.type || 'text') !== 'text') throw err('text_channels_only');
    const chans = await guildThing(b.platform, b.guild_id, 'channels', true).catch(e => { throw err(e.status === 404 || e.status === 403 ? 'bot_not_in_server' : 'platform_unreachable', e.status === 404 ? 404 : 502); });
    const there = chans.find(y => String(y.id) === String(extId));
    const x = there && (isVoice ? VB().VOICE_TYPES : isForum ? FORUMS : TEXTISH).includes(there.type) ? there : null;
    if (!x) throw there ? err(isVoice ? 'voice_channels_only' : isForum ? 'forum_channels_only' : 'text_channels_only') : err('channel_not_found', 404);
    const taken = linkByExt(b.platform, x.id);
    if (taken && taken.channel_id !== ch.id) throw err('already_linked');
    if (String(old?.ext_channel_id) !== String(x.id)) db.run('REPLACE INTO bridge_channels (channel_id, bridge_id, ext_channel_id, ext_name) VALUES (?, ?, ?, ?)', ch.id, b.id, String(x.id), clean(x.name, 100));
    const l = db.get(`${LINK_SQL} WHERE bc.channel_id = ? AND bc.bridge_id = ?`, ch.id, b.id);
    if (!isVoice) { try { await ensureHook(l); } catch (e) { throw err(e.status === 403 ? 'bot_needs_webhooks' : 'bridge_failed'); } }
  }
  C.channelsChanged(c);
  VB().linksChanged();
  if (b.platform === MATRIX) MB().unlinked(MATRIX, b.guild_id, c.id); // (its rooms changed: read them again)
  return status(me, sid);
}
// show this bridge's members here / their status (PROTOCOL §16.8)
async function setMembers(me, sid, p, body = {}) {
  const { c } = manageable(me, sid);
  const b = bridgeRow(c, p);
  if (!b) throw err('not_bridged');
  MB().setSwitches(b, body);
  return status(me, sid);
}

// ---------------------------------------------------------------- lifecycle
let pruneTimer = null, unhook = [];
function init() {
  store.ensure();
  const M_ = M();
  unhook.forEach(f => f()); unhook = [M_.onPost(onPost), M_.onEdit(onEdit), M_.onDelete(onDelete), F().onPostChange(onPostChange)];
  for (const p of PL.IDS) if (configured(p)) startClient(p);
  config.events.off('change', onConfig); config.events.on('change', onConfig);
  MX().init();
  VB().init();
  clearInterval(pruneTimer);
  pruneTimer = setInterval(() => { try { db.run('DELETE FROM bridge_msgs WHERE created_at < ?', now() - RETENTION); db.run('DELETE FROM bridge_msgs_extra WHERE created_at < ?', now() - RETENTION); } catch { /* closed */ } }, 6 * 3600e3);
  pruneTimer.unref();
  try { db.run('DELETE FROM bridge_msgs WHERE created_at < ?', now() - RETENTION); } catch { /* fine */ }
}
// bridges.discord_shards changed: the Discord bot connects again with the new count
function onConfig() { const s = shards.get('discord'); if (s && s.list.length !== shardCount('discord')) startClient('discord'); }
function shutdown() {
  clearInterval(pruneTimer);
  config.events.off('change', onConfig);
  for (const p of [...clients.keys()]) stopClient(p);
  MX().shutdown();
  VB().shutdown();
  unhook.forEach(f => f()); unhook = [];
  log('[bridge] stopped');
}
const idle = () => Promise.all([...queues.values()]); // tests: wait for queued relays

module.exports = {
  init, shutdown, onEvent, onPost, onEdit, onDelete, channelTag, settingsView, saveSettings, platforms, guilds, status, link, setEnabled, unlink, setChannel, setMembers,
  hookName, textIn, textOut, idle, clients, clientFor, removeBridge, manageable, RETENTION, foreignEmojiInfo, hostAvatar, enqueue, linkByExt, onTyping, typingStart, typingStop,
};
