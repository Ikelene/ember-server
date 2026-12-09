'use strict';
// Plugins and the dynamic channels they draw (PROTOCOL §18). A plugin is a program somewhere else (a Minecraft server with Ember Link,
// a script) that connects to /plugin-gateway with a key of its own, gets linked to a community, and is picked for dynamic channels.
// It says what such a channel looks like as a tree of nodes (ui.js), or turns it into a chat it can post in as anyone.
// This file is the data side: identities, links, channel configs, views, actions, messages, the audit log and retention.
// The live sockets are in gateway.js, the screen of a channel without a plugin in setup.js, and Minecraft servers with
// Ember Link before 0.3 in legacy.js.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const config = require('../config');
const auth = require('../auth');
const uploads = require('../uploads');
const U = require('./ui');
const convert = require('./convert');
const { P } = require('../perms');
const { err, now, normalizeOrigin, log, limiter } = require('../util');

const C = () => require('../communities');
const M = () => require('../messages');
const GW = () => require('./gateway');
const LEGACY = () => require('./legacy');
const SETUP = () => require('./setup');
const SRC = () => require('./sources');
const BOTCH = () => require('./botchan');
const gateway = () => require('../gateway');

const MAX_LINKS = 25;           // plugins per community
const STATE_MAX = 8192;         // bytes of state a plugin keeps per channel
const PERSONAL_TTL = 60 * 60e3, PERSONAL_MAX = 5000;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const UNLINKED_TTL = 30 * 24 * 3600e3;
const AUDIT_TTL = 365 * 24 * 3600e3;
const origin = () => normalizeOrigin(config.publicUrl());

// ---------------------------------------------------------------- schema (own tables, not db.js migrations)
let made = null;
function ensure() {
  const raw = db.raw();
  if (!raw || made === raw) return;
  raw.exec(`
    CREATE TABLE IF NOT EXISTS game_instances (
      id INTEGER PRIMARY KEY AUTOINCREMENT, iid TEXT NOT NULL UNIQUE, pubkey TEXT NOT NULL UNIQUE, game TEXT NOT NULL DEFAULT 'minecraft',
      platform TEXT NOT NULL, software TEXT NOT NULL DEFAULT '', mc_version TEXT NOT NULL DEFAULT '', mod_version TEXT NOT NULL DEFAULT '',
      listing TEXT NOT NULL DEFAULT 'public', motd TEXT, icon_url TEXT, icon_sha256 TEXT, public_address TEXT NOT NULL DEFAULT '',
      last_status TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, created_ip_hash TEXT, last_ip_hash TEXT, banned INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS game_instances_ip ON game_instances(created_ip_hash, first_seen);
    CREATE INDEX IF NOT EXISTS game_instances_seen ON game_instances(last_seen);
    CREATE TABLE IF NOT EXISTS game_links (
      instance_id INTEGER PRIMARY KEY REFERENCES game_instances(id) ON DELETE CASCADE,
      community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, linked_by INTEGER, linked_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS game_links_community ON game_links(community_id);
    CREATE TABLE IF NOT EXISTS game_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
      instance_iid TEXT NOT NULL, user_id INTEGER, kind TEXT NOT NULL, command TEXT, status TEXT NOT NULL, output_preview TEXT, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS game_audit_community ON game_audit(community_id, id);
  `);
  // (the tables are from when only Minecraft servers connected; what every plugin says about itself came later)
  const cols = raw.prepare('PRAGMA table_info(game_instances)').all().map(x => x.name);
  for (const [k, t] of [['app', 'TEXT'], ['name', "TEXT NOT NULL DEFAULT ''"], ['about', "TEXT NOT NULL DEFAULT ''"]]) if (!cols.includes(k)) raw.exec(`ALTER TABLE game_instances ADD COLUMN ${k} ${t}`);
  made = raw;
}

// ---------------------------------------------------------------- identity
// iid = "g" + first 16 hex of sha256(SPKI DER); pairing tag = top 30 bits of sha256 bytes 8..11 as 6 Crockford chars
function identityOf(der) {
  const h = crypto.createHash('sha256').update(der).digest();
  const n = h.readUInt32BE(8) >>> 2;
  let tag = '';
  for (let i = 5; i >= 0; i--) tag += CROCKFORD[(n >>> (i * 5)) & 31];
  return { iid: 'g' + h.toString('hex').slice(0, 16), tag: `${tag.slice(0, 3)}-${tag.slice(3)}`, tagRaw: tag };
}
const normTag = v => String(v || '').toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');

const instanceRow = iid => { ensure(); return db.get('SELECT * FROM game_instances WHERE iid = ?', String(iid || '')) || null; };
const linkOfIid = iid => { ensure(); return db.get('SELECT l.* FROM game_links l JOIN game_instances i ON i.id = l.instance_id WHERE i.iid = ?', String(iid || '')) || null; };
const linksOf = communityId => { ensure(); return db.all('SELECT l.*, i.iid FROM game_links l JOIN game_instances i ON i.id = l.instance_id WHERE l.community_id = ? ORDER BY l.linked_at', communityId); };

// ---------------------------------------------------------------- segments
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const plainText = (v, n) => String(v ?? '').replace(/§[0-9a-fk-orx]/gi, '').replace(CTRL, '').replace(/\s+/g, ' ').trim().slice(0, n);
const HEX = /^#[0-9a-f]{6}$/i;
// a segment list from Minecraft (MOTD, status) -> safe to store / show. No links, hovers or obfuscation; 2 lines.
function cleanSegments(list, { maxSegs = 20, maxChars = 120, lines = 2, links = false } = {}) {
  const out = [];
  let used = 0, nl = 0;
  for (const s of (Array.isArray(list) ? list : []).slice(0, maxSegs)) {
    if (!s || typeof s !== 'object') continue;
    let text = String(s.text ?? '').replace(/§[0-9a-fk-orx]/gi, '').replace(/\r\n?/g, '\n').replace(CTRL, '').replace(/[ \t]+/g, ' ');
    const parts = text.split('\n');
    if (nl + parts.length - 1 >= lines) { text = parts.slice(0, Math.max(0, lines - nl)).join('\n'); nl = lines; } else nl += parts.length - 1;
    if (used + text.replace(/\n/g, '').length > maxChars) text = text.slice(0, Math.max(0, maxChars - used));
    if (!text) { if (nl >= lines || used >= maxChars) break; continue; }
    used += text.replace(/\n/g, '').length;
    const seg = { text };
    if (HEX.test(String(s.color || ''))) seg.color = String(s.color).toLowerCase();
    for (const k of ['b', 'i', 'u', 's']) if (s[k] === true) seg[k] = true;
    if (links && /^https:\/\/\S{1,500}$/.test(String(s.link || ''))) seg.link = String(s.link);
    out.push(seg);
    if (used >= maxChars || nl >= lines) break;
  }
  if (out.length) { out[0].text = out[0].text.replace(/^\s+/, ''); out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, ''); }
  return out.filter(s => s.text);
}
const segmentsPlain = segs => (segs || []).map(s => s.text).join('');
const motdOf = r => { try { return JSON.parse(r?.motd || '[]'); } catch { return []; } };
// what it calls itself; Ember Link before 0.3 has only a MOTD
const nameOf = r => (r?.name ? r.name : plainText(segmentsPlain(motdOf(r)).split('\n')[0], 80) || 'Minecraft server');
const appOf = r => { try { const a = JSON.parse(r?.app || 'null'); if (a?.id) return a; } catch { /* below */ } return convert.MINECRAFT; };

// an Ember message -> pieces of text for a plugin (bold / italic / underline / strike / code, spoilers, mentions, links, emojis)
const MAX_SEG_CHARS = 400;
function toSegments(msg, snap) {
  const roles = snap.roles;
  let body = String(msg.body || '');
  body = body.replace(/^-# Forwarded from [^\n]*\n?/, '');
  const blocks = [];
  body = body.replace(/```(?:[\w+-]*\n)?([\s\S]*?)```/g, (_, code) => { blocks.push(code.replace(/\s+/g, ' ').trim()); return `\u0001${blocks.length - 1}\u0001`; });
  body = body.split('\n').map(l => l.replace(/^\s*#{1,3}\s+/, '').replace(/^\s*-#\s+/, '').replace(/^\s*>{1,3}\s?/, '').replace(/^(\s*)[-*]\s+/, '$1')).join(' ');
  body = body.replace(/<t:(\d{1,12})(?::[tTdDfFR])?>/g, (_, s) => new Date(Number(s) * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC');
  body = body.replace(/<emoji:[a-z0-9.-]+\/(?:(\w{1,32})-e[0-9a-f]{10}|[\w-]{1,64})>/gi, (_, n) => `:${n || 'emoji'}:`);
  body = body.replace(/\s+/g, ' ').trim();
  const out = [];
  const push = (text, style = {}) => {
    if (!text) return;
    const last = out[out.length - 1];
    const same = last && JSON.stringify({ ...last, text: '' }) === JSON.stringify({ ...style, text: '' });
    if (same && !style.link && !style.hover) last.text += text; else out.push({ text, ...style });
  };
  const RE = /\u0001(\d+)\u0001|`([^`]+)`|\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\|\|(.+?)\|\||\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|<@&(r[0-9a-f]{10})>|<a?:(\w{1,32}):e[0-9a-f]{10}>|(https?:\/\/[^\s<>]+)|(?<![\w@])@([A-Za-z0-9_.-]{2,32})/g;
  function parse(text, style) {
    let i = 0;
    for (const m of text.matchAll(new RegExp(RE.source, 'g'))) {
      push(text.slice(i, m.index), style);
      i = m.index + m[0].length;
      if (m[1] !== undefined) push(blocks[Number(m[1])] || '', { ...style, code: true });
      else if (m[2] !== undefined) push(m[2], { ...style, code: true });
      else if (m[3] !== undefined) push(m[3], { ...style, link: m[4], u: true });
      else if (m[5] !== undefined) parse(m[5], { ...style, b: true });
      else if (m[6] !== undefined) parse(m[6], { ...style, u: true });
      else if (m[7] !== undefined) parse(m[7], { ...style, s: true });
      else if (m[8] !== undefined) push('[spoiler]', { ...style, hover: plainText(m[8].replace(/\u0001\d+\u0001/g, ''), 200) });
      else if (m[9] !== undefined) parse(m[9], { ...style, i: true });
      else if (m[10] !== undefined) parse(m[10], { ...style, i: true });
      else if (m[11] !== undefined) { const r = roles.find(x => x.rid === m[11]); push(`@${r ? r.name : 'role'}`, { ...style, color: r?.color && HEX.test(r.color) ? r.color.toLowerCase() : '#8ab4ff' }); }
      else if (m[12] !== undefined) push(`:${m[12]}:`, style);
      else if (m[13] !== undefined) push(m[13], { ...style, link: m[13], u: true });
      else if (m[14] !== undefined) push(`@${m[14]}`, { ...style, color: '#8ab4ff' });
    }
    push(text.slice(i), style);
  }
  parse(body, {});
  for (const a of msg.attachments || []) {
    const kind = a.type === 'image' || a.type === 'gif' ? 'image' : a.type === 'video' ? 'video' : 'file';
    if (/^https?:\/\//.test(String(a.url || ''))) { push(' '); push(`[${kind}]`, { link: a.url, u: true }); }
  }
  if (!out.length && msg.embeds?.length) { const e = msg.embeds[0] || {}; push(`[embed] ${plainText(e.title || e.description || '', 80)}`.trim()); }
  let used = 0;
  const capped = [];
  for (const s of out) {
    if (used + s.text.length > MAX_SEG_CHARS) { capped.push({ ...s, text: s.text.slice(0, Math.max(0, MAX_SEG_CHARS - used - 3)) + '...' }); break; }
    capped.push(s);
    used += s.text.length;
  }
  return capped.filter(s => s.text);
}

// ---------------------------------------------------------------- dynamic channels
// config = { plugin: iid | null, app, access: 'everyone' | 'managers', mode: 'ui' | 'chat', readonly?, state }. People only pick the
// plugin; access, mode and readonly are what its view says (kept here for permission checks), state is the plugin's own
const cfgOf = ch => { const c = ch?.config; if (c && typeof c === 'object') return c; try { return JSON.parse(c || '{}') || {}; } catch { return {}; } };
const blank = cfg => ({ plugin: null, app: cfg?.app || null, access: 'managers', mode: 'ui', state: cfg?.state || {} });
const pluggedIn = (cfg, inst) => ({ plugin: inst.iid, app: appOf(inst), access: 'managers', mode: 'ui', state: cfg?.app?.id === appOf(inst).id ? cfg.state || {} : {} }); // (the same kind of plugin finds its settings again)
// a bot can draw channels of its own (botchan.js, PROTOCOL §18.13): its "plugin id" is its principal (b:3), config.bot is its user id
const isBotIid = iid => /^b:\d+$/.test(String(iid));
function channelsOf(iid) {
  if (isBotIid(iid)) return db.all("SELECT * FROM channels WHERE type = 'dynamic' AND config LIKE ?", `%"plugin":"${iid}"%`).filter(ch => cfgOf(ch).plugin === iid);
  const link = linkOfIid(iid);
  return link ? db.all("SELECT * FROM channels WHERE community_id = ? AND type = 'dynamic' ORDER BY position, id", link.community_id).filter(ch => cfgOf(ch).plugin === iid) : [];
}
function attachedChannel(iid, cid) {
  const ch = channelsOf(iid).find(x => x.cid === String(cid || ''));
  if (!ch) throw err('unknown_channel', 404);
  return ch;
}
const channelInfo = ch => { const cfg = cfgOf(ch); return { cid: ch.cid, name: ch.name, topic: ch.topic || '', mode: cfg.mode, access: cfg.access, state: cfg.state || {}, drawn: !!viewRow(ch) }; };

// communities.cleanConfig delegates here. current = the channel row being edited (or null). Only `plugin` can be set
function cleanChannelConfig(raw, snap, me, current = null) {
  const cur = current && current.type === 'dynamic' ? cfgOf(current) : blank(null);
  if (cur.bot) return cur; // a bot's own channel stays its bot's
  if (!current && me?.kind === 'bot' && raw?.bot === true) return BOTCH().config(me); // (only botchan.js passes this: a bot made it)
  if (!raw || typeof raw !== 'object' || raw.plugin === undefined || (raw.plugin || null) === (cur.plugin || null)) return cur;
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  if (!raw.plugin) return blank(cur);
  const iid = String(raw.plugin), l = linkOfIid(iid);
  if (!l || l.community_id !== snap.c.id) throw err('plugin_not_linked');
  return pluggedIn(cur, instanceRow(iid));
}
// the config every member sees (communities.publicConfig)
function publicChannelConfig(ch) {
  const cfg = cfgOf(ch), inst = cfg.plugin && !cfg.bot ? instanceRow(cfg.plugin) : null, bot = cfg.bot ? auth.userById(cfg.bot) : null;
  return { plugin: cfg.plugin || null, ...(cfg.bot ? { bot: bot?.principal || null } : {}), plugin_name: inst ? nameOf(inst) : bot ? (bot.display_name || bot.username) : null, plugin_icon: inst?.icon_url || bot?.pfp || null, app: cfg.app || null, mode: cfg.mode === 'chat' ? 'chat' : 'ui', access: cfg.access === 'everyone' ? 'everyone' : 'managers', readonly: !!cfg.readonly };
}
const saveCfg = (ch, cfg) => { ch.config = JSON.stringify(cfg); db.run('UPDATE channels SET config = ? WHERE id = ?', ch.config, ch.id); };

// a channel was made, edited or deleted: whoever has it open draws it again when its plugin changed, and the plugins hear about it
const plugOf = new Map(); // cid -> the plugin it had
function channelsChanged(c) {
  for (const ch of db.all("SELECT cid, config FROM channels WHERE community_id = ? AND type = 'dynamic'", c.id)) {
    const plug = cfgOf(ch).plugin || null;
    if (plugOf.has(ch.cid) && plugOf.get(ch.cid) === plug) continue;
    plugOf.set(ch.cid, plug);
    for (const k of personal.keys()) if (k.startsWith(ch.cid + ':')) personal.delete(k);
    gateway().emit(c.id, { type: 'dynamic_refresh', server: c.sid, channel: ch.cid });
  }
  for (const l of linksOf(c.id)) GW().syncChannels(l.iid);
}

// ---------------------------------------------------------------- views
// the last view the channel's plugin drew (it stays while the plugin is away)
function viewRow(ch) {
  const r = db.get('SELECT * FROM dynamic_views WHERE channel_id = ?', ch.id);
  if (!r || r.plugin !== cfgOf(ch).plugin) return null;
  return { view: JSON.parse(r.view), rev: r.rev, raw: r.view };
}
const personal = new Map(); // cid:userId -> { view, rev, at }: views for one person, in memory
let personalRev = 0;
function personalOf(ch, userId) {
  const k = `${ch.cid}:${userId}`, p = personal.get(k);
  if (p && now() - p.at > PERSONAL_TTL) { personal.delete(k); return null; }
  return p || null;
}
const isManager = (snap, uid) => snap.can(uid, P.MANAGE_SERVER);
const communityOf = x => db.get('SELECT * FROM communities WHERE id = ?', x.community_id);

// the plugin draws a channel again: everyone who has it open sees it at once
function setView(iid, cid, raw) {
  const ch = attachedChannel(iid, cid), view = U.cleanView(raw, instanceRow(iid)?.icon_url), str = JSON.stringify(view);
  const old = viewRow(ch), c = communityOf(ch);
  if (old?.raw === str) return old.rev;
  db.run(`INSERT INTO dynamic_views (channel_id, plugin, view, rev, updated_at) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(channel_id) DO UPDATE SET plugin = excluded.plugin, view = excluded.view, rev = rev + 1, updated_at = excluded.updated_at`, ch.id, iid, str, now());
  const cfg = cfgOf(ch), readonly = view.mode === 'chat' && !!view.readonly;
  if (cfg.mode !== view.mode || cfg.access !== view.access || !!cfg.readonly !== readonly) { // who sees it or may type in it changed
    saveCfg(ch, { ...cfg, mode: view.mode, access: view.access, readonly });
    C().channelsChanged(c);
  }
  const rev = viewRow(ch).rev, ev = { type: 'dynamic_view', server: c.sid, channel: ch.cid, rev };
  const snap = U.splits(view) || U.hasSources(U.rootOf(view)) ? C().snapOf(c) : null, fill = v => (snap ? U.fillView(v, SRC().provider(snap, null)) : v); // (pickers: what everyone may see; opening the channel lists it for the person)
  if (U.splits(view)) {
    gateway().emit(c.id, { ...ev, view: fill(view) }, { filter: uid => isManager(snap, uid) });
    gateway().emit(c.id, { ...ev, view: fill(U.viewFor(view, false)) }, { filter: uid => !isManager(snap, uid), quiet: true });
  } else gateway().emit(c.id, { ...ev, view: fill(view) });
  return rev;
}
// a view for one person only (an answer to what they pressed, a settings page): it covers the channel until it is taken away (view null)
function setPersonal(iid, cid, user, raw) {
  const ch = attachedChannel(iid, cid), snap = C().snapById(ch.community_id);
  if (!user || !snap.isMember(user.id) || !snap.canView(snap.byCid(ch.cid), user.id)) throw err('unknown_user', 404);
  const k = `${ch.cid}:${user.id}`, view = raw == null ? null : U.viewFor(U.cleanView(raw, instanceRow(iid)?.icon_url), isManager(snap, user.id));
  if (!view && !personal.has(k)) return;
  const rev = ++personalRev;
  personal.delete(k);
  if (view) personal.set(k, { view, rev, at: now() });
  if (personal.size > PERSONAL_MAX) personal.delete(personal.keys().next().value);
  gateway().pushToUser(user.id, { type: 'dynamic_view', server: snap.c.sid, channel: ch.cid, rev, personal: true, view: U.fillView(view, SRC().provider(snap, user.id)) });
}
const closePersonal = (ch, user) => { personal.delete(`${ch.cid}:${user.id}`); };
function setState(iid, cid, state) {
  const ch = attachedChannel(iid, cid);
  if (!U.isObj(state)) throw err('bad_state', 400, { message: 'state must be an object' });
  if (Buffer.byteLength(JSON.stringify(state)) > STATE_MAX) throw err('bad_state', 400, { message: `state is over ${STATE_MAX} bytes` });
  saveCfg(ch, { ...cfgOf(ch), state });
}

const note = (tone, title, text) => ({ mode: 'ui', access: 'managers', body: [{ type: 'notice', tone, title, text }] });
// what someone sees in the channel right now
function openChannel(ch, snap, user) {
  if (cfgOf(ch).bot) return BOTCH().open(ch, snap, user);
  const cfg = cfgOf(ch), manager = isManager(snap, user.id), inst = cfg.plugin ? instanceRow(cfg.plugin) : null;
  if (!inst) return { view: manager ? SETUP().view(ch, snap, user) : note('neutral', 'Nothing here yet', 'Someone who can manage the server still has to pick a plugin for this channel.'), rev: 0, personal: null, plugin: null, online: true, last_seen: null, logs: {} };
  const live = GW().liveOf(inst.iid), v = viewRow(ch), mine = personalOf(ch, user.id);
  let view = v ? U.viewFor(v.view, manager) : null;
  if (!view && cfg.mode === 'chat') view = { mode: 'chat', access: cfg.access };
  if (!view) {
    view = GW().sessionOf(inst.iid)?.v === 1 ? note('warning', 'Update Ember Link', 'This Minecraft server runs an older Ember Link. Version 0.3 or newer draws this channel.')
      : note('neutral', `Waiting for ${nameOf(inst)}`, live.online ? 'The plugin is connected but has not drawn this channel yet.' : 'The plugin has to come online to draw this channel.');
  }
  const pick = SRC().provider(snap, user.id);
  view = U.fillView(view, pick);
  return {
    view, rev: v?.rev || 0, personal: mine ? { view: U.fillView(mine.view, pick), rev: mine.rev } : null, plugin: { iid: inst.iid, name: nameOf(inst), icon: inst.icon_url || null, app: appOf(inst) },
    online: !!live.online, last_seen: live.last_seen || inst.last_seen, logs: logsIn(inst.iid, mine?.view, view),
  };
}
function broadcastStatus(iid) {
  const l = linkOfIid(iid), c = l && communityOf(l);
  if (!c) return;
  const live = GW().liveOf(iid);
  for (const ch of channelsOf(iid)) gateway().emit(c.id, { type: 'dynamic_status', server: c.sid, channel: ch.cid, online: !!live.online, last_seen: live.last_seen || null });
}

// ---------------------------------------------------------------- logs: lines a plugin streams into its `log` nodes (in memory)
function logNodes(nodes, out = [], managers = false) {
  for (const n of nodes || []) { const m = managers || n.only === 'managers'; if (n.type === 'log') out.push({ id: n.id, managers: m }); else if (n.children) logNodes(n.children, out, m); }
  return out;
}
function logsIn(iid, ...views) {
  const out = {};
  for (const v of views) for (const n of logNodes(U.rootOf(v))) out[n.id] = GW().logLines(iid, n.id);
  return out;
}
function broadcastLog(iid, id, lines, clear) {
  const l = linkOfIid(iid), c = l && communityOf(l);
  if (!c) return;
  for (const ch of channelsOf(iid)) {
    const n = logNodes(U.rootOf(viewRow(ch)?.view)).find(x => x.id === id);
    if (!n) continue;
    const snap = n.managers ? C().snapOf(c) : null;
    gateway().emit(c.id, { type: 'dynamic_log', server: c.sid, channel: ch.cid, id, lines, ...(clear ? { clear: true } : {}) }, snap ? { filter: uid => isManager(snap, uid) } : undefined);
  }
}
// older lines of a log someone can see
function olderLines(ch, snap, user, id, before) {
  const cfg = cfgOf(ch), seen = [personalOf(ch, user.id)?.view, U.viewFor(viewRow(ch)?.view, isManager(snap, user.id))];
  if (!cfg.plugin || !seen.some(v => logNodes(U.rootOf(v)).some(n => n.id === id))) throw err('unknown_log', 404);
  return GW().logLines(cfg.plugin, id, before);
}

// ---------------------------------------------------------------- someone used a channel or a message
const actionLimit = limiter(20, 10000);
const userView = (snap, u) => ({ id: u.principal, username: u.username, display_name: u.display_name || u.username, avatar: u.pfp || null, color: colorOf(snap, u.id), manager: isManager(snap, u.id) });
const shown = v => (v == null ? '' : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'on' : 'off') : String(v));
const managersOnly = (view, id) => !!U.find(U.rootOf(view), id) && !U.find(U.rootOf(U.viewFor(view, false)), id);
async function send(iid, snap, ch, user, d, auditAs) {
  const aid = auditAs ? audit(snap.c.id, iid, user.id, 'action', auditAs, 'sent', null) : null;
  const r = await (isBotIid(iid) ? BOTCH().action(snap, ch, user, d) : GW().action(iid, { channel: ch.cid, ...d, user: userView(snap, user) }));
  if (aid) { try { auditUpdate(aid, r.ok ? 'ok' : r.error === 'timeout' ? 'timeout' : 'error', r.toast?.text || r.error || null); } catch { /* closed */ } }
  if (r.error === 'offline') throw err('plugin_offline', 409);
  if (r.error === 'timeout') throw err('plugin_timeout', 504);
  if (r.view !== undefined) { try { setPersonal(iid, ch.cid, user, r.view); } catch (e) { if (isBotIid(iid)) console.error('[botchan] personal view', e.message); else GW().problem(iid, 'action.result', e); } }
  return { ok: r.ok, toast: r.toast, errors: r.errors, reset: r.reset };
}
async function act(ch, snap, user, body) {
  if (!actionLimit.hit(user.id)) throw err('rate_limited', 429);
  const cfg = cfgOf(ch), manager = isManager(snap, user.id), b = U.isObj(body) ? body : {};
  if (!cfg.plugin) { if (!manager) throw err('not_allowed', 403); return SETUP().act(ch, snap, user, b); }
  const mine = personalOf(ch, user.id)?.view, main = viewRow(ch)?.view;
  if (b.id === '$settings') { // the gear: the plugin answers with a personal view
    if (!manager || !main?.settings) throw err('not_allowed', 403);
    return send(cfg.plugin, snap, ch, user, { id: '$settings', value: null, values: {} });
  }
  // what covers the channel for them comes first
  let hit, inMine = !!mine && !!U.find(U.rootOf(mine), String(b.id ?? ''));
  hit = U.resolve(U.rootOf(inMine ? mine : U.viewFor(main, manager)), b.id, b.value, b.values, SRC().provider(snap, user.id, { all: true }));
  const said = [hit.node.label || U.plainOf(hit.node.items?.find(x => x.value === hit.value)?.title) || hit.id, ...Object.values(hit.values).map(shown).filter(Boolean)].join(': ');
  return send(cfg.plugin, snap, ch, user, { id: hit.id, value: hit.value, values: hit.values, personal: inMine || undefined }, cfg.access !== 'everyone' || managersOnly(main, hit.id) ? said : null);
}
// the parts on a message a plugin sent
async function actMessage(id, user, body) {
  if (!actionLimit.hit(user.id)) throw err('rate_limited', 429);
  const bots = /^\d{1,15}$/.test(String(id)) ? JSON.parse(db.get('SELECT app FROM messages WHERE id = ?', Number(id))?.app || '{}').bot : true; // (an ephemeral answer has a longer id)
  if (bots) return require('../interactions').runUi(user, id, body);
  const r = /^\d{1,15}$/.test(String(id)) ? db.get('SELECT m.*, c.cid FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ? AND m.app IS NOT NULL', Number(id)) : null;
  if (!r) throw err('message_not_found', 404);
  const { ch, snap } = C().findChannel(r.cid, user), app = JSON.parse(r.app), b = U.isObj(body) ? body : {};
  const hit = U.resolve(app.ui || [], b.id, b.value, b.values, SRC().provider(snap, user.id, { all: true }));
  if (!app.plugin || cfgOf(ch).plugin !== app.plugin) throw err('plugin_offline', 409);
  return send(app.plugin, snap, ch, user, { id: hit.id, value: hit.value, values: hit.values, message: String(r.id) });
}

// ---------------------------------------------------------------- messages a plugin sends
const ZW = '​';
// nothing in it pings anyone
const quiet = (t, n = 4000) => String(t ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, n).replace(/<@&/g, `<${ZW}@&`).replace(/@/g, `@${ZW}`)
  .replace(/\\([\\*_~|`[\]>#])/g, (_, c) => (c === '\\' ? c : c === '`' ? '\u02cb' : ZW + c + ZW)); // (clients have no escapes: an invisible space keeps \* from being markdown)
const picture = v => (/^https:\/\/\S{1,500}$/.test(String(v || '')) ? String(v) : null);
// a Minecraft skin as a picture becomes its head, made and kept here
const avatarOf = async v => { const S = require('./skins'); return S.hashOf(v) ? S.headFor(v).catch(() => null) : picture(v); };
async function sendMessage(iid, d) {
  const inst = instanceRow(iid), a = U.isObj(d.author) ? d.author : {};
  attachedChannel(iid, d.channel);
  const app = { id: appOf(inst).id, name: appOf(inst).name, plugin: iid, ...U.cleanMessageExtras({ ...d, color: a.color, badges: a.badges }, inst.icon_url) };
  const avatar = (await avatarOf(a.avatar)) || inst.icon_url, ch = attachedChannel(iid, d.channel); // (it may have been detached while the picture loaded)
  if (cfgOf(ch).mode !== 'chat') throw err('not_a_chat', 409, { message: 'Show a view with mode "chat" in this channel first.' });
  return M().postBridged(ch, { platform: app.id, name: plainText(a.name, 80) || nameOf(inst), avatar, body: quiet(d.text), replyTo: d.reply_to, app });
}
// one of its own messages in a channel it still draws
function ownMessage(iid, id) {
  const r = /^\d{1,15}$/.test(String(id)) ? db.get('SELECT m.id, m.body, m.app, c.cid FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ? AND m.app IS NOT NULL', Number(id)) : null;
  const app = r && JSON.parse(r.app);
  if (!app || app.plugin !== iid) throw err('message_not_found', 404);
  attachedChannel(iid, r.cid);
  return { ...r, app };
}
// { id, text?, and any of style, icon, tone, color, badges, ui (null takes it away) }: what isn't there stays
function editMessage(iid, d) {
  const m = ownMessage(iid, d.id), keys = ['style', 'icon', 'tone', 'color', 'badges', 'ui'];
  const extras = U.cleanMessageExtras(Object.fromEntries(keys.map(k => [k, d[k] === undefined ? m.app[k] : d[k] === null ? undefined : d[k]])), instanceRow(iid)?.icon_url);
  return M().editBridged(m.id, d.text === undefined ? m.body : quiet(d.text), { id: m.app.id, name: m.app.name, plugin: iid, ...extras });
}
const deleteMessage = (iid, id) => M().deleteBridged(ownMessage(iid, id).id);

// ---------------------------------------------------------------- Ember -> the plugin
function colorOf(snap, uid) {
  const mine = snap.roleIds(uid);
  const top = snap.roles.filter(r => mine.has(r.id) && r.color && HEX.test(r.color)).sort((x, y) => y.position - x.position)[0];
  return top ? top.color.toLowerCase() : null;
}
const authorColor = (snap, msg) => { const u = msg.author?.id && auth.userByPrincipal(msg.author.id); return u ? colorOf(snap, u.id) : null; };
// the plugin a channel's messages go to: one that shows a chat there and is connected
function listener(ch) { const cfg = cfgOf(ch); return ch.type === 'dynamic' && cfg.plugin && cfg.mode === 'chat' ? GW().sessionOf(cfg.plugin) : null; }
function forPlugin(msg, ctx) {
  const a = msg.author || {};
  return {
    id: String(msg.id), channel: ctx.ch.cid, text: String(msg.body || '').slice(0, 4000), segments: toSegments(msg, ctx.snap),
    author: { id: a.id || null, username: a.username || 'Ember', display_name: a.display_name || a.username || 'Ember', avatar: a.pfp || null, color: authorColor(ctx.snap, msg), bot: !!a.bot, webhook: !!a.webhook, bridge: a.bridge || undefined },
    attachments: (msg.attachments || []).map(x => ({ url: x.url, type: x.type, name: x.name })),
    reply: msg.reply ? { id: msg.reply.id, author: msg.reply.author?.display_name || msg.reply.author?.username || 'Ember', text: plainText(msg.reply.body, 200) } : null,
  };
}
function onPost(msg, ctx, meta) {
  const s = listener(ctx.ch);
  if (!s || meta.system) return;
  if (s.v === 1) LEGACY().onPost(s.iid, msg, ctx);
  else if (msg.app?.plugin !== s.iid) GW().send(s.iid, 'message', forPlugin(msg, ctx));
}
function onEdit(msg, ctx) { const s = listener(ctx.ch); if (s && s.v > 1 && msg.app?.plugin !== s.iid) GW().send(s.iid, 'message.edit', forPlugin(msg, ctx)); }
function onDelete({ id, ch }) { const s = listener(ch); if (s && s.v > 1) GW().send(s.iid, 'message.delete', { id, channel: ch.cid }); }

// ---------------------------------------------------------------- linking
const linkedByName = l => (l?.linked_by ? auth.userById(l.linked_by)?.username || null : null);
function instanceView(r) {
  if (!r) return null;
  const link = db.get('SELECT * FROM game_links WHERE instance_id = ?', r.id), live = GW().liveOf(r.iid);
  return {
    iid: r.iid, app: appOf(r), name: nameOf(r), about: r.about || '', version: r.mod_version || '', icon: r.icon_url || null, online: !!live.online, last_seen: live.last_seen || r.last_seen,
    pairing_tag: identityOf(Buffer.from(r.pubkey, 'base64')).tag, linked_by: linkedByName(link), linked_at: link ? link.linked_at : null,
    channels: link ? channelsOf(r.iid).map(ch => ({ cid: ch.cid, name: ch.name, mode: cfgOf(ch).mode })) : undefined,
  };
}
const communityInstances = communityId => linksOf(communityId).map(l => instanceView(instanceRow(l.iid))).filter(Boolean);
// who: { communityId, userId } (a link code, or an admin picking it from the connected list)
function link(inst, who) {
  ensure();
  const c = db.get('SELECT * FROM communities WHERE id = ?', who.communityId);
  if (!c) throw err('not_allowed', 403);
  if (linksOf(c.id).length >= MAX_LINKS) throw err('too_many_plugins');
  if (db.get('SELECT 1 FROM game_links WHERE instance_id = ?', inst.id)) throw err('already_linked', 409);
  db.run('INSERT INTO game_links (instance_id, community_id, linked_by, linked_at) VALUES (?, ?, ?, ?)', inst.id, c.id, who.userId || null, now());
  audit(c.id, inst.iid, who.userId, 'link', null, 'ok', null);
  return c;
}
// the channel the code or pick was made in (still without a plugin) gets this one
function attach(c, iid, cid) {
  const ch = cid && db.get("SELECT * FROM channels WHERE cid = ? AND community_id = ? AND type = 'dynamic'", cid, c.id);
  if (!ch || cfgOf(ch).plugin) return;
  saveCfg(ch, pluggedIn(cfgOf(ch), instanceRow(iid)));
  C().channelsChanged(c);
}
// by = 'ember' (Server settings) | 'plugin' (it unlinked itself)
function unlink(iid, by, user) {
  ensure();
  const inst = instanceRow(iid);
  const l = inst && db.get('SELECT * FROM game_links WHERE instance_id = ?', inst.id);
  if (!l) throw err('not_linked', 404);
  const c = communityOf(l);
  for (const ch of channelsOf(iid)) {
    if (cfgOf(ch).mode === 'chat') {
      try { M().systemMessage(M().ctxOf(ch), by === 'plugin' ? `${nameOf(inst)} unlinked itself from this channel.` : `${nameOf(inst)} was unlinked by @${user?.username || 'someone'}.`, { sysKind: 'unlink' }); } catch (e) { console.error('[plugins] unlink line', e.message); }
    }
    saveCfg(ch, blank(cfgOf(ch)));
  }
  db.run('DELETE FROM game_links WHERE instance_id = ?', inst.id);
  audit(c.id, iid, user?.id || null, 'unlink', null, 'ok', null);
  C().channelsChanged(c);
  gateway().emit(c.id, { type: 'plugin_unlinked', server: c.sid, plugin: iid });
  GW().syncChannels(iid);
  GW().send(iid, 'unlinked', { by: by === 'plugin' ? 'console' : 'ember', username: by === 'plugin' ? 'CONSOLE' : user?.username || '' });
  return { ok: true };
}

// ---------------------------------------------------------------- audit
function audit(communityId, iid, userId, kind, command, status, output) {
  ensure();
  return Number(db.run('INSERT INTO game_audit (community_id, instance_iid, user_id, kind, command, status, output_preview, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    communityId, iid, userId || null, kind, command == null ? null : String(command).slice(0, 1000), status, output == null ? null : String(output).slice(0, 500), now()).lastInsertRowid);
}
function auditUpdate(id, status, output) { db.run('UPDATE game_audit SET status = ?, output_preview = ? WHERE id = ?', status, output == null ? null : String(output).slice(0, 500), id); }
function auditList(communityId, before) {
  ensure();
  const params = [communityId];
  let where = 'a.community_id = ?';
  if (Number(before) > 0) { where += ' AND a.id < ?'; params.push(Number(before)); }
  const rows = db.all(`SELECT a.*, u.username, u.pfp, u.principal FROM game_audit a LEFT JOIN users u ON u.id = a.user_id WHERE ${where} ORDER BY a.id DESC LIMIT 51`, ...params);
  return {
    entries: rows.slice(0, 50).map(r => ({
      id: String(r.id), kind: r.kind, command: r.command, status: r.status, output_preview: r.output_preview,
      user: r.user_id ? { id: r.principal || null, username: r.username || null, pfp: r.pfp || null } : null,
      instance: r.instance_iid, instance_name: instanceRow(r.instance_iid) ? nameOf(instanceRow(r.instance_iid)) : null, created_at: r.created_at,
    })),
    has_more: rows.length > 50,
  };
}

// ---------------------------------------------------------------- icons + retention
function saveIcon(iid, buf, sha) {
  const name = `${iid}-${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8)}.png`;
  uploads.writeStored(`game-icons/${name}`, buf);
  const url = `${origin()}/uploads/game-icons/${name}`;
  db.run('UPDATE game_instances SET icon_url = ?, icon_sha256 = ? WHERE iid = ?', url, sha, iid);
  return url;
}
// hourly: audit older than a year, unlinked identities not seen for 30 days (and not connected), icons nobody uses
function purge() {
  ensure();
  db.run('DELETE FROM game_audit WHERE created_at < ?', now() - AUDIT_TTL);
  const old = db.all('SELECT i.id, i.iid FROM game_instances i LEFT JOIN game_links l ON l.instance_id = i.id WHERE l.instance_id IS NULL AND i.last_seen < ? LIMIT 1000', now() - UNLINKED_TTL);
  const gone = old.filter(r => !GW().isConnected(r.iid));
  for (const r of gone) { db.run('DELETE FROM game_instances WHERE id = ?', r.id); GW().forget(r.iid); }
  require('./skins').purge();
  try {
    const keep = new Set(db.all('SELECT icon_url FROM game_instances WHERE icon_url IS NOT NULL').map(r => path.basename(r.icon_url)));
    const dir = path.join(uploads.root(), 'game-icons');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (f.endsWith('.png') && !keep.has(f)) fs.unlinkSync(path.join(dir, f));
  } catch { /* nothing to clean */ }
  if (gone.length) log(`[plugins] purged ${gone.length} unlinked plugins`);
  return { instances: gone.length };
}

module.exports = {
  ensure, identityOf, normTag, instanceRow, linkOfIid, linksOf, plainText, cleanSegments, segmentsPlain, motdOf, nameOf, appOf, toSegments, quiet, HEX,
  isBotIid, saveCfg, viewRow, personalOf, note, isManager, cfgOf, channelsOf, channelInfo, cleanChannelConfig, publicChannelConfig, channelsChanged, setView, setPersonal, setState, openChannel, closePersonal, broadcastStatus,
  broadcastLog, olderLines, act, actMessage, sendMessage, editMessage, deleteMessage, authorColor, onPost, onEdit, onDelete,
  instanceView, communityInstances, link, attach, unlink, audit, auditUpdate, auditList, saveIcon, purge, MAX_LINKS, STATE_MAX,
};
