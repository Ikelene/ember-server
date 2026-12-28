'use strict';
// Messages: post / edit / delete / reactions / pins / read state / search, plus signature handling (PROTOCOL §8).
const { KIND_NOOKARA, NOOKARA_ID_FIELD, APP_UA, nookaraIdFields } = require('./compat');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const signing = require('./signing');
const gateway = require('./gateway');
const C = require('./communities');
const U = () => require('./plugins/ui');
const { P } = require('./perms');
const notify = require('./notify');
const { err, clean, limiter, normalizeOrigin } = require('./util');

const MSG_MAX = 4000;
const MAX_ATTACHMENTS = 10;
const MAX_PINS = 50;
const S = () => require('./settings');
const mod = () => require('./moderation');
const audit = () => require('./audit');
const sendLimit = limiter(8, 5000); // 8 messages / 5 s per user
// slowmode (PROTOCOL §6.13): when each person last sent in a channel. Kept here so deleting the message doesn't reset the
// wait; after a restart the newest stored message stands in
const lastSent = new Map(); // `${channel id}:${user id}` -> ms
function slowmodeWait(ch, me) {
  const seconds = (ch.parent_id == null ? ch.slowmode : db.get('SELECT slowmode FROM channels WHERE id = ?', ch.parent_id)?.slowmode) || 0;
  if (!seconds) return;
  const key = `${ch.id}:${me.id}`, at = Date.now();
  const last = lastSent.get(key) ?? (Number(db.get('SELECT created_at FROM messages WHERE channel_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', ch.id, me.id)?.created_at) || 0);
  const left = last + seconds * 1000 - at;
  if (left > 0) throw err('slowmode', 429, { retry_after: Math.ceil(left / 1000), slowmode: seconds });
  lastSent.set(key, at);
}
const KLIPY = /^https:\/\/([a-z0-9-]+\.)*klipy\.com\//i;
const HEX64 = /^[0-9a-f]{64}$/;

// ---------- views ----------
const SELECT_MSG = `SELECT m.*, u.principal AS u_principal, u.kind AS u_kind, u.username AS u_username, u.display_name AS u_dn, u.pfp AS u_pfp, u.nookara_id AS u_vid,
  su.username AS subject_username, su.principal AS subject_principal,
  r.id AS r_id, r.body AS r_body, r.system AS r_system, r.user_id AS r_user_id, r.author_name AS r_author_name, r.subject_user_id AS r_subject_user_id, r.subject_parts AS r_subject_parts, r.alias_name AS r_alias_name, r.alias_avatar AS r_alias_avatar,
  ru.principal AS r_principal, ru.kind AS r_kind, ru.username AS r_username, ru.display_name AS r_dn, ru.pfp AS r_pfp, ru.nookara_id AS r_vid, rsu.username AS r_subject_username, rsu.principal AS r_subject_principal
  FROM messages m LEFT JOIN users u ON u.id = m.user_id
  LEFT JOIN messages r ON r.id = m.reply_to LEFT JOIN users ru ON ru.id = r.user_id
  LEFT JOIN users su ON su.id = m.subject_user_id LEFT JOIN users rsu ON rsu.id = r.subject_user_id`;

const POLLS = () => require('./polls');
const CAPTCHA = () => require('./captcha');
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
// "X used /cmd": stored rows only carry id + username, so look the invoker up live for their current name + pfp
function interactionView(raw) {
  const i = json(raw, undefined);
  if (!i?.user?.id) return i;
  const u = auth.userByPrincipal(i.user.id);
  return u ? { ...i, user: { ...i.user, username: u.username, display_name: u.display_name || null, pfp: u.pfp || null } } : i;
}
const parseParts = v => { const p = json(v, null); return Array.isArray(p) && p.length <= 1001 && p.includes(null) && p.every(x => x === null || typeof x === 'string') ? p : null; };
// system messages that name a person: the text stays readable, the subject carries the account
function identityView(subjectId, subjectParts, subjectName, subjectPrincipal, fallback) {
  const parts = parseParts(subjectParts);
  if (subjectId != null && parts) return { body: parts.map(p => (p === null ? (subjectName ? '@' + subjectName : 'Deleted account') : p)).join(''), subject: { id: subjectPrincipal, username: subjectName || null }, body_parts: parts };
  return { body: fallback };
}
const person = (principal, kind, username, dn, pfp, vid) => ({ id: principal, kind, username, display_name: dn, pfp: pfp || null, ...nookaraIdFields(vid), ...(kind === 'remote' ? { remote: true, domain: String(principal).slice(String(principal).lastIndexOf('@') + 1), handle: username } : {}), ...(kind === 'bot' ? { bot: true, ...require('./auth').botBits(principal) } : {}) });
// the same person with their nickname on snap's server (display_name = the nick, global_display_name = their own name)
const personView = (u, snap) => nicked(person(u.principal, u.kind, u.username, u.display_name, u.pfp, u.nookara_id), snap, u.id); // a users row
const nicked = (p, snap, userId) => { const n = p && userId != null && snap?.nick ? snap.nick(userId) : null; return n ? { ...p, display_name: n, global_display_name: p.display_name, nick: n } : p; };
// webhook / bridged posts: a name and picture, no account
const outsider = (name, avatar, bridge, from) => ({ id: null, kind: null, username: name, display_name: name, pfp: avatar || null, ...nookaraIdFields(null), name_only: true, webhook: true, ...(bridge ? { bridge } : {}), ...(from ? { bridge_from: from } : {}) });
// author.bridge_from (where a bridged post was relayed from: a Velocity backend, "Discord" via CloudLink...) lives in bridge/store.js
const bridgeFrom = id => { try { return require('./bridge/store').fromOf(id); } catch { return null; } };
// alias: a bot posting under another name and picture ({ name, avatar_url }). author stays the real bot everywhere
// (mentions, notifications, blocks, reports, moderation); clients show the alias with a mask that names the real sender.
//
// unmarked aliases (Server settings > Danger zone > Advanced, owner only): when the server turns them on and the bot holds
// "Use unmarked aliases" (or Administrator), the alias carries unmarked: true and clients draw it like a normal message - no mask,
// no BOT tag. If the alias name is exactly (trimmed, any case) one member's username - or else one member's display name - of
// THIS server, member_id / member name them, and clients use that member's colour and profile card. Worked out every time a
// message is shown, so turning the setting off (or on) changes old messages too; nothing extra is stored per message.
const aliasKeyOf = s => String(s || '').trim().toLowerCase();
function unmarkedOn(snap) {
  if (snap._unmarked === undefined) { try { snap._unmarked = !!S().get(snap.c).advanced?.unmarked_aliases; } catch { snap._unmarked = false; } }
  return snap._unmarked;
}
// the one member of snap's server the alias name points at, or null (none, or ambiguous). Only ever this server's members.
function aliasMember(snap, name) {
  if (!snap._aliasMembers) snap._aliasMembers = db.all('SELECT u.id, u.principal, u.kind, u.username, u.display_name, u.pfp, u.nookara_id FROM members mb JOIN users u ON u.id = mb.user_id WHERE mb.community_id = ?', snap.c.id);
  const n = aliasKeyOf(name);
  if (!n) return null;
  const byName = snap._aliasMembers.filter(u => aliasKeyOf(u.username) === n);
  if (byName.length) return byName.length === 1 ? byName[0] : null;
  const byDisplay = snap._aliasMembers.filter(u => aliasKeyOf(u.display_name) === n);
  return byDisplay.length === 1 ? byDisplay[0] : null;
}
// alias_name / alias_avatar of a row -> what clients get. userId / kind: the real author; channelId: where the message is
function aliasView(name, avatar, { snap, userId, kind, channelId } = {}) {
  if (!name) return null;
  const out = { name, avatar_url: avatar || null, unmarked: false };
  if (!snap || kind !== 'bot' || !userId || !unmarkedOn(snap)) return out;
  if (!snap.channel(channelId)) return out; // guild channels of this very server only
  if (!snap.isMember(userId) || !snap.can(userId, P.UNMARKED_ALIASES)) return out;
  out.unmarked = true;
  const m = aliasMember(snap, name);
  if (m) { out.member_id = m.principal; out.member = nicked(person(m.principal, m.kind, m.username, m.display_name, m.pfp, m.nookara_id), snap, m.id); }
  return out;
}
const ALIAS_MAX = 32, ALIAS_AVATAR_MAX = 500;
// raw alias from a request -> undefined (not given), null (clear) or { name, avatar }. Anyone but a bot gets 403 alias_bots_only.
function cleanAlias(me, raw) {
  if (raw === undefined) return undefined;
  if (me?.kind !== 'bot') throw err('alias_bots_only', 403);
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw err('invalid_alias', 400, { message: 'alias must be an object: { name, avatar_url }' });
  if (typeof raw.name !== 'string' || /[\r\n\u2028\u2029]/.test(raw.name)) throw err('invalid_alias', 400, { message: 'alias.name must be one line of text' });
  const name = clean(raw.name.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ''), ALIAS_MAX + 1);
  if (!name || name.length > ALIAS_MAX) throw err('invalid_alias', 400, { message: `alias.name must be 1-${ALIAS_MAX} characters` });
  let avatar = null;
  if (raw.avatar_url != null && raw.avatar_url !== '') {
    const a = String(raw.avatar_url);
    let u = null; try { u = new URL(a); } catch { /* not a URL */ }
    if (a.length > ALIAS_AVATAR_MAX || !u || u.protocol !== 'https:' || u.username || u.password || /\s/.test(a)) throw err('invalid_alias', 400, { message: `alias.avatar_url must be an https:// URL of at most ${ALIAS_AVATAR_MAX} characters` });
    avatar = u.href.length <= ALIAS_AVATAR_MAX ? u.href : a;
  }
  return { name, avatar };
}

// the sticker a message was sent with; a row that is gone later stays visible as a deleted one
function stickerOf(tid) {
  const s = db.get('SELECT * FROM stickers WHERE tid = ?', tid);
  return s ? { tid: s.tid, name: s.name, url: C.stickerView(s).url, animated: !!s.animated, ...(C.stickerView(s).origin ? { origin: C.stickerView(s).origin } : {}) } : { tid, name: null, url: null, animated: false, deleted: true };
}
// the parts on a message list their roles / channels for everyone (§18.4 `source`); the answer is checked against the whole server
function appView(raw, snap) {
  const app = json(raw, undefined);
  if (!app?.ui || !raw.includes('"source"') || !U().hasSources(app.ui)) return app;
  return { ...app, ui: U().fillSources(app.ui, require('./plugins/sources').provider(snap, null)) };
}
// an attachment of ours that will be deleted: when (uploads.expires_at, so a time that moved - makeRoom - is the one shown). Not stored
// in the message: it is read each time a message goes out (PROTOCOL: message attachments)
function withExpiry(list) {
  if (!list.length) return list;
  const base = `${normalizeOrigin(config.publicUrl())}/uploads/`;
  return list.map(a => {
    if (!a || a.expired || typeof a.url !== 'string' || !a.url.startsWith(base)) return a;
    let rel; try { rel = decodeURIComponent(a.url.slice(base.length)); } catch { return a; }
    const at = db.get('SELECT expires_at FROM uploads WHERE path = ?', rel)?.expires_at;
    return at ? { ...a, expires_at: Number(at) } : a;
  });
}
function messageView(r, snap) {
  const c = snap.c;
  const author = r.system ? null
    : r.u_principal ? nicked(person(r.u_principal, r.u_kind, r.u_username, r.u_dn, r.u_pfp, r.u_vid), snap, r.user_id)
    : (r.webhook_id || r.bridge) ? outsider(r.author_name || 'Webhook', r.author_avatar, r.bridge, r.bridge ? bridgeFrom(r.id) : null)
    : r.author_name ? { id: null, kind: null, username: r.author_name, display_name: r.author_name, pfp: r.author_avatar || null, ...nookaraIdFields(null), name_only: true } : null;
  const replyAuthor = r.r_system ? null
    : r.r_principal ? nicked(person(r.r_principal, r.r_kind, r.r_username, r.r_dn, r.r_pfp, r.r_vid), snap, r.r_user_id)
    : r.r_author_name ? { id: null, kind: null, username: r.r_author_name, display_name: r.r_author_name, pfp: null, ...nookaraIdFields(null), name_only: true } : null;
  const rid = id => snap.roles.find(x => x.id === Number(id))?.rid;
  const rep = r.r_id ? identityView(r.r_subject_user_id, r.r_subject_parts, r.r_subject_username, r.r_subject_principal, r.r_body || '') : null;
  return {
    id: String(r.id), channel: snap.channel(r.channel_id)?.cid, server: c.sid, author,
    ...identityView(r.subject_user_id, r.subject_parts, r.subject_username, r.subject_principal, r.body),
    attachments: withExpiry(json(r.attachments, [])), system: !!r.system, sys_kind: r.sys_kind || undefined, pinned: !!r.pinned_at, embeds: json(r.embeds, undefined),
    reply_to: r.reply_to == null ? null : String(r.reply_to),
    alias: aliasView(r.alias_name, r.alias_avatar, { snap, userId: r.user_id, kind: r.u_kind, channelId: r.channel_id }),
    reply: r.r_id ? { id: String(r.r_id), author: replyAuthor, alias: aliasView(r.r_alias_name, r.r_alias_avatar, { snap, userId: r.r_user_id, kind: r.r_kind, channelId: r.channel_id }), ...rep, body: rep.body.slice(0, 200) } : null,
    mention_everyone: r.mention_everyone === 1 ? 'everyone' : r.mention_everyone === 2 ? 'here' : null,
    mention_roles: r.mention_roles ? String(r.mention_roles).split(',').filter(Boolean).map(rid).filter(Boolean) : [],
    created_at: r.created_at, edited_at: r.edited_at || null,
    components: json(r.components, undefined), interaction: interactionView(r.interaction),
    signature: require('./moved-signatures').view(r),
    verified: r.sig_kid ? (r.verified == null ? null : !!r.verified) : null,
    ...(r.bridge ? { bridge: r.bridge } : {}),
    ...(r.app ? { app: appView(r.app, snap) } : {}), // what a plugin put on it: badges, colour, style, parts to press (PROTOCOL §18.6)
    ...(r.poll ? { poll: POLLS().view(r) } : {}),
    ...(r.captcha ? { captcha: CAPTCHA().view(r) } : {}), // a bot's "prove you're human" (PROTOCOL §6.10)
    ...(r.sticker_id ? { sticker: stickerOf(r.sticker_id) } : {}),
    ...(r.suppress_embeds ? { suppress_embeds: true } : {}), // (the author may not embed links there: no link previews)
    ...(r.enc ? { enc: json(r.enc, null) } : {}), // a sealed DM message (PROTOCOL §4d): body is '', this is all there is
  };
}
// ?kids=a,b: only the wraps for these keys (an envelope carries one per key of every member)
function onlyWraps(msgs, kids) {
  const want = String(kids || '').split(',').filter(k => /^[\w-]{22}$/.test(k)).slice(0, 50);
  if (want.length) for (const m of msgs) if (m.enc?.wraps) m.enc = { ...m.enc, wraps: Object.fromEntries(want.filter(k => m.enc.wraps[k]).map(k => [k, m.enc.wraps[k]])) };
  return msgs;
}
const customReaction = raw => /^(?:c:)?(e[0-9a-f]{10})$/.exec(raw)?.[1]
  || /^<(?:a?):\w{1,32}:(e[0-9a-f]{10})>$/.exec(raw)?.[1]
  || /^\w{1,32}:(e[0-9a-f]{10})$/.exec(raw)?.[1];
const reactionKey = raw => customReaction(raw) ? `c:${customReaction(raw)}` : raw;
function reactionImage(raw, emojis, ext) {
  const id = customReaction(raw);
  if (!id) return {};
  const x = ext?.(id); // (this server's copy of another server's emoji comes first: an emoji row with that id belongs elsewhere)
  if (x) return { emoji_id: id, name: x.name, url: x.url, animated: !!x.animated };
  const e = emojis.get(id);
  const name = e?.name || /^<(?:a?):(\w+):/.exec(raw)?.[1] || 'deleted_emoji';
  return { emoji_id: id, name, url: e ? `${normalizeOrigin(config.publicUrl())}/uploads/${e.file}` : null, animated: !!e?.animated };
}
// reactions: [{ emoji, count, users: [first 25 usernames], user_ids: [their principals] }] in the order they were first added
function reactionsFor(ids) {
  const out = new Map();
  ids = ids.map(Number).filter(Boolean);
  if (!ids.length) return out;
  const rows = db.raw().prepare(`SELECT r.message_id, r.emoji, u.username, u.principal FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.message_id IN (${db.inList(ids)}) ORDER BY r.created_at, r.rowid`).all(...ids);
  const emojiIds = [...new Set(rows.map(r => customReaction(r.emoji)).filter(Boolean))];
  const emojis = new Map(emojiIds.length ? db.all(`SELECT * FROM emojis WHERE eid IN (${db.inList(emojiIds)})`, ...emojiIds).map(e => [e.eid, e]) : []);
  // other servers' emojis kept for the message's server (foreignReaction)
  const extIds = emojiIds;
  const ext = new Map();
  if (extIds.length) {
    for (const x of db.all(`SELECT m.id AS message_id, re.eid, re.name, re.url, re.animated FROM messages m JOIN channels ch ON ch.id = m.channel_id JOIN reaction_emojis re ON re.community_id = ch.community_id WHERE m.id IN (${db.inList(ids)}) AND re.eid IN (${db.inList(extIds)})`, ...ids, ...extIds)) ext.set(`${x.message_id}|${x.eid}`, x);
  }
  const seen = new Set();
  for (const r of rows) {
    const key = reactionKey(r.emoji), identity = `${r.message_id}|${key}|${r.principal}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (!out.has(r.message_id)) out.set(r.message_id, []);
    const list = out.get(r.message_id);
    let e = list.find(x => x.emoji === key);
    if (!e) { e = { emoji: key, ...reactionImage(r.emoji, emojis, eid => ext.get(`${r.message_id}|${eid}`)), count: 0, users: [], user_ids: [] }; list.push(e); }
    e.count++;
    if (e.users.length < 25) { e.users.push(r.username); e.user_ids.push(r.principal); }
  }
  return out;
}
// everyone who reacted to one message, per emoji (the message payload only names the first 25): GET /messages/:id/reactions.
// Same order and de-duplication as reactionsFor; each person as the usual author shape (id, username, display_name, pfp...).
const REACTORS_MAX = 1000;
function reactors(id, me) {
  const { r, snap } = messageCtx(id, me);
  const rows = db.raw().prepare('SELECT r.emoji, u.id AS uid, u.principal, u.kind, u.username, u.display_name, u.pfp, u.nookara_id FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.message_id = ? ORDER BY r.created_at, r.rowid').all(r.id);
  const emojiIds = [...new Set(rows.map(x => customReaction(x.emoji)).filter(Boolean))];
  const emojis = new Map(emojiIds.length ? db.all(`SELECT * FROM emojis WHERE eid IN (${db.inList(emojiIds)})`, ...emojiIds).map(e => [e.eid, e]) : []);
  const out = [], seen = new Set();
  for (const x of rows) {
    const key = reactionKey(x.emoji);
    if (seen.has(key + '|' + x.principal)) continue;
    seen.add(key + '|' + x.principal);
    let e = out.find(y => y.emoji === key);
    if (!e) { e = { emoji: key, ...reactionImage(x.emoji, emojis, eid => db.get('SELECT re.name, re.url, re.animated FROM reaction_emojis re JOIN channels ch ON ch.community_id = re.community_id JOIN messages m ON m.channel_id = ch.id WHERE m.id = ? AND re.eid = ?', r.id, eid)), count: 0, users: [] }; out.push(e); }
    e.count++;
    if (e.users.length < REACTORS_MAX) e.users.push(nicked(person(x.principal, x.kind, x.username, x.display_name, x.pfp, x.nookara_id), snap, x.uid));
  }
  return { reactions: out };
}
function withReactions(msgs) {
  const map = reactionsFor(msgs.map(m => m.id));
  msgs.forEach(m => { const r = map.get(Number(m.id)); if (r) m.reactions = r; });
  return msgs;
}
const viewById = (id, snap) => messageView(db.get(`${SELECT_MSG} WHERE m.id = ?`, id), snap);

// ---------- lookup ----------
function messageCtx(id, me) {
  if (!/^\d{1,15}$/.test(String(id))) throw err('message_not_found', 404);
  const r = db.get('SELECT * FROM messages WHERE id = ?', Number(id));
  const ch = r && db.get('SELECT * FROM channels WHERE id = ?', r.channel_id);
  if (!ch) throw err('message_not_found', 404);
  const c = db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  const snap = C.snapOf(c);
  if (!snap.isMember(me.id) || !snap.canView(ch, me.id)) throw err('message_not_found', 404);
  return { r, ch, c, snap };
}

// ---------- attachments ----------
function cleanAttachments(list) {
  if (!Array.isArray(list)) return [];
  const origin = normalizeOrigin(config.publicUrl());
  const out = [];
  for (const a of list.slice(0, MAX_ATTACHMENTS)) {
    const url = String(a?.url || '');
    let u; try { u = new URL(url); } catch { continue; }
    if (u.origin === origin && u.pathname.startsWith('/uploads/')) { // our own upload: trust our records, not the client
      let rel; try { rel = decodeURIComponent(u.pathname.slice('/uploads/'.length)); } catch { continue; }
      const up = db.get('SELECT * FROM uploads WHERE path = ?', rel);
      if (!up) continue;
      out.push({ url: `${origin}/uploads/${up.path}`, type: up.type, name: up.name, size: up.size, width: up.width || undefined, height: up.height || undefined, sha256: up.sha256 });
    } else if (KLIPY.test(url)) {
      out.push({ url: url.slice(0, 512), type: 'gif', name: clean(a.name, 120), size: Number(a.size) || undefined, width: Number(a.width) || undefined, height: Number(a.height) || undefined, sha256: HEX64.test(String(a.sha256 || '')) ? a.sha256 : undefined });
    }
  }
  return out;
}

// ---------- signing ----------
// -> signature row fields to store, or null when unsigned. Throws API errors.
async function checkSignature({ me, c, ch, signature, scopes, body, attachments, replyTo, editOf, sticker = null, system = false }) {
  const nookara = me && me.kind === KIND_NOOKARA;
  if (!signature) return null; // signing is optional, never required
  if (!(config.mode() === 'nookara' || config.nookaraIdentity()) || !nookara) throw err('signing_unavailable', 400); // (a homeserver whose accounts include Nookara identities signs too)
  if (!scopes?.includes('sign')) throw err('insufficient_scope', 403);
  let hashes;
  try { hashes = signing.attachmentRefs(attachments); } catch { throw err('bad_signature', 400); }
  // the signature doesn't say which issuer it named: try each one this instance accepts (two at most, the key lookup is cached)
  let res = null;
  for (const iss of signing.issuers()) {
    const payload = signing.buildPayload({
      iss, instance: normalizeOrigin(config.publicUrl()), community: c.sid, channel: ch.cid, author: me.nookara_id,
      ts: signature.ts, nonce: signature.nonce, body, attachments: hashes, reply_to: replyTo, edit_of: editOf, sticker,
    });
    res = await signing.verify({ payload, signature, nookaraId: me.nookara_id });
    if (res.ok || res.reason !== 'bad_signature') break; // only a signature over different bytes is worth another issuer
  }
  if (!res.ok) throw err('bad_signature', 400, { reason: res.reason });
  return { sig_kid: signature.kid, sig_sig: signature.sig, sig_ts: Number(signature.ts), sig_nonce: String(signature.nonce), verified: 1 };
}
const normBody = text => String(text ?? '').replace(/\r\n/g, '\n').slice(0, MSG_MAX);
// Server settings > Message rules: a server that lowered the longest message refuses longer ones (the default, MSG_MAX, still trims)
function assertLength(c, text) {
  const max = S().get(c).messages.max_length;
  if (max < MSG_MAX && String(text ?? '').replace(/\r\n/g, '\n').length > max) throw err('message_too_long', 400, { max });
}

// ---------- posting ----------
function insertMessage(ctx, f) {
  require('./managed').assertWritable(); // every way of posting ends here: users, bots, webhooks, bridges, Ember Link
  const { ch, c, snap } = ctx;
  const res = db.run(
    `INSERT INTO messages (channel_id, user_id, body, reply_to, attachments, system, sys_kind, subject_user_id, subject_parts, mention_everyone, mention_roles, author_name, author_avatar, created_at, sig_kid, sig_sig, sig_ts, sig_nonce, verified, embeds, webhook_id, bridge, via, components, interaction, sticker_id, enc, app)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ch.id, f.userId ?? null, f.body, f.replyTo ?? null, f.attachments?.length ? JSON.stringify(f.attachments) : null, f.system ? 1 : 0, f.sysKind || null,
    f.subjectId ?? null, f.subjectParts ? JSON.stringify(f.subjectParts) : null, f.everyone || 0, f.roleIds?.length ? ',' + f.roleIds.join(',') + ',' : null,
    f.authorName || null, f.authorAvatar || null, Date.now(), f.sig?.sig_kid ?? null, f.sig?.sig_sig ?? null, f.sig?.sig_ts ?? null, f.sig?.sig_nonce ?? null, f.sig?.verified ?? null,
    f.embeds?.length ? JSON.stringify(f.embeds) : null, f.webhookId ?? null, f.bridge || null, f.via ? JSON.stringify(f.via) : null,
    f.components?.length ? JSON.stringify(f.components) : null, f.interaction ? JSON.stringify(f.interaction) : null, f.stickerId || null, f.enc ? JSON.stringify(f.enc) : null, f.app ? JSON.stringify(f.app) : null);
  const id = Number(res.lastInsertRowid);
  if (f.alias) db.run('UPDATE messages SET alias_name = ?, alias_avatar = ? WHERE id = ?', f.alias.name, f.alias.avatar || null, id);
  if (f.suppressEmbeds) db.run('UPDATE messages SET suppress_embeds = 1 WHERE id = ?', id);
  if (f.poll) db.run('UPDATE messages SET poll = ?, poll_ends = ? WHERE id = ?', JSON.stringify(f.poll), f.poll.ends_at, id);
  if (f.captcha) CAPTCHA().store(id, f.captcha);
  if (f.bridge && f.bridgeFrom) require('./bridge/store').setFrom(id, f.bridgeFrom);
  db.run('UPDATE channels SET last_message_id = ? WHERE id = ?', id, ch.id);
  ch.last_message_id = id;
  if (f.userId && !f.system) db.run('INSERT INTO read_state (user_id, channel_id, last_read_id) VALUES (?, ?, ?) ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_id = excluded.last_read_id', f.userId, ch.id, id);
  const msg = viewById(id, snap);
  emitByHistory(c, ch, snap, { type: 'chat_message', message: msg, __via: publicVia(f.via) });
  afterPost(ctx, msg, f);
  return msg;
}

// ---------- extension points ----------
// onPost(fn): fn(message, ctx, meta) runs after ANY message is created (user, bot, webhook, system, bridged);
// ctx = { ch, c, snap }, meta = { system, webhook, bridged: platform | null, userId }. Returns an unsubscribe function.
const postHooks = [];
const onPost = fn => { postHooks.push(fn); return () => { const i = postHooks.indexOf(fn); if (i >= 0) postHooks.splice(i, 1); }; };
// onEdit(fn): fn(message, ctx) after a message's text changes; onDelete(fn): fn({ id, ch, c }) after one is deleted (bridges mirror them)
const editHooks = [], deleteHooks = [];
const hookList = list => fn => { list.push(fn); return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); }; };
const onEdit = hookList(editHooks), onDelete = hookList(deleteHooks);
function runHooks(list, ...args) { for (const fn of list) { try { const r = fn(...args); if (r?.catch) r.catch(e => console.error('[messages] hook', e.message)); } catch (e) { console.error('[messages] hook', e.message); } } }
function afterPost(ctx, msg, f) {
  const meta = { system: !!f.system, webhook: !!f.webhookId, bridged: f.bridge || null, userId: f.userId ?? null };
  if (!meta.system && !meta.webhook && !meta.bridged) { try { notify.deliver(ctx, msg, f.userId); } catch (e) { console.error('[messages] mentions', e.message); } }
  for (const fn of postHooks) { try { const r = fn(msg, ctx, meta); if (r?.catch) r.catch(e => console.error('[messages] onPost', e.message)); } catch (e) { console.error('[messages] onPost', e.message); } }
}
// a channel row / cid / ctx -> ctx
function ctxOf(channel) {
  if (channel?.ch && channel?.c) return channel.snap ? channel : { ...channel, snap: C.snapOf(channel.c) };
  const ch = typeof channel === 'string' ? db.get('SELECT * FROM channels WHERE cid = ?', channel) : channel;
  const c = ch && db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  if (!c) throw err('channel_not_found', 404);
  const snap = C.snapOf(c);
  return { ch: snap.channel(ch.id) || ch, c, snap };
}
// a message from outside (Discord / Fluxer / CloudLink bridges ...): { platform, name, avatar, body, attachments }
// attachments are trusted as-is (the bridge validated them): [{ url, type, name, size, width, height }]
// optional: replyTo (a message id in the same channel), from (author.bridge_from), sysKind (e.g. mc_join for game events)
function postBridged(channel, { platform, name, avatar, body, attachments, embeds, replyTo, from, sysKind, app } = {}) {
  const ctx = ctxOf(channel);
  const text = normBody(body);
  const atts = (Array.isArray(attachments) ? attachments : []).slice(0, MAX_ATTACHMENTS).filter(a => /^https?:\/\//i.test(String(a?.url || '')))
    .map(a => ({ url: String(a.url).slice(0, 1024), type: ['image', 'gif', 'video', 'audio', 'file'].includes(a.type) ? a.type : 'file', name: clean(a.name, 120), size: Number(a.size) || undefined, width: Number(a.width) || undefined, height: Number(a.height) || undefined }));
  if (!text.trim() && !atts.length && !embeds?.length && !app?.ui?.length) throw err('empty_message');
  const reply = replyTo != null && /^\d{1,15}$/.test(String(replyTo)) ? db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', Number(replyTo), ctx.ch.id)?.id ?? null : null;
  return insertMessage(ctx, {
    body: text, attachments: atts, embeds, bridge: clean(platform, 20) || 'bridge', authorName: clean(name, 80) || 'Unknown', authorAvatar: /^https?:\/\/\S+$/i.test(avatar || '') ? String(avatar).slice(0, 512) : null,
    replyTo: reply, bridgeFrom: from ? clean(from, 40) : null, sysKind: sysKind ? clean(sysKind, 12) : null, app,
  });
}
// a bridged message changed / was deleted where it came from (only rows with a `bridge`). app: what its plugin puts on it now
function editBridged(id, body, app) {
  const r = db.get('SELECT * FROM messages WHERE id = ? AND bridge IS NOT NULL', Number(id));
  if (!r) return null;
  const text = normBody(body), extras = app ? JSON.stringify(app) : r.app, said = text !== r.body;
  if ((!said && extras === r.app) || (!text.trim() && !app?.ui?.length)) return null; // Discord / Fluxer send an update when they add a link preview: same text, not an edit
  db.run('UPDATE messages SET body = ?, app = ?, edited_at = ? WHERE id = ?', text, extras, said ? Date.now() : r.edited_at, r.id);
  const ctx = ctxOf(db.get('SELECT * FROM channels WHERE id = ?', r.channel_id));
  const msg = viewById(r.id, ctx.snap);
  gateway.emit(ctx.c.id, { type: 'chat_message_update', message: msg });
  runHooks(editHooks, msg, ctx);
  return msg;
}
function deleteBridged(id) {
  const r = db.get('SELECT * FROM messages WHERE id = ? AND bridge IS NOT NULL', Number(id));
  if (!r) return false;
  const ch = db.get('SELECT * FROM channels WHERE id = ?', r.channel_id);
  const c = db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  db.run('DELETE FROM messages WHERE id = ?', r.id);
  gateway.emit(c.id, { type: 'chat_message_delete', channel: ch.cid, server: c.sid, id: String(r.id) });
  runHooks(deleteHooks, { id: String(r.id), ch, c });
  return true;
}
// a webhook post (no account, no permission checks): see webhooks.js
function postWebhook(ctx, hook, { body, username, avatar, embeds, attachments }) {
  return insertMessage(ctx, { body: normBody(body), embeds, attachments, webhookId: hook.id, authorName: clean(username, 80) || hook.name, authorAvatar: avatar || hook.avatar || null });
}

// ctx from C.findChannel. force skips the send/attach checks (interaction replies can post anywhere the bot is a member)
// alias (bots only): { name, avatar_url } shows another name and picture on this message (see cleanAlias)
async function postMessage(me, ctx, text, { replyTo, attachments, signature, scopes, embeds, origin, ua, app, components, interaction, force, alias, sticker, enc, unencrypted, ui, poll: rawPoll, captcha: rawCaptcha } = {}) {
  const { ch, c, snap } = ctx;
  if (c.kind === 'dm') {
    if (given(rawPoll) || given(ui) || given(rawCaptcha)) throw err('not_in_dms', 400);
    // text (and files) without an envelope: an unencrypted DM message, while the homeserver lets them in (plainDm)
    if ((enc === undefined || enc === null) && (given(text) || given(attachments)) && !given(embeds) && !given(components) && !given(sticker) && !given(alias) && !interaction) return postPlainDm(me, ctx, text, { replyTo, attachments, origin, ua, app, unencrypted });
    return postSealed(me, ctx, enc, { replyTo, origin, ua, app, plain: given(text) || given(attachments) || given(embeds) || given(components) || given(sticker) || given(signature) || given(alias) || !!interaction });
  }
  if (enc !== undefined && enc !== null) throw err('e2ee_not_here', 400);
  let stickerId = null;
  if (sticker != null && sticker !== '') {
    stickerId = String(sticker);
    if (!db.get('SELECT 1 FROM stickers WHERE tid = ? AND community_id = ?', stickerId, c.id)) throw err('unknown_sticker', 400);
  }
  const aliasRow = cleanAlias(me, alias);
  const body = normBody(text);
  const atts = cleanAttachments(attachments);
  const poll = POLLS().clean(rawPoll);
  if (poll && (!body.trim() || body.length > POLLS().MAX.question)) throw err('invalid_poll', 400, { message: `The message is the question: 1 to ${POLLS().MAX.question} characters` });
  if (given(rawCaptcha) && me.kind !== 'bot') throw err('captcha_bots_only', 403);
  const captcha = me.kind === 'bot' ? CAPTCHA().clean(rawCaptcha, snap) : null;
  if (!body.trim() && !atts.length && !embeds?.length && !components?.length && !stickerId && !ui?.length && !captcha) throw err('empty_message');
  if (!snap.isMember(me.id)) throw err('not_a_member', 403);
  if (!force && !snap.canPost(ch, me.id)) throw err(ch.locked && ch.type !== 'voice' ? 'channel_locked' : 'no_send_permission', 403);
  const here = snap.chPerms(ch, me.id); // (what this member may do in this channel: overwrites included)
  if (atts.length && !force && !(here & P.ATTACH)) throw err('no_attach_permission', 403);
  const said = POLLS().spoken(body, poll), foreign = force || (here & P.USE_EXTERNAL_EMOJIS) ? [] : externalEmojis(said, c);
  if (foreign.length) throw err('no_external_emojis', 403, { emojis: foreign });
  assertLength(c, text);
  mod().beforePost(ctx, me, said); // timeouts, AutoMod's blocked words and spam limits
  if (!sendLimit.hit(me.id)) throw err('rate_limited', 429);
  if (me.kind === 'remote') require('./federation/limits').hit(me.domain, 'messages'); // and per homeserver (PROTOCOL §4b)
  let reply = null;
  if (replyTo != null && /^\d{1,15}$/.test(String(replyTo))) reply = db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', Number(replyTo), ch.id)?.id ?? null;
  const sig = await checkSignature({ me, c, ch, signature, scopes, body, attachments: atts, replyTo: reply, editOf: null, sticker: stickerId });
  // checked last, with nothing awaited before the insert, so two sends at once can't both get through
  if (!force && !(here & (P.MANAGE_CHANNELS | P.MANAGE_MESSAGES))) slowmodeWait(ch, me);
  // @everyone / @here and role mentions only count when allowed (Mention everyone, or a mentionable role)
  const big = (here & P.MENTION_EVERYONE) !== 0;
  let everyone = 0;
  if (big && /(^|\s)@everyone\b/.test(body)) everyone = 1; else if (big && /(^|\s)@here\b/.test(body)) everyone = 2;
  const tokens = [...body.matchAll(/<@&(r[0-9a-f]{10})>/g)].map(m => m[1]);
  const roleIds = snap.roles.filter(r => tokens.includes(r.rid) && !r.is_default && (r.mentionable || big)).map(r => r.id).slice(0, 20);
  // no Embed links here: no embeds of its own, and clients show no link previews for it (suppress_embeds)
  const noEmbeds = !force && !(here & P.EMBED_LINKS);
  return insertMessage(ctx, { userId: me.id, body, replyTo: reply, attachments: atts, everyone, roleIds, sig, embeds: noEmbeds ? null : embeds, suppressEmbeds: noEmbeds, via: viaOf(origin, ua, app), components, interaction, alias: aliasRow || null, stickerId, poll, captcha, app: botUi(noEmbeds ? null : ui) });
}
// the parts a bot puts under its message (PROTOCOL §14.3), kept where a plugin's are
const botUi = ui => (ui?.length ? { bot: true, ui } : null);
// custom emojis of other servers in a message: <:name:eid> / <a:name:eid> whose eid is not this server's
function externalEmojis(body, c) {
  const ids = [...String(body || '').matchAll(/<a?:[\w~]{1,32}:([A-Za-z0-9_-]{1,40})>/g)].map(m => m[1]);
  if (!ids.length) return [];
  const own = new Set(db.all(`SELECT eid FROM emojis WHERE community_id = ? AND eid IN (${db.inList(ids)})`, c.id, ...ids).map(r => r.eid));
  return [...new Set(ids.filter(id => !own.has(id)))];
}
function systemMessage(ctx, body, extra = {}) { return insertMessage(ctx, { system: true, body, ...extra }); }

// ---------- DMs: end-to-end encrypted, always (PROTOCOL §4d) ----------
// A DM takes sealed messages and nothing else: the envelope is stored as it came and never read. No text, attachments
// (a file is sealed too, its link is inside the ciphertext), embeds, stickers or server-checked signature; no AutoMod,
// mentions or link previews, since there is nothing here to look at.
const given = v => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
const E2EE = () => require('./social/e2ee');
async function sealedIn(c, enc, plain) {
  if (plain || enc === undefined || enc === null) throw err('e2ee_required', 400);
  const members = db.all('SELECT u.* FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ?', c.id);
  const clean = E2EE().checkEnvelope(enc, members.length);
  const missing = await E2EE().uncovered(clean, members);
  if (missing.length) throw err('stale_keys', 409, { members: missing });
  return clean;
}
async function postSealed(me, ctx, enc, { replyTo, origin, ua, app, plain }) {
  const { ch, c, snap } = ctx;
  if (!snap.isMember(me.id)) throw err('not_a_member', 403);
  if (!snap.canPost(ch, me.id)) throw err('no_send_permission', 403);
  const clean = await sealedIn(c, enc, plain);
  if (!sendLimit.hit(me.id)) throw err('rate_limited', 429);
  if (me.kind === 'remote') require('./federation/limits').hit(me.domain, 'messages');
  let reply = null;
  if (replyTo != null && /^\d{1,15}$/.test(String(replyTo))) reply = db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', Number(replyTo), ch.id)?.id ?? null;
  return insertMessage(ctx, { userId: me.id, body: '', replyTo: reply, enc: clean, via: viaOf(origin, ua, app) });
}
// ---------- unencrypted DM messages ----------
// A homeserver lets them in unless config dms.require_encryption is on. While someone in the DM has no keys, any text goes;
// once everyone has set up it has to say `unencrypted: true`, the person's own choice (a client that only didn't know about
// the keys gets e2ee_required and seals it).
async function someoneWithoutKeys(c) {
  const keys = require('./social/keys');
  for (const u of db.all('SELECT u.* FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ?', c.id)) {
    if (!keys.accountKid(await keys.docFor(u).catch(() => null)) && !keys.accountKid(await keys.docFor(u, { fresh: true }).catch(() => null))) return true;
  }
  return false;
}
async function plainDmAllowed(c, chosen = false) {
  if (config.get().dms?.require_encryption) throw err('e2ee_required', 400, { forced: true });
  if (chosen !== true && !(await someoneWithoutKeys(c))) throw err('e2ee_required', 400);
}
async function postPlainDm(me, ctx, text, { replyTo, attachments, origin, ua, app, unencrypted }) {
  const { ch, c, snap } = ctx;
  if (!snap.isMember(me.id)) throw err('not_a_member', 403);
  if (!snap.canPost(ch, me.id)) throw err('no_send_permission', 403);
  await plainDmAllowed(c, unencrypted);
  const body = normBody(text), atts = cleanAttachments(attachments);
  if (!body.trim() && !atts.length) throw err('empty_message');
  assertLength(c, text);
  if (!sendLimit.hit(me.id)) throw err('rate_limited', 429);
  if (me.kind === 'remote') require('./federation/limits').hit(me.domain, 'messages');
  let reply = null;
  if (replyTo != null && /^\d{1,15}$/.test(String(replyTo))) reply = db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', Number(replyTo), ch.id)?.id ?? null;
  return insertMessage(ctx, { userId: me.id, body, replyTo: reply, attachments: atts, suppressEmbeds: true, via: viaOf(origin, ua, app) });
}
async function editSealed(r, me, ctx, enc, plain) {
  const { c, snap } = ctx;
  if (Number(r.user_id) !== Number(me.id) || r.system) throw err('not_allowed', 403);
  if (!r.enc) return editPlainDm(r, me, ctx, enc);
  const clean = await sealedIn(c, enc, plain);
  db.run('UPDATE messages SET enc = ?, edited_at = ? WHERE id = ?', JSON.stringify(clean), Date.now(), r.id);
  const msg = viewById(r.id, snap);
  gateway.emit(c.id, { type: 'chat_message_update', message: msg, __via: parseVia(r.via) });
  runHooks(editHooks, msg, ctx);
  return msg;
}

// an unencrypted DM message edited: as text again (allowed under the same rule as sending one)
async function editPlainDm(r, me, ctx, enc) {
  const { c, snap } = ctx;
  if (enc !== undefined && enc !== null) throw err('not_allowed', 403);
  if (typeof ctx.text !== 'string') throw err('invalid_edit', 400);
  await plainDmAllowed(c, ctx.unencrypted);
  assertLength(c, ctx.text);
  const body = normBody(ctx.text);
  if (!body.trim() && !r.attachments) throw err('empty_message');
  db.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', body, Date.now(), r.id);
  const msg = viewById(r.id, snap);
  gateway.emit(c.id, { type: 'chat_message_update', message: msg, __via: parseVia(r.via) });
  runHooks(editHooks, msg, ctx);
  return msg;
}
// undefined text/embeds/components/interaction/alias = keep them (alias: null clears it). silent skips the (edited) mark
async function editMessage(id, me, text, { signature, scopes, embeds, components, interaction, silent, attachments, alias, enc, unencrypted, ui } = {}) {
  const { r, ch, c, snap } = messageCtx(id, me);
  if (c.kind === 'dm') return editSealed(r, me, { ch, c, snap, text, unencrypted }, enc, given(text) || given(attachments) || given(embeds) || given(components) || given(signature) || given(alias));
  if (enc !== undefined && enc !== null) throw err('e2ee_not_here', 400);
  if (Number(r.user_id) !== Number(me.id)) throw err('not_allowed', 403);
  const aliasRow = cleanAlias(me, alias);
  const body = text === undefined ? r.body : normBody(text);
  const here = snap.chPerms(ch, me.id); // (the channel permissions of §6.5 hold for edits too)
  const noEmbeds = !(here & P.EMBED_LINKS);
  const nextEmbeds = noEmbeds ? [] : embeds === undefined ? json(r.embeds, []) : embeds, nextComps = components === undefined ? json(r.components, []) : components;
  if (text !== undefined && !(here & P.USE_EXTERNAL_EMOJIS) && externalEmojis(body, c).length) throw err('no_external_emojis', 403, { emojis: externalEmojis(body, c) });
  const nextApp = ui === undefined ? json(r.app, null) : botUi(noEmbeds ? null : ui);
  if (r.poll && body !== r.body) { // the question stays what people voted on
    if (POLLS().hasVotes(r.id)) throw err('poll_has_votes', 409);
    if (!body.trim() || body.length > POLLS().MAX.question) throw err('invalid_poll', 400, { message: `The message is the question: 1 to ${POLLS().MAX.question} characters` });
  }
  if (!body.trim() && !r.sticker_id && !r.attachments && !attachments?.length && !nextEmbeds?.length && !nextComps?.length && !nextApp?.ui?.length) throw err('empty_message');
  if (text !== undefined) assertLength(c, text);
  if (body !== r.body) mod().beforePost({ ch, c, snap }, me, body, { edit: true });
  const atts = attachments === undefined ? json(r.attachments, []) : cleanAttachments(attachments);
  const sig = await checkSignature({ me, c, ch, signature, scopes, body, attachments: atts, replyTo: r.reply_to, editOf: r.id, sticker: r.sticker_id });
  db.run('UPDATE messages SET sig_orig = NULL, body = ?, edited_at = ?, sig_kid = ?, sig_sig = ?, sig_ts = ?, sig_nonce = ?, verified = ?, embeds = ?, components = ?, interaction = ?, attachments = ?, app = ? WHERE id = ?',
    body, silent ? r.edited_at : Date.now(), sig?.sig_kid ?? null, sig?.sig_sig ?? null, sig?.sig_ts ?? null, sig?.sig_nonce ?? null, sig?.verified ?? null,
    nextEmbeds?.length ? JSON.stringify(nextEmbeds) : null, nextComps?.length ? JSON.stringify(nextComps) : null,
    interaction === undefined ? r.interaction : interaction ? JSON.stringify(interaction) : null, atts.length ? JSON.stringify(atts) : null, nextApp ? JSON.stringify(nextApp) : null, r.id);
  if (noEmbeds) db.run('UPDATE messages SET suppress_embeds = 1 WHERE id = ?', r.id);
  if (aliasRow !== undefined) db.run('UPDATE messages SET alias_name = ?, alias_avatar = ? WHERE id = ?', aliasRow?.name ?? null, aliasRow?.avatar ?? null, r.id);
  const msg = viewById(r.id, snap);
  emitByHistory(c, ch, snap, { type: 'chat_message_update', message: msg, __via: parseVia(r.via) });
  runHooks(editHooks, msg, { ch, c, snap });
  return msg;
}
// a message event for everyone who can see the channel, as each may see it (PROTOCOL §6.5). Without Read message history:
// a new message comes without the text of the earlier one it replies to (reply: { id, earlier: true }); an edit or a pin of a
// message is only chat_message_pinned { server, channel, id, pinned } for a pin, nothing for an edit
function emitByHistory(c, ch, snap, obj) {
  if (c.kind === 'dm') return gateway.emit(c.id, obj);
  const reads = uid => snap.chCan(ch, uid, P.READ_HISTORY);
  gateway.emit(c.id, obj, { filter: reads });
  const m = obj.message;
  if (obj.type === 'chat_message') gateway.emit(c.id, { ...obj, message: { ...m, reply: m.reply ? { id: m.reply.id, earlier: true } : null } }, { filter: uid => !reads(uid), quiet: true });
  else if (obj.pinned_change) gateway.emit(c.id, { type: 'chat_message_pinned', server: c.sid, channel: ch.cid, id: m.id, pinned: !!m.pinned }, { filter: uid => !reads(uid), quiet: true });
}
function deleteMessage(id, me) {
  const { r, ch, c, snap } = messageCtx(id, me);
  if (Number(r.user_id) !== Number(me.id) && !snap.chCan(ch, me.id, P.MANAGE_MESSAGES)) throw err('not_allowed', 403);
  db.run('DELETE FROM messages WHERE id = ?', r.id);
  gateway.emit(c.id, { type: 'chat_message_delete', channel: ch.cid, server: c.sid, id: String(r.id) });
  runHooks(deleteHooks, { id: String(r.id), ch, c });
  if (Number(r.user_id) !== Number(me.id)) {
    const author = r.user_id ? auth.userById(r.user_id) : null;
    audit().record(c, me, 'message_delete', { target: author ? { kind: 'user', id: author.principal, name: author.username } : { kind: 'message', id: r.id, name: r.author_name }, details: { channel: ch.name, body: String(r.body || '').slice(0, 300) } });
  }
}

// ---------- reactions ----------
const UNI_REACT = /^(\p{Regional_Indicator}{2}|[#*0-9]️?⃣|\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?)*)$/u;
// emoji = a standard emoji, or a custom one as <:name:eid> / eid / name:eid
// another server's emoji (or someone's personal emoji) as a reaction: needs Use external emojis in the channel, and the emoji's
// name + picture from the client ({ name, url, animated }), kept per server the first time it's used here
const EXT_NAME = /^[\w~]{1,32}$/;
function foreignUrl(u) {
  try { const x = new URL(String(u || '')); return x.protocol === 'https:' && !x.username && !x.password && !/^[\d.]+$|^\[/.test(x.hostname) && String(u).length <= 600 ? x.href : null; } catch { return null; }
}
function foreignReaction(c, ch, snap, me, eid, extra = {}) {
  if (!snap.chCan(ch, me.id, P.USE_EXTERNAL_EMOJIS)) throw err('no_external_emojis', 403, { emojis: [eid] });
  const kept = db.get('SELECT name, animated FROM reaction_emojis WHERE community_id = ? AND eid = ?', c.id, eid);
  if (kept) return kept;
  const name = String(extra?.name || '').replace(/^:|:$/g, ''), url = foreignUrl(extra?.url);
  if (!EXT_NAME.test(name) || !url) throw err('unknown_emoji');
  db.run('INSERT OR IGNORE INTO reaction_emojis (community_id, eid, name, url, animated, created_at) VALUES (?, ?, ?, ?, ?, ?)', c.id, eid, name, url, extra?.animated ? 1 : 0, Date.now());
  return { name, animated: extra?.animated ? 1 : 0 };
}
function react(id, me, emojiRaw, on, extra = {}) {
  const { r, ch, c, snap } = messageCtx(id, me);
  if (on) { const until = mod().timeoutUntil(c, me.id); if (until) throw err('timed_out', 403, { until }); } // (taking one off is fine)
  if (on && !snap.chCan(ch, me.id, P.ADD_REACTIONS)) throw err('no_reaction_permission', 403);
  let emoji = String(emojiRaw || '').trim();
  let eid = customReaction(emoji);
  // Also accept the composer's :name: spelling within this community.
  if (!eid && /^:[\w]{1,32}:$/.test(emoji)) eid = db.get('SELECT eid FROM emojis WHERE community_id = ? AND name = ? ORDER BY id LIMIT 1', c.id, emoji.slice(1, -1))?.eid;
  if (eid) {
    let e = db.get('SELECT * FROM emojis WHERE eid = ?', eid);
    if (on && (!e || e.community_id !== c.id)) e = foreignReaction(c, ch, snap, me, eid, extra); // (another server's emoji, or a personal one)
    const key = `c:${eid}`;
    const existing = db.all('SELECT emoji FROM reactions WHERE message_id = ? AND user_id = ?', r.id, me.id).filter(x => reactionKey(x.emoji) === key);
    if (on && existing.length) return;
    if (on) {
      if ((reactionsFor([r.id]).get(r.id) || []).filter(x => x.emoji !== key).length >= S().get(c).messages.max_reactions) throw err('too_many_reactions');
      db.run('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)', r.id, me.id, `<${e.animated ? 'a' : ''}:${e.name}:${eid}>`, Date.now());
    } else {
      if (!existing.length) return;
      db.tx(() => { for (const x of existing) db.run('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', r.id, me.id, x.emoji); });
    }
    emoji = key;
  } else {
    if (!UNI_REACT.test(emoji) || emoji.length > 32) throw err('unknown_emoji');
    if (emoji === '\u2b50\ufe0f') emoji = '\u2b50';
    if (on) {
      if ((reactionsFor([r.id]).get(r.id) || []).filter(x => x.emoji !== emoji).length >= S().get(c).messages.max_reactions) throw err('too_many_reactions');
      if (!db.run('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)', r.id, me.id, emoji, Date.now()).changes) return;
    } else if (!db.run('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', r.id, me.id, emoji).changes) return;
  }
  const list = reactionsFor([r.id]).get(r.id) || [];
  gateway.emit(c.id, { type: 'chat_reactions', server: c.sid, channel: ch.cid, id: String(r.id), reactions: list, emoji, username: me.username, user_id: me.principal, add: !!on });
}

// ---------- which client a message was sent from (everyone who can see the message) ----------
// Stored with the message as { url, kind? }: url = the Origin of the request (never an IP address), kind = 'desktop' /
// 'android' when the official Ember apps' User-Agent marker (EmberDesktop/, EmberAndroid/) says so. Ember turns it
// into a name with Nookara's official clients list (GET /api/clients/official, matched by url host + kind).
// Every member who gets the message gets it too (chat_message / chat_message_update, history, search, pins), as
// { url, kind?, app? } only: the token's name and icon stay in the database (clients name an app from Nookara's registry).
// messageView never carries it, so bots, bridges and exports see nothing.
const appKind = ua => (APP_UA.desktop.test(String(ua || '')) ? 'desktop' : APP_UA.android.test(String(ua || '')) ? 'android' : null);
// app: the registered Nookara app the session signed in through (auth.js appClaim): { app: id, token: name, icon }, the same
// fields Nookara's own messages carry for an app, so Ember names it the same way
const viaOf = (origin, ua, app = null) => {
  const url = origin ? normalizeOrigin(origin) : null;
  if (!url || /^https?:\/\/([\d.]+|\[.*\])(:|$)/.test(url)) return null;
  const kind = appKind(ua);
  const v = kind ? { url: url.slice(0, 120), kind } : { url: url.slice(0, 120) };
  if (app?.id) Object.assign(v, { app: app.id, ...(app.name ? { token: app.name } : {}), ...(app.icon ? { icon: app.icon } : {}) });
  return v;
};
function parseVia(v) { try { return publicVia(v ? JSON.parse(v) : null); } catch { return null; } }
// what members see: the address, the official apps' kind and the registered app's id (never the token's name or icon)
function publicVia(v) {
  if (!v || typeof v !== 'object' || !v.url) return null;
  return { url: v.url, ...(v.kind ? { kind: v.kind } : {}), ...(v.app ? { app: v.app } : {}) };
}
function attachVia(rows, snap, me, msgs) {
  msgs.forEach((m, i) => { const v = parseVia(rows[i]?.via); if (v) m.via = v; });
  return msgs;
}

// ---------- history / search / pins / read ----------
// without Read message history in a channel there is no history (live messages still come over the gateway)
const readsHistory = (snap, ch, uid) => snap.chCan(ch, uid, P.READ_HISTORY);
function history(cid, me, { before, after, limit, kids } = {}) {
  const ctx = C.findChannel(cid, me);
  if (!readsHistory(ctx.snap, ctx.ch, me.id)) return { channel: C.viewFor(ctx.snap, ctx.ch, me.id), messages: [], has_more: false, read_history: false };
  limit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  let where = 'm.channel_id = ?';
  const params = [ctx.ch.id];
  if (before && /^\d{1,15}$/.test(String(before))) { where += ' AND m.id < ?'; params.push(Number(before)); }
  if (after && /^\d{1,15}$/.test(String(after))) { where += ' AND m.id > ?'; params.push(Number(after)); }
  const rows = db.all(`${SELECT_MSG} WHERE ${where} ORDER BY m.id ${after ? 'ASC' : 'DESC'} LIMIT ?`, ...params, limit);
  if (!after) rows.reverse();
  return { channel: C.viewFor(ctx.snap, ctx.ch, me.id), messages: onlyWraps(attachVia(rows, ctx.snap, me, POLLS().forViewer(withReactions(rows.map(r => messageView(r, ctx.snap))), me)), kids), has_more: rows.length === limit };
}
const likeEsc = s => s.replace(/[\\%_]/g, x => '\\' + x);
function search(cid, me, q) {
  const { ch, c, snap } = C.findChannel(cid, me);
  q = String(q || '').trim().slice(0, 100);
  if (!q || c.kind === 'dm' || !readsHistory(snap, ch, me.id)) return { messages: [] }; // (a DM is sealed: there is nothing here to search)
  const rows = db.all(`${SELECT_MSG} WHERE m.channel_id = ? AND m.body LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT ?`, ch.id, `%${likeEsc(q)}%`, S().get(c).messages.search_results);
  return { messages: POLLS().forViewer(rows.map(r => messageView(r, snap)), me) };
}
// mentions:name (a member or a role, mentions:"two words" for a role with spaces, mentions:me for what pings you),
// before:/after:YYYY-MM-DD in the searcher's time zone (tz = their getTimezoneOffset), pinned:yes|no
function searchFilters(q, tz) {
  const out = { mentions: [], before: null, after: null, pinned: null };
  const off = Math.max(-840, Math.min(840, Number(tz) || 0)) * 60000;
  const day = s => { const t = Date.parse(s + 'T00:00:00Z'); return Number.isFinite(t) ? t + off : null; };
  q = q.replace(/(?:^|\s)mentions:(?:"([^"]{1,40})"|@?([^\s"]{1,40}))/gi, (a, quoted, bare) => { out.mentions.push((quoted || bare).toLowerCase()); return ' '; });
  q = q.replace(/(?:^|\s)(before|after):(\d{4}-\d{2}-\d{2})/gi, (a, k, v) => { const t = day(v); if (t != null) out[k.toLowerCase()] = k.toLowerCase() === 'after' ? t + 86400000 : t; return ' '; });
  q = q.replace(/(?:^|\s)pinned:(yes|no|true|false)/gi, (a, v) => { out.pinned = /^(yes|true)$/i.test(v); return ' '; });
  return { q, ...out };
}
// whole community: from:name in:channel has:image|video|file|link|embed|sound|audio, plus searchFilters
// extra: [{ sql, params }] more conditions (originchats/conn.js: what its app's search panel asks for), cid: one channel only
function searchServer(sid, me, raw, { offset, tz, extra = [], cid = null } = {}) {
  const { c, snap } = C.memberCommunity(sid, me);
  const per = S().get(c).messages.search_results;
  let q = String(raw || '').slice(0, 200);
  const take = re => { const out = []; q = q.replace(re, (all, v) => { out.push(v.toLowerCase()); return ' '; }); return out; };
  const from = take(/(?:^|\s)from:@?([\w.-]{2,32}(?:@[a-z0-9.-]{1,100})?)/gi);
  const inCh = take(/(?:^|\s)in:#?([a-z0-9_-]{1,40})/gi);
  const has = take(/(?:^|\s)has:(image|video|file|link|embed|sound|audio)/gi);
  const f = searchFilters(q, tz);
  q = f.q.trim();
  let list = snap.visible(me.id).filter(c => !['voice', 'link', 'roles'].includes(c.type) && !(c.type === 'dynamic' && C.cfgOf(c).mode !== 'chat') && readsHistory(snap, c, me.id));
  if (inCh.length) list = list.filter(c => inCh.includes(c.name.toLowerCase()));
  list = list.flatMap(c => (c.type === 'forum' ? db.all('SELECT id, cid, name FROM channels WHERE parent_id = ? ORDER BY last_message_id DESC LIMIT 5000', c.id) : [c])); // (a forum: what's in its posts)
  if (cid) list = list.filter(c => c.cid === cid);
  if (!list.length || (!q && !from.length && !has.length && !f.mentions.length && f.before == null && f.after == null && f.pinned == null && !extra.length)) return { messages: [], total: 0 };
  let where = `m.channel_id IN (${db.inList(list)}) AND m.system = 0`;
  const params = list.map(c => c.id);
  if (q) { where += " AND m.body LIKE ? ESCAPE '\\'"; params.push(`%${likeEsc(q)}%`); }
  if (from.length) { where += ` AND (LOWER(u.username) IN (${db.inList(from)}) OR LOWER(m.author_name) IN (${db.inList(from)}))`; params.push(...from, ...from); }
  for (const h of has) {
    if (h === 'image') where += ` AND (m.attachments LIKE '%"type":"image"%' OR m.attachments LIKE '%"type":"gif"%' OR m.body LIKE '%https://%.png%' OR m.body LIKE '%https://%.jpg%' OR m.body LIKE '%https://%.jpeg%' OR m.body LIKE '%https://%.gif%' OR m.body LIKE '%https://%.webp%')`;
    else if (h === 'video') where += ` AND m.attachments LIKE '%"type":"video"%'`;
    else if (h === 'sound' || h === 'audio') where += ` AND m.attachments LIKE '%"type":"audio"%'`;
    else if (h === 'file') where += ' AND m.attachments IS NOT NULL';
    else if (h === 'link') where += " AND m.body LIKE '%http%'";
    else if (h === 'embed') where += ' AND m.embeds IS NOT NULL';
  }
  for (const name of f.mentions) {
    const ors = [];
    if (name === 'me') {
      ors.push("m.body LIKE ? ESCAPE '\\'", "m.body LIKE ? ESCAPE '\\'", 'r.user_id = ?', 'm.mention_everyone > 0');
      params.push(`%<@${likeEsc(me.principal)}>%`, `%<@!${likeEsc(me.principal)}>%`, me.id);
      for (const id of snap.roleIds(me.id)) { ors.push("(',' || m.mention_roles || ',') LIKE ?"); params.push(`%,${id},%`); }
    } else {
      for (const u of db.all('SELECT principal FROM users WHERE LOWER(username) = ? LIMIT 5', name)) {
        ors.push("m.body LIKE ? ESCAPE '\\'", "m.body LIKE ? ESCAPE '\\'");
        params.push(`%<@${likeEsc(u.principal)}>%`, `%<@!${likeEsc(u.principal)}>%`);
      }
      for (const r of snap.roles.filter(r => !r.is_default && r.name.toLowerCase() === name)) { ors.push("(',' || m.mention_roles || ',') LIKE ?"); params.push(`%,${r.id},%`); }
      if (name === 'everyone' || name === 'here') ors.push(`m.mention_everyone = ${name === 'everyone' ? 1 : 2}`);
    }
    where += ors.length ? ` AND (${ors.join(' OR ')})` : ' AND 0';
  }
  if (f.before != null) { where += ' AND m.created_at < ?'; params.push(f.before); }
  if (f.after != null) { where += ' AND m.created_at >= ?'; params.push(f.after); }
  if (f.pinned != null) where += f.pinned ? ' AND m.pinned_at IS NOT NULL' : ' AND m.pinned_at IS NULL';
  for (const x of extra) { where += ` AND ${x.sql}`; params.push(...(x.params || [])); }
  const off = Math.max(0, Math.min(Number(offset) || 0, 500));
  const from_ = ' FROM messages m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN messages r ON r.id = m.reply_to';
  const rows = db.raw().prepare(`${SELECT_MSG} WHERE ${where} ORDER BY m.id DESC LIMIT ${per} OFFSET ${off}`).all(...params);
  const total = db.raw().prepare(`SELECT COUNT(*) AS n${from_} WHERE ${where}`).get(...params).n;
  return { messages: POLLS().forViewer(rows.map(r => ({ ...messageView(r, snap), channel_name: snap.channel(r.channel_id)?.name })), me), total };
}
function pinMessage(id, me, on) {
  const { r, ch, c, snap } = messageCtx(id, me);
  // in a DM (two people or a group) any member pins and unpins, as in Nookara's DMs; in a server it takes Manage messages
  if (c.kind === 'dm' ? !snap.isMember(me.id) : !(snap.chCan(ch, me.id, P.PIN_MESSAGES) || snap.chCan(ch, me.id, P.MANAGE_MESSAGES))) throw err('not_allowed', 403);
  if (r.system) throw err('not_allowed', 403);
  if (on && !r.pinned_at) {
    if (db.get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL', ch.id).n >= MAX_PINS) throw err('too_many_pins');
    db.run('UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ?', Date.now(), me.id, r.id);
  } else if (!on && r.pinned_at) db.run('UPDATE messages SET pinned_at = NULL, pinned_by = NULL WHERE id = ?', r.id);
  else return;
  const author = r.user_id ? auth.userById(r.user_id) : null;
  audit().record(c, me, on ? 'message_pin' : 'message_unpin', { target: { kind: 'message', id: r.id, name: author?.username || r.author_name || null }, details: { channel: ch.name } });
  { const ev = { type: 'chat_message_update', message: viewById(r.id, snap) }; Object.defineProperty(ev, 'pinned_change', { value: true }); emitByHistory(c, ch, snap, ev); }
  gateway.emit(c.id, { type: 'chat_pins_update', server: c.sid, channel: ch.cid });
  if (on) systemMessage({ ch, c, snap }, `@${me.username} pinned a message to this channel.`, { sysKind: 'pin', replyTo: r.id, subjectId: me.id, subjectParts: [null, ' pinned a message to this channel.'] });
}
function pins(cid, me) {
  const { ch, snap } = C.findChannel(cid, me);
  if (!readsHistory(snap, ch, me.id)) return { messages: [] };
  const rows = db.all(`${SELECT_MSG} WHERE m.channel_id = ? AND m.pinned_at IS NOT NULL ORDER BY m.pinned_at DESC LIMIT ${MAX_PINS}`, ch.id);
  return { messages: attachVia(rows, snap, me, POLLS().forViewer(withReactions(rows.map(r => messageView(r, snap))), me)) };
}
function markRead(cid, me, id) {
  const { c, ch } = C.findChannel(cid, me);
  const fresh = db.get('SELECT last_message_id FROM channels WHERE id = ?', ch.id).last_message_id;
  const upto = Math.min(Number(id) || Number(fresh), Number(fresh));
  const before = db.get('SELECT last_read_id FROM read_state WHERE user_id = ? AND channel_id = ?', me.id, ch.id)?.last_read_id ?? -1;
  db.run('INSERT INTO read_state (user_id, channel_id, last_read_id) VALUES (?, ?, ?) ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)', me.id, ch.id, upto);
  // their other clients (another device, another tab) mark it read too
  if (upto > Number(before)) {
    gateway.pushToUser(me.id, { type: 'chat_read_sync', sid: c.sid, server: c.sid, channel: ch.cid, cid: ch.cid, id: String(upto) });
    if (c.kind === 'dm') require('./social/dms').pushRead(c, me); // (the DM list's count)
    require('./wake').onRead(me); // (a client that's asleep hears it from Nookara)
  }
}

module.exports = {
  messageCtx, personView, viaOf, appKind, MSG_MAX, SELECT_MSG, cleanAlias, messageView, viewById, reactionsFor, withReactions, cleanAttachments, postMessage, plainDmAllowed, systemMessage, insertMessage, editMessage, deleteMessage,
  react, reactors, history, search, searchServer, pinMessage, pins, markRead, checkSignature,
  onPost, onEdit, onDelete, postBridged, editBridged, deleteBridged, postWebhook, ctxOf, _sendLimit: sendLimit,
};
