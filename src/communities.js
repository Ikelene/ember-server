'use strict';
// Communities: snapshot-based permission checks, views, servers, members, invites, join requests, channels, roles, emojis,
// per-user settings. Response shapes follow Nookara's chat.js (PROTOCOL §6).
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const perms = require('./perms');
const auth = require('./auth');
const managed = require('./managed');
const L = () => require('./limits');
const gateway = require('./gateway');
const { P, ALL_PERMS, CHANNEL_BITS, EVERYONE_DEFAULT } = perms;
const { err, clean, randId, now } = require('./util');

const LIMITS = { joined: 100, channels: 60, members: 5000, roles: 100, emojis: 100, stickers: 30 };
// `game` = an Ember Link (Minecraft) channel, src/game; a `logs` channel may also be a CloudLink bridge, src/bridge/cloudlink.js
const CHANNEL_TYPES = ['text', 'forum', 'roles', 'link', 'voice', 'dynamic'];
// types that are gone: 'logs' is a text channel only managers (and webhooks) post in, 'game' is a dynamic one, 'welcome' is a text
// channel with config.welcome on, 'starboard' a locked text channel (PROTOCOL §6.1). Older clients, bots and exports still say them.
// -> the body with the type of today, or the body as it was
function modernType(b) {
  if (b?.type === 'welcome') {
    const old = b.config && typeof b.config === 'object' ? b.config : {};
    const lines = l => (Array.isArray(l) ? l : []).map(x => String(x ?? '').trim()).filter(Boolean).join('\n');
    return { ...b, type: 'text', locked: !old.allow_chat, icon: b.icon === undefined ? 'door-open' : b.icon, config: { welcome: { enabled: true, join_message: lines(old.join), leave_message: lines(old.leave) } } };
  }
  if (b?.type === 'starboard') return { ...b, type: 'text', locked: true, icon: b.icon === undefined ? 'star' : b.icon, config: {} };
  if (b?.type === 'logs') return { ...b, type: 'text', locked: b.config?.mode === 'cloudlink' ? !!b.locked : true };
  if (b?.type === 'game') return { ...b, type: 'dynamic' };
  return b || {};
}
const SHOP_CATS = 10, SHOP_STYLES = ['cards', 'buttons']; // roles shop categories and how each one is drawn
const identity = require('./identity');
const CHANNEL_ICONS = ['hash', 'megaphone', 'lock', 'message-circle', 'gamepad-2', 'music', 'image', 'code', 'bug', 'lightbulb', 'help-circle', 'star', 'door-open', 'heart', 'book-open', 'coffee', 'sparkles', 'trophy', 'video', 'palette', 'terminal', 'globe', 'bell', 'shield', 'rocket', 'scroll-text', 'smile', 'flame', 'zap', 'gift', 'pin'];
// no look-alikes (0/O/o, 1/I/l): codes get read out and typed. Older codes keep working.
const INVITE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
const inviteCode = () => Array.from({ length: 8 }, () => INVITE_CHARS[crypto.randomInt(INVITE_CHARS.length)]).join('');
const instanceOrigin = () => config.publicUrl();
const userView = auth.userView;
const lc = s => String(s).replace(/[\\%_]/g, x => '\\' + x);
const S = () => require('./settings');
const FED = () => require('./federation/servers');
const audit = (...a) => require('./audit').record(...a);
const who = u => (u ? { kind: 'user', id: u.principal, name: u.username } : null);

// ---------- snapshot: everything permission checks need for one community ----------
class Snap {
  constructor(c) {
    this.c = c;
    this.roles = db.all('SELECT * FROM roles WHERE community_id = ? ORDER BY is_default DESC, position, id', c.id);
    this.everyone = this.roles.find(r => r.is_default) || null;
    this.channels = db.all('SELECT * FROM channels WHERE community_id = ? AND parent_id IS NULL ORDER BY position, id', c.id); // (a forum's posts are not in here: forums.js)
    this._posts = new Map();
    // overwrites (PROTOCOL §6.5): per channel and per category, each { roles: Map(roleId -> ow), members: Map(userId -> ow) }
    this.cow = new Map(); this.kow = new Map();
    for (const o of db.all('SELECT * FROM perm_overwrites WHERE community_id = ?', c.id)) {
      const map = o.channel_id != null ? this.cow : this.kow, key = o.channel_id != null ? o.channel_id : o.category;
      if (!map.has(key)) map.set(key, { roles: new Map(), members: new Map() });
      map.get(key)[o.target_type === 'member' ? 'members' : 'roles'].set(Number(o.target_id), { allow: Number(o.allow), deny: Number(o.deny) });
    }
    // what applies to a channel: its own overwrites, or its category's while it follows them (perms_synced)
    this.ow = { get: id => { const ch = this.channel(id); return ch ? this.owFor(ch)?.roles : undefined; } }; // (role overwrites by channel id, as before)
    this._mr = new Map(); this._mem = new Map(); this._sys = undefined; this._nicks = null; this._profiles = null;
  }
  // a member's profile on this server (server-profile.js), null = they use their global one. Cached like nicknames
  profile(uid) {
    if (!this._profiles) this._profiles = new Map(db.all('SELECT user_id, profile FROM members WHERE community_id = ? AND profile IS NOT NULL', this.c.id).map(r => [Number(r.user_id), require('./server-profile').parse(r.profile)]));
    return this._profiles.get(Number(uid)) || null;
  }
  // a member's nickname on this server (null = none). One query for the whole server, then cached for this snapshot
  nick(uid) {
    if (!this._nicks) this._nicks = new Map(db.all('SELECT user_id, nick FROM members WHERE community_id = ? AND nick IS NOT NULL', this.c.id).map(r => [Number(r.user_id), r.nick]));
    return this._nicks.get(Number(uid)) || null;
  }
  // this community's system bot (PROTOCOL §14.4): not in members, but every check here treats it as one holding exactly its own permission bits
  sysBot() { if (this._sys === undefined) this._sys = this.c.kind === 'server' ? db.get('SELECT user_id, system_perms FROM bots WHERE system_sid = ?', this.c.id) || null : null; return this._sys; }
  isSystemBot(uid) { const s = this.sysBot(); return !!s && s.user_id === Number(uid); }
  isMember(uid) {
    uid = Number(uid);
    if (this.isSystemBot(uid)) return true;
    if (!this._mem.has(uid)) {
      const r = db.get('SELECT u.kind, u.domain FROM members m JOIN users u ON u.id = m.user_id WHERE m.community_id = ? AND m.user_id = ?', this.c.id, uid);
      // an account of another homeserver counts as a member only while this server lets its homeserver in (PROTOCOL §4b):
      // every permission check starts here, so a server that stops accepting a homeserver shuts its accounts out at once
      // (a DM has no such rule: whoever is in it is in it, PROTOCOL §4c)
      this._mem.set(uid, !!r && (r.kind !== 'remote' || this.c.kind === 'dm' || this.isOwner(uid) || FED().serverAllows(this.c, r.domain)));
    }
    return this._mem.get(uid);
  }
  roleIds(uid) {
    uid = Number(uid);
    if (!this._mr.has(uid)) this._mr.set(uid, new Set(db.all('SELECT role_id FROM member_roles WHERE community_id = ? AND user_id = ?', this.c.id, uid).map(r => r.role_id)));
    return this._mr.get(uid);
  }
  // nobody owns a DM the way a server is owned: its members only have what its @everyone role gives (social/dms.js decides the rest)
  isOwner(uid) { return this.c.kind !== 'dm' && Number(this.c.owner_id) === Number(uid); }
  perms(uid) { if (this.isSystemBot(uid)) return Number(this.sysBot().system_perms) & ~P.ADMIN; return perms.basePerms({ isMember: this.isMember(uid), isOwner: this.isOwner(uid), roles: this.roles, roleIds: this.roleIds(uid) }); }
  owFor(ch) {
    const up = this.forumOf(ch); // a forum post has no overwrites of its own: it goes by its forum's
    if (up) return this.owFor(up);
    return this.ownOw(ch);
  }
  ownOw(ch) { return ch.perms_synced && ch.category ? this.kow.get(ch.category) : this.cow.get(ch.id); }
  chPerms(ch, uid) { const o = this.owFor(ch); return perms.channelPerms(this.perms(uid), { overwrites: o?.roles, everyoneId: this.everyone?.id, roleIds: this.roleIds(uid), member: o?.members.get(Number(uid)) || null }); }
  // may this member do `bit` in this channel? (seeing it first; the owner and Administrator always may)
  chCan(ch, uid, bit) { return this.canView(ch, uid) && (this.chPerms(ch, uid) & bit) === bit; }
  canView(ch, uid) {
    if (!ch || !this.isMember(uid)) return false;
    if (ch.parent_id != null) return this.canView(this.forumOf(ch), uid);
    const g = perms.gameView(ch, this.perms(uid)); // Ember Link console / not-set-up channels
    return g !== null ? g : perms.canView(this.perms(uid), this.chPerms(ch, uid), true);
  }
  canPost(ch, uid) { return (ch.parent_id == null || this.canView(ch, uid)) && perms.canPost(ch, this.perms(uid), this.chPerms(ch, uid), this.isMember(uid), ch.type === 'dynamic' && cfgOf(ch).bot === uid); }
  top(uid) { return perms.topPosition(this.roles, this.roleIds(uid), this.isOwner(uid)); }
  can(uid, bit) { return (this.perms(uid) & bit) === bit; }
  visible(uid) { return this.channels.filter(ch => this.canView(ch, uid)); }
  // any channel of this server, forum posts too (those are looked up one by one)
  channel(id) { return this.channels.find(ch => ch.id === id) || this._post('id', id); }
  byCid(cid) { return this.channels.find(ch => ch.cid === cid) || this._post('cid', cid); }
  _post(k, v) {
    if (v == null) return undefined;
    const key = `${k}:${v}`;
    if (!this._posts.has(key)) this._posts.set(key, db.get(`SELECT * FROM channels WHERE ${k} = ? AND community_id = ? AND parent_id IS NOT NULL`, v, this.c.id));
    return this._posts.get(key);
  }
  forumOf(ch) { return ch?.parent_id != null ? this.channels.find(x => x.id === ch.parent_id) : undefined; }
}
const snapOf = c => new Snap(c);
const snapById = id => { const c = db.get('SELECT * FROM communities WHERE id = ?', id); return c ? new Snap(c) : null; };

// ---------- lookups that throw API errors ----------
function findCommunity(sid, { dm = false } = {}) {
  const c = db.get('SELECT * FROM communities WHERE sid = ?', String(sid || '').trim());
  // a DM is a community of kind 'dm' (PROTOCOL §4c) and not a server: every route that names a server by its sid ends here,
  // so none of them (settings, roles, channels, invites, bots, bridges, backups, exports, joining, moderation) reaches one
  // (dm: true is for the few things a DM shares with a server: uploads)
  if (!c || (c.kind === 'dm' && !dm)) throw err('server_not_found', 404);
  return c;
}
function memberCommunity(sid, me, opts) {
  const c = findCommunity(sid, opts);
  const snap = snapOf(c);
  if (!snap.isMember(me.id)) throw notMember(c, me);
  return { c, snap };
}
// 403 not_a_member, or remote_not_allowed for a member whose homeserver this server no longer lets in
const notMember = (c, me) => err(me.kind === 'remote' && db.get('SELECT 1 FROM members WHERE community_id = ? AND user_id = ?', c.id, me.id) ? 'remote_not_allowed' : 'not_a_member', 403);
function findChannel(cid, me) {
  const ch = db.get('SELECT * FROM channels WHERE cid = ?', String(cid || '').trim().replace(/^#/, ''));
  if (!ch) throw err('channel_not_found', 404);
  const c = db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  const snap = snapOf(c);
  if (!snap.isMember(me.id)) throw notMember(c, me);
  if (!snap.canView(ch, me.id)) throw err('channel_not_found', 404);
  return { ch, c, snap };
}
// (a server's system bot is not a person: nobody can look it up, ping it, kick it or give it roles - PROTOCOL §14.4)
const userByPrincipalOrThrow = p => { const u = auth.userByPrincipal(decodeURIComponent(String(p || ''))); if (!u || (u.kind === 'bot' && auth.systemOf(u.principal))) throw err('user_not_found', 404); return u; };
const memberCount = id => db.get('SELECT COUNT(*) AS n FROM members WHERE community_id = ?', id).n;
// the plan's member cap (managed instances, PROTOCOL §19) counts people, not bots; the owner and instance admins can always join
const humanCount = id => db.get("SELECT COUNT(*) AS n FROM members m JOIN users u ON u.id = m.user_id WHERE m.community_id = ? AND u.kind <> 'bot'", id).n;
// Server settings > Joining > Member limit (people, not bots); on a Nookara-hosted server the plan's cap is the most it can be
const memberLimit = c => S().get(c).join.max_members;
const assertRoomToJoin = (c, user) => {
  const free = user.kind === 'bot' || auth.isAdmin(user) || Number(c.owner_id) === Number(user.id);
  L().assertCanJoin(c.id, humanCount(c.id), free);
  const cap = memberLimit(c);
  if (cap !== null && !free && humanCount(c.id) >= cap) throw err('server_full', 403, { cap });
};
const categoriesOf = c => { try { const v = JSON.parse(c.categories || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const cfgOf = ch => { try { return JSON.parse(ch.config || '{}') || {}; } catch { return {}; } };
const setCategories = (c, cats) => { c.categories = JSON.stringify(cats); db.run('UPDATE communities SET categories = ? WHERE id = ?', c.categories, c.id); };

// ---------- views ----------
const clonelock = () => require('./clonelock');
// a server's owner or someone with Administrator there: may copy its emojis + stickers even with cloning off
const canManageClones = (c, uid) => { const s = snapOf(c); return s.isMember(uid) && s.perms(uid) === perms.ALL_PERMS; };
const roleView = r => ({
  rid: r.rid, name: r.name, color: r.color || null, icon: r.icon_url || null, position: r.position,
  upload_max_mb: r.upload_max_mb ?? null, permissions: Number(r.permissions), hoist: !!r.hoist, mentionable: !!r.mentionable, is_default: !!r.is_default,
  permission_names: perms.namesOf(Number(r.permissions), perms.ROLE_NAMES),
});
const validUploadMax = v => Number.isInteger(v) && v > 0 ? v : null;
// the most one file may be on this server: its limit (PROTOCOL §19; the homeserver's max_upload_mb unless a tier or an override says otherwise), 500 MB when unlimited
const uploadCeiling = c => L().limit('max_upload_mb', c.id) ?? 500;
function effectiveUploadMax(c, snap, me) {
  const ceiling = uploadCeiling(c);
  if (me && snap.isOwner(me.id)) return ceiling;
  const ids = me && snap.isMember(me.id) ? snap.roleIds(me.id) : new Set();
  return Math.min(ceiling, Math.max(validUploadMax(c.upload_max_mb) ?? ceiling, ...snap.roles.filter(r => me && snap.isMember(me.id) && (r.is_default || ids.has(r.id))).map(r => r.upload_max_mb || 0)));
}
// per-file byte cap for bot / webhook / interaction uploads: the same Server settings > Uploads limit people get.
// `me` is the bot (its roles count); webhooks have no member, so they get the server's own limit.
const botUploadBytes = (c, me = null) => effectiveUploadMax(c, snapOf(c), me) * 1024 * 1024;
function serverView(c, snap, me) {
  const isMember = !!(me && snap.isMember(me.id));
  const base = me ? snap.perms(me.id) : 0;
  const role = isMember ? perms.roleLabel(snap.isOwner(me.id), base) : null;
  return {
    sid: c.sid, slug: c.slug, address: addressOf(c), name: c.name, description: c.description, icon: c.icon_url || null, banner: c.banner_url || null,
    is_default: false, discoverable: !!c.listed, member_count: memberCount(c.id), member_cap: memberLimit(c), read_only: managed.readOnly(),
    max_message_length: S().get(c).messages.max_length, link_previews: S().get(c).messages.link_previews,
    allow_cloning: clonelock().allowsCloning(c), // Settings > Emojis: other servers / personal emojis may copy this server's emojis + stickers (clonelock.js)
    // unmarked_aliases: the Danger zone switch, so role editors only offer "Use unmarked aliases" while it can do something
    ...(isMember ? { timeout_until: require('./moderation').timeoutUntil(c, me.id), unmarked_aliases: !!S().get(c).advanced?.unmarked_aliases } : {}),
    role, perms: me ? base : undefined, allow_accent: c.allow_accent !== 0,
    invite: role ? c.invite_code : undefined, invite_url: role ? require('./invite-page').codeUrl(c.invite_code) : undefined, // every member can invite people
    join_policy: c.join_policy, captcha_join: !!S().get(c).join.captcha, allow_signing: (config.mode() === 'nookara' || config.nookaraIdentity()), // signing: always allowed in nookara mode, never required
    upload_ceiling_mb: uploadCeiling(c), ...(me ? { my_upload_max_mb: effectiveUploadMax(c, snap, me) } : {}),
    ...require('./server-tags').viewOf(c), // tag, tag_active (+ tag_revoked / tag_inactive): server-tags.js
    ...(isMember ? require('./originchats').viewOf(c) : {}), // originchats: { address } while originChats' people may come in (§21)
    allow_uploads: !!c.allow_uploads, upload_max_mb: Math.min(validUploadMax(c.upload_max_mb) ?? uploadCeiling(c), uploadCeiling(c)), listed: !!c.listed, instance: instanceOrigin(),
  };
}
const FORUMS = () => require('./forums');
function publicConfig(ch, snap) {
  const cfg = cfgOf(ch);
  if (ch.type === 'voice') return { allow_call_in: !!cfg.allow_call_in, user_limit: Number(cfg.user_limit) || 0, ...(cfg.stage ? { stage: true, stage_music: require('./stage').musicUrl(cfg) } : {}) };
  if (ch.type === 'link') return { url: cfg.url || '' };
  if (ch.type === 'roles') return { items: (cfg.items || []).filter(i => snap.roles.some(r => r.rid === i.rid)), categories: cfg.categories || [] };
  if (ch.type === 'forum') return { tags: FORUMS().tagsOf(ch) };
  if (ch.type === 'dynamic') return require('./plugins/plugins').publicChannelConfig(ch); // a plugin draws it (PROTOCOL §18)
  const w = welcomeOf(cfg); // text: the welcome setting (left out while it is off and empty), + the CloudLink bridge settings
  return { ...require('./bridge/cloudlink').publicChannelConfig(ch), ...(w.enabled || w.join_message || w.leave_message ? { welcome: w } : {}) };
}
// the role overwrites that apply (older clients read these), and all of them in the full shape (PROTOCOL §6.5)
function overwritesOf(snap, ch) {
  return [...(snap.ow.get(ch.id) || new Map())].map(([roleId, o]) => ({ rid: snap.roles.find(r => r.id === roleId)?.rid, allow: o.allow, deny: o.deny })).filter(x => x.rid);
}
const isPrivate = (snap, ch) => !!(snap.everyone && snap.ow.get(ch.id)?.get(snap.everyone.id)?.deny & P.VIEW);
const SLOWMODE_MAX = 6 * 3600;
const cleanSlowmode = v => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > SLOWMODE_MAX) throw err('invalid_slowmode', 400, { max: SLOWMODE_MAX }); return n; };
// a forum's posts follow the forum's setting
const slowmodeOf = ch => (ch.parent_id == null ? ch.slowmode : db.get('SELECT slowmode FROM channels WHERE id = ?', ch.parent_id)?.slowmode) || 0;
// people who may manage the channel or its messages are not slowed down
const slowmodeExempt = (snap, ch, uid) => !!(snap.chPerms(ch, uid) & (P.MANAGE_CHANNELS | P.MANAGE_MESSAGES));
function channelView(snap, ch) {
  const bridges = require('./bridge').channelTag(ch.id); // linked Discord / Fluxer channels
  return {
    cid: ch.cid, server: snap.c.sid, name: ch.name, topic: ch.topic, category: ch.category, slowmode: slowmodeOf(ch),
    position: ch.position, locked: !!ch.locked, icon: ch.icon || null, last_message_id: String(ch.last_message_id || 0),
    type: ch.type || 'text', config: publicConfig(ch, snap), bridged: bridges[0], bridges,
    private: isPrivate(snap, ch) || undefined, overwrites: overwritesOf(snap, ch),
    permission_overwrites: require('./overwrites').listOf(snap, snap.owFor(ch)), perms_synced: !!ch.perms_synced,
    ...(ch.type === 'forum' ? { tags: FORUMS().tagsOf(ch) } : {}), ...(ch.parent_id != null ? FORUMS().postFields(snap, ch) : {}),
  };
}
// a channel as one member sees it: the member overwrites (whose principals they name) only for people who may edit the channel's
// permissions; role and @everyone ones for everyone who can see it (PROTOCOL §6.5)
const managesPerms = (snap, ch, uid) => snap.isOwner(uid) || snap.perms(uid) === ALL_PERMS || (snap.canView(ch, uid) && !!(snap.chPerms(ch, uid) & (P.MANAGE_ROLES | P.MANAGE_CHANNELS)));
const forViewer = (v, snap, ch, uid) => (managesPerms(snap, ch, uid) ? v : { ...v, permission_overwrites: (v.permission_overwrites || []).filter(o => o.type !== 'member') });
const viewFor = (snap, ch, uid) => ({ ...forViewer(channelView(snap, ch), snap, ch, uid), slowmode_exempt: slowmodeExempt(snap, ch, uid) });
const viewForWire = (v, snap, uid) => { const ch = snap.byCid(v.cid); return ch ? { ...forViewer(v, snap, ch, uid), slowmode_exempt: slowmodeExempt(snap, ch, uid), can_post: snap.canPost(ch, uid), ...(ch.type === 'forum' ? { can_create: FORUMS().canCreate(snap, ch, uid) } : {}) } : v; }; // (a channel view already made, e.g. in chat_channels_update)
function memberView(snap, u) {
  const isOwner = snap.isOwner(u.id);
  const ids = snap.roleIds(u.id);
  const nick = snap.nick(u.id);
  // their look here: this server's own account profile (local accounts, §4.1), with what they set on this server only on top (§6.7)
  const ap = require('./account-profile').look(u), sp = u.kind !== 'bot' ? snap.profile(u.id) : null;
  return {
    ...userView(u), ...(nick ? { display_name: nick, global_display_name: u.display_name } : {}), nick,
    color: null, role: perms.roleLabel(isOwner, snap.perms(u.id)),
    roles: snap.roles.filter(r => ids.has(r.id)).map(r => r.rid), presence: u.kind === 'bot' ? require('./bot-presence').presence.status(u.id) : require('./gateway').present(u.id) ? 'online' : 'offline',
    ...(u.kind === 'bot' && require('./bot-presence').presence.customStatus(u.id) ? { custom_status: require('./bot-presence').presence.customStatus(u.id) } : {}), joined_at: u.joined_at ?? undefined,
    timeout_until: require('./moderation').timeoutUntil(snap.c, u.id) || undefined,
    ...(ap || sp ? { profile: { ...ap, ...sp } } : {}),
  };
}

function readState(userId, channelIds) {
  const out = new Map();
  if (!channelIds.length) return out;
  for (const r of db.raw().prepare(`SELECT channel_id, last_read_id FROM read_state WHERE user_id = ? AND channel_id IN (${db.inList(channelIds)})`).all(userId, ...channelIds)) out.set(r.channel_id, Number(r.last_read_id));
  return out;
}
// mentions of you (<@your principal>, a reply to you, @everyone/@here, your roles) waiting in each channel since you last read it.
// Only a token pings (Discord's format): a plain "@name" in the text is just text.
function mentionCounts(me, channelIds) {
  if (!channelIds.length) return new Map();
  const roleIds = db.all('SELECT role_id FROM member_roles WHERE user_id = ?', me.id).map(r => r.role_id);
  const roleSql = roleIds.map(() => ' OR instr(m.mention_roles, ?) > 0').join('');
  const rows = db.raw().prepare(
    `SELECT m.channel_id, COUNT(*) AS n FROM messages m
     LEFT JOIN messages r ON r.id = m.reply_to
     LEFT JOIN read_state rs ON rs.channel_id = m.channel_id AND rs.user_id = ?
     WHERE m.channel_id IN (${db.inList(channelIds)}) AND m.id > COALESCE(rs.last_read_id, 0) AND (m.user_id IS NULL OR m.user_id <> ?)
       AND (m.body LIKE ? ESCAPE '\\' OR r.user_id = ? OR m.mention_everyone > 0${roleSql}) GROUP BY m.channel_id`)
    .all(me.id, ...channelIds, me.id, `%<@${String(me.principal).replace(/[\\%_]/g, x => `\\${x}`)}>%`, me.id, ...roleIds.map(id => `,${id},`));
  return new Map(rows.map(r => [r.channel_id, Number(r.n)]));
}
// how many messages from other people are waiting in each channel since you last read it (no read state = all read)
function unreadCounts(me, channelIds) {
  if (!channelIds.length) return new Map();
  const rows = db.raw().prepare(
    `SELECT m.channel_id, COUNT(*) AS n FROM messages m
     JOIN read_state rs ON rs.channel_id = m.channel_id AND rs.user_id = ?
     WHERE m.channel_id IN (${db.inList(channelIds)}) AND m.id > rs.last_read_id AND (m.user_id IS NULL OR m.user_id <> ?) GROUP BY m.channel_id`)
    .all(me.id, ...channelIds, me.id);
  return new Map(rows.map(r => [r.channel_id, Number(r.n)]));
}

// ---------- servers ----------
const joinedCount = uid => db.get('SELECT COUNT(*) AS n FROM members WHERE user_id = ?', uid).n;
function myServers(me) {
  const mine = db.all("SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE c.kind = 'server' AND m.user_id = ? ORDER BY c.id", me.id);
  const snaps = mine.map(snapOf).filter(s => s.isMember(me.id)); // (not the servers that stopped letting a remote account's homeserver in)
  const vis = new Map(snaps.map(s => [s.c.id, [...s.visible(me.id), ...FORUMS().listed(s, me)]]));
  const ids = [...vis.values()].flat().map(ch => ch.id);
  const read = readState(me.id, ids);
  const pings = mentionCounts(me, ids);
  const counts = unreadCounts(me, ids);
  const order = getSettings(me).server_order || [];
  const pos = s => { const i = order.indexOf(s.sid); return i < 0 ? 1e6 + s.id : i; };
  // muted channels / servers don't make a server "unread" (the client checks the same, live)
  const notes = notifyList(me), t = now();
  const muted = target => (notes[target]?.muted_until || 0) > t;
  return snaps.sort((a, b) => pos(a.c) - pos(b.c)).map(snap => {
    const list = vis.get(snap.c.id);
    const isUnread = ch => Number(ch.last_message_id) > (read.get(ch.id) ?? Number(ch.last_message_id));
    const unreadChannels = muted(snap.c.sid) ? [] : list.filter(ch => isUnread(ch) && !muted(ch.cid)).map(ch => ch.cid);
    return {
      ...serverView(snap.c, snap, me),
      voice: require('./voice').stateOf(list), // (who is in voice, so the server list can show it before the server is opened)
      mentions: list.reduce((n, ch) => n + (pings.get(ch.id) || 0), 0),
      online: 0, // instances don't relay presence
      unread: unreadChannels.length > 0,
      unread_channels: unreadChannels,
      // only the unmuted unread channels count (it counted muted ones too, so Ember showed their messages as unread)
      unread_count: list.reduce((n, ch) => n + (unreadChannels.includes(ch.cid) ? counts.get(ch.id) || 0 : 0), 0),
    };
  });
}
function serverDetail(sid, me) {
  const { c, snap } = memberCommunity(sid, me);
  const top = snap.visible(me.id), posts = FORUMS().listed(snap, me), list = [...top, ...posts];
  const read = readState(me.id, list.map(ch => ch.id));
  const pings = mentionCounts(me, list.map(ch => ch.id));
  const counts = unreadCounts(me, list.map(ch => ch.id));
  return {
    server: serverView(c, snap, me),
    categories: categoriesOf(c),
    roles: snap.roles.map(roleView),
    voice: require('./voice').stateOf(list), // (who is in the voice channels you can see, never the hidden ones)
    stages: Object.fromEntries(list.filter(ch => ch.type === 'voice' && cfgOf(ch).stage).map(ch => [ch.cid, require('./voice').stageView(`bf_${ch.cid}`)])), // (topic + when it started, PROTOCOL §6.12)
    channels: list.map(ch => ({
      ...viewFor(snap, ch, me.id), ...FORUMS().mine(snap, ch, me, posts), unread: Number(ch.last_message_id) > (read.get(ch.id) ?? Number(ch.last_message_id)),
      last_read_id: String(read.get(ch.id) ?? ch.last_message_id ?? 0), mentions: pings.get(ch.id) || 0, unread_count: counts.get(ch.id) || 0, can_post: snap.canPost(ch, me.id),
    })),
  };
}
// open: anyone joins; request: they ask and a moderator lets them in; password: they type the server's password;
// allowlist: only the people on the server's list; invite: only with an invite link. An invite link always lets someone in.
const JOIN_POLICIES = ['open', 'request', 'password', 'allowlist', 'invite'];

// ---------- many servers per homeserver (PROTOCOL §5a) ----------
const SLUG = require('./slug');
const communityCount = () => db.get("SELECT COUNT(*) AS n FROM communities WHERE kind = 'server'").n;
const addressOf = c => `${c.slug}@${config.domain()}`;
const slugTaken = (s, exceptId = 0) => !!db.get('SELECT 1 FROM communities WHERE slug = ? AND id <> ?', s, exceptId);
// a slug someone typed: 400 invalid_slug / 409 slug_taken
function checkSlug(raw, exceptId = 0) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!SLUG.valid(s)) throw err('invalid_slug');
  if (slugTaken(s, exceptId)) throw err('slug_taken', 409);
  return s;
}
// Who may create a server: instance admins always; everyone else by the `creation` setting (mode, allowlist, per_account).
function assertMayCreate(me) {
  if (!me || me.kind === 'bot') throw err('forbidden', 403);
  if (auth.isAdmin(me)) return;
  const rule = config.get().creation;
  if (rule.mode === 'request') throw err('creation_requires_approval', 403, { request_url: require('./server-requests').requestUrl() }); // ask instead (server-requests.js)
  const listed = rule.mode === 'allowlist' && (rule.allowlist.includes(String(me.principal).toLowerCase()) || rule.allowlist.includes(String(me.username).toLowerCase()));
  if (rule.mode !== 'anyone' && !listed) throw err('forbidden', 403);
  if (!auth.claimed()) throw err('instance_not_claimed', 409);
  if (rule.per_account !== null) {
    const used = db.get("SELECT COUNT(*) AS n FROM communities WHERE kind = 'server' AND owner_id = ?", me.id).n;
    if (used >= rule.per_account) throw err('creation_limit', 403, { limit: rule.per_account, used });
  }
}
// Routes that never had a sid (v1, one community per instance): the given sid, else the only community there is.
// No community at all: null. Several and no sid: 400 sid_required.
function pickCommunity(sid) {
  if (sid !== undefined && sid !== null && String(sid).trim() !== '') return findCommunity(sid);
  const two = db.all("SELECT * FROM communities WHERE kind = 'server' ORDER BY id LIMIT 2");
  if (two.length > 1) throw err('sid_required');
  return two[0] || null;
}
// "slug@domain" or just "slug" -> the server here
function resolveAddress(address) {
  const m = /^([^@\s]+)(?:@([^@\s]+))?$/.exec(String(address || '').trim().toLowerCase());
  if (!m) throw err('server_not_found', 404);
  if (m[2] && m[2] !== config.domain()) throw err('wrong_homeserver', 404);
  const c = db.get("SELECT * FROM communities WHERE slug = ? AND kind = 'server'", m[1]);
  // servers are found by address only when listed (or the homeserver's only one); any other is joined with an invite link
  if (!c || (!c.listed && communityCount() !== 1)) throw err('server_not_found', 404);
  return { sid: c.sid, slug: c.slug, address: addressOf(c) };
}
// the discovery document's view of a server
const discoveryView = c => ({ sid: c.sid, slug: c.slug, address: addressOf(c), name: c.name, icon_url: c.icon_url || null, description: c.description, member_count: memberCount(c.id), join_policy: c.join_policy });
const listedCommunities = () => db.all("SELECT * FROM communities WHERE listed = 1 AND kind = 'server' ORDER BY id");
// discovery `community` (protocol 1 clients know one per instance): the only one, else the oldest listed one.
// With several and none listed there is none: an unlisted server's name is not for everyone
function discoveryCommunity() {
  const c = communityCount() === 1 ? db.get("SELECT * FROM communities WHERE kind = 'server'") : listedCommunities()[0];
  return c ? discoveryView(c) : null;
}
const directoryPoke = () => { try { require('./relay/directory').poke(); } catch { /* relays off */ } };
const tagsPoke = () => { try { require('./relay/servertags').poke(); } catch { /* relays off */ } }; // (server tags on Nookara)

// opts.empty: caller builds channels/roles itself (import). opts.trusted: the caller already decided (restoring a backup).
// The server belongs to whoever creates it.
function createCommunity(me, body = {}, opts = {}) {
  if (!opts.trusted) assertMayCreate(me);
  if (!auth.claimed()) throw err('instance_not_claimed', 409);
  const name = clean(body.name, 60);
  if (!name) throw err('name_required');
  const policy = body.join_policy === undefined ? 'request' : body.join_policy;
  if (!JOIN_POLICIES.includes(policy)) throw err('invalid_join_policy');
  const sid = randId('s');
  const t = now();
  const c = db.tx(() => {
    const slug = body.slug !== undefined && body.slug !== null && body.slug !== '' ? checkSlug(body.slug) : SLUG.derive(name, slugTaken);
    const r = db.run(
      'INSERT INTO communities (sid, slug, name, description, owner_id, invite_code, join_policy, listed, created_at, categories) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      sid, slug, name, clean(body.description, 300), me.id, inviteCode(), policy, (body.listed ?? body.discoverable) ? 1 : 0, t, '[]');
    const id = r.lastInsertRowid;
    insertRole(id, { name: '@everyone', permissions: EVERYONE_DEFAULT, is_default: 1, position: 0 });
    db.run('INSERT INTO members (community_id, user_id, joined_at) VALUES (?, ?, ?)', id, me.id, t); memberEvent(id, me.id, 'join', null, t);
    if (!opts.empty) {
      insertChannel(id, { name: 'general', category: 'Text channels', type: 'text' }, 0);
      insertChannel(id, { name: 'General', category: 'Voice channels', type: 'voice' }, 1);
      db.run('UPDATE communities SET categories = ? WHERE id = ?', JSON.stringify(['Text channels', 'Voice channels']), id);
    }
    return db.get('SELECT * FROM communities WHERE id = ?', id);
  });
  gateway.subscribe(me.id, c.id);
  if (c.listed) directoryPoke();
  return c;
}
function insertRole(communityId, r) {
  const res = db.run('INSERT INTO roles (rid, community_id, name, color, icon_url, position, permissions, hoist, mentionable, is_default, upload_max_mb) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    randId('r'), communityId, r.name, r.color || null, r.icon_url || null, r.position || 0, r.permissions || 0, r.hoist ? 1 : 0, r.mentionable ? 1 : 0, r.is_default ? 1 : 0, roleUploadMax(r.upload_max_mb));
  return db.get('SELECT * FROM roles WHERE id = ?', res.lastInsertRowid);
}
function insertChannel(communityId, b, position) {
  b = modernType(b);
  const type = CHANNEL_TYPES.includes(b.type) ? b.type : 'text';
  const res = db.run('INSERT INTO channels (cid, community_id, name, topic, category, position, locked, icon, type, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    randId('c'), communityId, b.name, clean(b.topic, 300), b.category || '', position, type === 'voice' ? 0 : (b.locked ? 1 : 0), b.icon || null, type, JSON.stringify(b.config || {}), now());
  return db.get('SELECT * FROM channels WHERE id = ?', res.lastInsertRowid);
}

function updateServer(sid, me, body) {
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  const set = {};
  if (body.allow_accent !== undefined) set.allow_accent = body.allow_accent ? 1 : 0;
  if (body.name !== undefined) { set.name = clean(body.name, 60); if (!set.name) throw err('name_required'); }
  if (body.description !== undefined) set.description = clean(body.description, 300);
  const listed = body.listed ?? body.discoverable;
  if (listed !== undefined) set.listed = listed ? 1 : 0;
  if (body.slug !== undefined) { // the address changes with it: the owner's call alone
    if (!snap.isOwner(me.id)) throw err('owner_only', 403);
    const slug = checkSlug(body.slug, c.id);
    if (slug !== c.slug) set.slug = slug;
  }
  if (body.icon_url !== undefined) {
    if (body.icon_url !== null && (typeof body.icon_url !== 'string' || body.icon_url.length >= 512)) throw err('invalid_icon_url');
    set.icon_url = body.icon_url || null;
  }
  if (body.banner_url !== undefined) set.banner_url = body.banner_url || null;
  if (body.new_invite) set.invite_code = inviteCode();
  if (body.join_policy !== undefined) {
    if (!JOIN_POLICIES.includes(body.join_policy)) throw err('invalid_join_policy');
    if (body.join_policy === 'password' && !S().raw(c).join.password_hash) throw err('join_password_required');
    set.join_policy = body.join_policy;
  }
  if (body.allow_uploads !== undefined) set.allow_uploads = body.allow_uploads ? 1 : 0;
  if (body.tag !== undefined) { // the server tag (server-tags.js): needs an icon, not for a server Nookara took tags away from
    const tag = require('./server-tags').checkSet(c, body.tag, { iconAfter: 'icon_url' in set ? set.icon_url : undefined });
    if (tag !== (c.tag || null)) set.tag = tag;
  }
  if (body.upload_max_mb !== undefined) { const n = Number(body.upload_max_mb); if (!Number.isInteger(n) || n < 1 || n > 500) throw err('invalid_upload_max_mb'); set.upload_max_mb = Math.min(n, L().limit('max_upload_mb', c.id) ?? n); }
  if (Object.keys(set).length) {
    db.run(`UPDATE communities SET ${Object.keys(set).map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...Object.values(set), c.id);
    Object.assign(c, set);
    gateway.emit(c.id, { type: 'chat_server_update', server: serverView(c, snap, null) });
    if (['name', 'description', 'icon_url', 'banner_url', 'listed', 'invite_code'].some(k => k in set)) directoryPoke();
    if (['tag', 'name', 'description', 'icon_url', 'banner_url', 'listed', 'invite_code', 'join_policy'].some(k => k in set)) tagsPoke();
    if ('name' in set || 'icon_url' in set) require('./system-bots').identityChanged(c); // (its messages carry the server's name and icon)
    const changed = Object.keys(set).filter(k => k !== 'invite_code');
    if (changed.length) audit(c, me, 'server_update', { details: { changed } });
    if (set.invite_code) audit(c, me, 'invite_create', { details: { main_code: true } });
  }
  return serverView(c, snap, me);
}
function deleteCommunity(sid, me, { afterCommit } = {}) {
  const c = findCommunity(sid);
  const snap = snapOf(c);
  if (!snap.isOwner(me.id) && !auth.isAdmin(me)) throw err(snap.isMember(me.id) ? 'owner_only' : 'not_a_member', 403);
  const files = [...db.all('SELECT file FROM emojis WHERE community_id = ?', c.id), ...db.all('SELECT file FROM stickers WHERE community_id = ?', c.id), ...db.all('SELECT file FROM sounds WHERE community_id = ?', c.id)];
  require('./system-bots').purge(c);
  db.run('DELETE FROM communities WHERE id = ?', c.id);
  const finish = () => {
    gateway.emit(c.id, { type: 'chat_server_removed', server: c.sid, reason: 'deleted' });
    gateway.dropCommunity(c.id);
    require('./uploads').removeFiles(files.map(f => f.file));
    if (c.tag) tagsPoke(); // (its tag goes from Nookara with the next push)
  };
  if (afterCommit) afterCommit.push(finish); else finish();
  return c;
}

// ---------- members ----------
// join / leave history for Server settings > Insights (why: 'left' / 'kicked' / 'banned' / ...)
const memberEvent = (communityId, userId, kind, why = null, at = now()) => db.run('INSERT INTO member_events (community_id, user_id, kind, reason, at) VALUES (?, ?, ?, ?, ?)', communityId, userId, kind, why, at);
function addMember(c, userId, { quiet = false, announce = true } = {}) {
  userId = Number(userId);
  if (db.get('SELECT 1 FROM members WHERE community_id = ? AND user_id = ?', c.id, userId)) return false;
  if (auth.userById(userId)?.kind === 'bot') L().assertRoom('bots', managed.botCount(c.id), c.id);
  db.tx(() => {
    db.run('INSERT OR IGNORE INTO members (community_id, user_id, joined_at) VALUES (?, ?, ?)', c.id, userId, now());
    memberEvent(c.id, userId, 'join');
    db.run('DELETE FROM join_requests WHERE community_id = ? AND user_id = ?', c.id, userId);
    // start with everything read (a new member doesn't get years of "unread")
    for (const ch of db.all('SELECT id, last_message_id FROM channels WHERE community_id = ?', c.id)) db.run('INSERT OR REPLACE INTO read_state (user_id, channel_id, last_read_id) VALUES (?, ?, ?)', userId, ch.id, ch.last_message_id || 0);
    // Server settings > Joining > Roles new members get (people only: bots get their own roles)
    const give = auth.userById(userId)?.kind === 'bot' ? [] : S().get(c).join.default_roles;
    if (give.length) for (const r of db.all(`SELECT id FROM roles WHERE community_id = ? AND is_default = 0 AND rid IN (${db.inList(give)})`, c.id, ...give)) db.run('INSERT OR IGNORE INTO member_roles (community_id, user_id, role_id) VALUES (?, ?, ?)', c.id, userId, r.id);
  });
  gateway.subscribe(userId, c.id);
  const u = auth.userById(userId);
  if (announce && u) { const snap = snapOf(c); gateway.pushToUser(userId, { type: 'chat_server_added', server: serverView(c, snap, u) }); }
  if (!quiet) memberChanged(c, userId, 'joined');
  return true;
}
function memberChanged(c, userId, what) {
  const u = auth.userById(userId);
  const snap = snapOf(c);
  gateway.emit(c.id, { type: 'chat_member_update', server: c.sid, user_id: u?.principal || String(userId), username: u?.username, member: u ? memberView(snap, u) : null, change: what, member_count: memberCount(c.id) });
  // (removed by a moderator - kicked / banned, bots too - gets the same leave notice as leaving)
  if (['joined', 'left', 'kicked', 'banned'].includes(what)) { try { welcomeMessage(c, userId, what === 'joined' ? 'joined' : 'left'); } catch (e) { console.error('[communities] welcome', e.message); } }
}
// join / leave notices in every text channel with config.welcome.enabled (PROTOCOL §6.1)
function welcomeMessage(c, userId, what) {
  const snap = snapOf(c), list = snap.channels.filter(ch => (ch.type || 'text') === 'text' && welcomeOf(cfgOf(ch)).enabled);
  const u = list.length && auth.userById(userId);
  if (!u) return;
  for (const ch of list) {
    const w = welcomeOf(cfgOf(ch)), own = linesOf(what === 'joined' ? w.join_message : w.leave_message);
    const pool = own.length ? own : what === 'joined' ? identity.DEFAULT_JOIN : identity.DEFAULT_LEAVE;
    const parts = identity.partsFor(pool[Math.floor(Math.random() * pool.length)], { server: c.name, count: memberCount(c.id) });
    require('./messages').systemMessage({ ch, c, snap }, identity.renderParts(parts, u.username), { sysKind: what === 'joined' ? 'join' : 'leave', subjectId: u.id, subjectParts: parts });
  }
}
function removeMember(c, userId, why) {
  userId = Number(userId);
  const bot = db.get('SELECT gallery_id FROM bots WHERE user_id = ?', userId);
  const u = auth.userById(userId);
  // Publish while still a member; the normal debounced presence emitter looks up current memberships.
  if (bot) gateway.emit(c.id, { type: 'chat_presence', server: c.sid, user_id: u.principal, username: u.username, presence: 'offline' });
  db.tx(() => {
    if (db.run('DELETE FROM members WHERE community_id = ? AND user_id = ?', c.id, userId).changes) memberEvent(c.id, userId, 'leave', why || null);
    db.run('DELETE FROM member_roles WHERE community_id = ? AND user_id = ?', c.id, userId);
  });
  gateway.pushToUser(userId, { type: 'chat_server_removed', server: c.sid, reason: why });
  gateway.unsubscribe(userId, c.id);
  require('./voice').removeMember(userId, c.id);
  for (const ch of db.all('SELECT cid FROM channels WHERE community_id = ?', c.id)) gateway.emit(c.id, { type: 'chat_typing', server: c.sid, channel: ch.cid, user_id: u?.principal || String(userId), username: u?.username, typing: false });
  if (bot) {
    if (bot.gallery_id) {
      db.run('UPDATE bots SET gallery_active = 0 WHERE user_id = ?', userId);
      require('./relay/gallery').membershipRemoved();
    }
    require('./bots').memberRemoved(userId, c.id, why);
  }
  memberChanged(c, userId, why);
  if (u?.nookara_id && c.tag) { try { require('./relay/servertags').left(c, u); } catch { /* relays off */ } } // (their server tag comes off: server-tags.js)
}
// Server nickname: shown on this server instead of the person's display name. Your own needs Change nickname (or Manage
// nicknames); someone else's needs Manage nicknames and to sit above them (bots too). nick '' / null clears it.
const NICK_MAX = 32;
function setNick(sid, me, targetPrincipal, raw, { asProfile = false } = {}) {
  const { c, snap } = memberCommunity(sid, me);
  const t = targetPrincipal === '@me' ? me : userByPrincipalOrThrow(targetPrincipal);
  if (!snap.isMember(t.id)) throw err('not_a_member', 404);
  const self = Number(t.id) === Number(me.id);
  if (self ? !(snap.can(me.id, P.CHANGE_NICKNAME) || snap.can(me.id, P.MANAGE_NICKNAMES) || (asProfile && snap.can(me.id, P.CUSTOMIZE_PROFILE)))
    : (!snap.can(me.id, P.MANAGE_NICKNAMES) || snap.top(t.id) >= snap.top(me.id))) throw err('not_allowed', 403);
  if (raw != null && typeof raw !== 'string') throw err('invalid_nick', 400, { message: 'nick must be a string or null' });
  const nick = clean(String(raw || '').replace(/[\r\n\u2028\u2029]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ''), NICK_MAX + 1) || null;
  if (nick && nick.length > NICK_MAX) throw err('invalid_nick', 400, { message: `nick must be at most ${NICK_MAX} characters` });
  const before = snap.nick(t.id);
  if (before === nick) return { nick };
  db.run('UPDATE members SET nick = ? WHERE community_id = ? AND user_id = ?', nick, c.id, t.id);
  memberChanged(c, t.id, 'role'); // ('role' = "this member changed": every client updates the member in place)
  audit(c, me, 'member_nick', { target: who(t), details: { name: nick || '(removed)' } });
  return { nick };
}
function leaveServer(sid, me) {
  const { c, snap } = memberCommunity(sid, me);
  if (snap.isOwner(me.id)) throw err('owner_cannot_leave', 400); // delete it instead
  removeMember(c, me.id, 'left');
}
// Ember's member list shows only the people who can see the channel you're in: { all: true } when nothing limits it,
// otherwise the principals of the members who can (the same canView as everywhere else)
function channelViewers(cid, me) {
  const { ch, c, snap } = findChannel(cid, me);
  const o = snap.owFor(ch);
  if (!o?.roles.size && !o?.members.size && perms.gameView(ch, 0) === null) return { all: true };
  const users = db.all('SELECT u.id, u.principal FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ?', c.id);
  return { all: false, ids: users.filter(u => snap.canView(ch, u.id)).map(u => u.principal) };
}
function memberList(sid, me) {
  const { c, snap } = memberCommunity(sid, me);
  const users = db.all('SELECT u.*, m.joined_at FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ? ORDER BY u.id', c.id);
  const mgr = snap.can(me.id, P.MANAGE_USERS); // Manage users: when each person last connected (null = never / unknown)
  const F = require('./account-flags'), P2 = require('./social/people'); // (each member with the warning flag the asker sees, §4c.8)
  return { server: c.sid, members: users.map(u => { const v = mgr ? { ...memberView(snap, u), last_login: u.last_connect || null, last_online: u.last_online || null, online: require('./gateway').isOnline(u.id) } : memberView(snap, u); const f = F.flagFor(P2.fullId(u), me); return f ? { ...v, flag: f } : v; }) };
}
function moderateMember(sid, me, targetPrincipal, action) {
  const { c, snap } = memberCommunity(sid, me);
  const t = userByPrincipalOrThrow(targetPrincipal);
  const need = action === 'kick' ? P.KICK : P.BAN;
  if (!snap.can(me.id, need) || Number(t.id) === Number(me.id)) throw err('not_allowed', 403);
  const theirs = snap.isMember(t.id);
  if (theirs && snap.top(t.id) >= snap.top(me.id)) throw err('not_allowed', 403);
  if (action === 'unban') { if (db.run('DELETE FROM bans WHERE community_id = ? AND user_id = ?', c.id, t.id).changes) audit(c, me, 'member_unban', { target: who(t) }); return; }
  if (action === 'ban') {
    db.run('INSERT OR IGNORE INTO bans (community_id, user_id, banned_by, created_at) VALUES (?, ?, ?, ?)', c.id, t.id, me.id, now());
    db.run('DELETE FROM join_requests WHERE community_id = ? AND user_id = ?', c.id, t.id);
  }
  if (theirs) removeMember(c, t.id, action === 'ban' ? 'banned' : 'kicked');
  if (action === 'ban' || theirs) audit(c, me, action === 'ban' ? 'member_ban' : 'member_kick', { target: who(t) });
}
function banList(sid, me) {
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.BAN)) throw err('not_allowed', 403);
  return { bans: db.all('SELECT * FROM bans WHERE community_id = ? ORDER BY created_at DESC', c.id).map(b => ({ user: userView(auth.userById(b.user_id)), banned_by: userView(auth.userById(b.banned_by)), created_at: b.created_at })) };
}
// every listed server here, plus the ones you are in. A homeserver with a single server shows it whether listed or not,
// as protocol 1 did (the discovery document names it anyway).
function discover(me) {
  const rows = communityCount() === 1 ? db.all("SELECT * FROM communities WHERE kind = 'server'")
    : db.all("SELECT c.* FROM communities c WHERE c.kind = 'server' AND (c.listed = 1 OR EXISTS (SELECT 1 FROM members m WHERE m.community_id = c.id AND m.user_id = ?)) ORDER BY c.id", me.id);
  return rows
    .map(c => { const snap = snapOf(c); return { ...serverView(c, snap, null), joined: snap.isMember(me.id) }; });
}

// ---------- invites + joining ----------
function findInvite(code) {
  code = String(code || '').trim();
  const inv = db.get('SELECT * FROM invites WHERE code = ?', code);
  if (inv) {
    const c = db.get('SELECT * FROM communities WHERE id = ?', inv.community_id);
    if ((inv.expires_at && inv.expires_at <= now()) || (inv.max_uses && inv.uses >= inv.max_uses)) throw err('invalid_invite', 404);
    return { c, inv };
  }
  const c = db.get("SELECT * FROM communities WHERE invite_code = ? AND kind = 'server'", code); // legacy permanent code
  if (!c || !code) throw err('invalid_invite', 404);
  return { c, inv: null };
}
function inviteInfo(code) {
  const { c } = findInvite(code);
  return serverView(c, snapOf(c), null);
}
const inviteView = i => ({ code: i.code, url: require('./invite-page').codeUrl(i.code), created_by: userView(auth.userById(i.created_by))?.id || null, created_at: i.created_at, expires_at: i.expires_at ?? null, max_uses: i.max_uses ?? null, uses: i.uses });
function listInvites(sid, me) {
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  return { invites: db.all('SELECT * FROM invites WHERE community_id = ? ORDER BY created_at DESC', c.id).map(inviteView) };
}
function createInvite(sid, me, body = {}) {
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  let expires = null, max = null;
  if (body.expires_in !== undefined && body.expires_in !== null) { const s = Number(body.expires_in); if (!Number.isFinite(s) || s < 1 || s > 365 * 86400) throw err('invalid_expires_in'); expires = now() + Math.floor(s * 1000); }
  if (body.max_uses !== undefined && body.max_uses !== null) { const n = Number(body.max_uses); if (!Number.isInteger(n) || n < 1 || n > 100000) throw err('invalid_max_uses'); max = n; }
  if (db.get('SELECT COUNT(*) AS n FROM invites WHERE community_id = ?', c.id).n >= 200) throw err('too_many_invites');
  const code = inviteCode();
  db.run('INSERT INTO invites (code, community_id, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?)', code, c.id, me.id, now(), expires, max);
  audit(c, me, 'invite_create', { target: { kind: 'invite', id: code, name: code }, details: { expires_at: expires, max_uses: max } });
  return inviteView(db.get('SELECT * FROM invites WHERE code = ?', code));
}
function deleteInvite(code, me) {
  const inv = db.get('SELECT * FROM invites WHERE code = ?', String(code));
  if (!inv) throw err('invalid_invite', 404);
  const c = db.get('SELECT * FROM communities WHERE id = ?', inv.community_id);
  if (!snapOf(c).can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  db.run('DELETE FROM invites WHERE code = ?', inv.code);
  audit(c, me, 'invite_delete', { target: { kind: 'invite', id: inv.code, name: inv.code }, details: { uses: inv.uses } });
}
function admit(c, me, inv) {
  if (memberCount(c.id) >= LIMITS.members) throw err('server_full');
  assertRoomToJoin(c, me);
  if (joinedCount(me.id) >= LIMITS.joined) throw err('too_many_joined');
  if (addMember(c, me.id) && inv) db.run('UPDATE invites SET uses = uses + 1 WHERE code = ?', inv.code);
}
// join by sid (follows join_policy) or by invite code (always admits)
const passwordLimit = require('./util').limiter(10, 10 * 60 * 1000);
const onAllowlist = (c, u) => { const list = S().get(c).join.allowlist; return list.includes(String(u.username).toLowerCase()) || list.includes(String(u.principal).toLowerCase()); };
async function joinServer(sid, me, code, body = {}) {
  let c, inv = null;
  if (code) ({ c, inv } = findInvite(code)); else c = findCommunity(sid);
  const snap = snapOf(c);
  if (db.get('SELECT 1 FROM bans WHERE community_id = ? AND user_id = ?', c.id, me.id)) throw err('banned_from_server', 403);
  if (snap.isMember(me.id)) return { server: serverView(c, snap, me) };
  FED().assertMayJoin(c, snap, me, inv); // accounts of other homeservers: this server's rule, the new-homeserver cooldown, the homeserver's join limit
  const policy = !code && !auth.isAdmin(me) ? c.join_policy : 'open'; // an invite (and an instance admin) always gets in
  if (policy === 'invite') throw err('invite_only', 403);
  if (policy === 'allowlist' && !onAllowlist(c, me)) throw err('not_on_allowlist', 403);
  if (policy === 'password') {
    const hash = S().raw(c).join.password_hash;
    if (typeof body?.password !== 'string' || !body.password) throw err('password_required', 403);
    if (!passwordLimit.hit(me.id)) throw err('rate_limited', 429);
    if (!hash || !(await auth.checkPassword(body.password.slice(0, 200), hash))) throw err('wrong_password', 403);
  }
  // Server settings > Joining > Captcha: people prove they are human first (the owner, instance admins and bots never do)
  if (S().get(c).join.captcha && me.kind !== 'bot' && !auth.isAdmin(me) && Number(c.owner_id) !== Number(me.id)) await require('./captcha').check(body?.captcha_token);
  if (policy === 'request') {
    assertRoomToJoin(c, me);
    if (!db.get('SELECT 1 FROM join_requests WHERE community_id = ? AND user_id = ?', c.id, me.id)) {
      const t = now(), message = clean(body?.message, 300);
      db.run('INSERT INTO join_requests (community_id, user_id, message, created_at) VALUES (?, ?, ?, ?)', c.id, me.id, message, t);
      gateway.emitWhere(c.id, { type: 'chat_join_request', sid: c.sid, request: { user: userView(me), message, created_at: t } }, uid => (snap.perms(uid) & (P.KICK | P.MANAGE_SERVER)) !== 0);
    }
    return { pending: true };
  }
  admit(c, me, inv);
  return { server: serverView(c, snapOf(c), me) };
}
function requestAccess(sid, me) {
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.KICK) && !snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  return { c, snap };
}
function listRequests(sid, me) {
  const { c } = requestAccess(sid, me);
  const rows = db.all('SELECT * FROM join_requests WHERE community_id = ? ORDER BY created_at', c.id);
  return { requests: rows.map(r => ({ user: userView(auth.userById(r.user_id)), message: r.message, created_at: r.created_at })) };
}
function resolveRequest(sid, me, targetPrincipal, accept) {
  const { c } = requestAccess(sid, me);
  const t = userByPrincipalOrThrow(targetPrincipal);
  if (!db.get('SELECT 1 FROM join_requests WHERE community_id = ? AND user_id = ?', c.id, t.id)) throw err('request_not_found', 404);
  if (accept) assertRoomToJoin(c, t);
  db.run('DELETE FROM join_requests WHERE community_id = ? AND user_id = ?', c.id, t.id);
  audit(c, me, accept ? 'join_accept' : 'join_deny', { target: who(t) });
  if (accept && !db.get('SELECT 1 FROM bans WHERE community_id = ? AND user_id = ?', c.id, t.id)) {
    if (memberCount(c.id) >= LIMITS.members) throw err('server_full');
    gateway.pushToUser(t.id, { type: 'chat_join_result', sid: c.sid, accepted: true });
    addMember(c, t.id);
  } else gateway.pushToUser(t.id, { type: 'chat_join_result', sid: c.sid, accepted: false });
}

// ---------- channels ----------
const channelName = n => String(n || '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').replace(/-+/g, '-').slice(0, 40);
function channelIcon(v) {
  v = String(v || '').trim();
  if (!v) return null;
  if (CHANNEL_ICONS.includes(v)) return v;
  return v.startsWith(instanceOrigin() + '/uploads/') ? v.slice(0, 512) : null;
}
// a text channel's welcome setting: { enabled, join_message, leave_message } - one template per line, a random line is posted;
// placeholders {user} (mention), {server}, {count}; empty = the default texts. Stored in config.welcome
const WELCOME_MAX = 500;
const linesOf = s => String(s || '').split('\n').map(x => x.trim()).filter(Boolean);
const welcomeOf = cfg => ({ enabled: !!cfg?.welcome?.enabled, join_message: String(cfg?.welcome?.join_message || ''), leave_message: String(cfg?.welcome?.leave_message || '') });
// at boot: channels of the types that are gone become what replaced them (safe to run again; PROTOCOL §6.1)
//  welcome   -> text, welcome on with its join / leave templates (one per line), keeps its icon (door-open when it had none),
//               locked unless it let everyone chat
//  starboard -> a plain locked text channel (its messages stay; a bot draws the starboard now, PROTOCOL §18.13)
function convertLegacyTypes() {
  let welcome = 0, starboard = 0;
  db.tx(() => {
    for (const ch of db.all("SELECT * FROM channels WHERE type = 'welcome'")) {
      const old = cfgOf(ch), lines = l => (Array.isArray(l) ? l : []).map(x => String(x ?? '').trim()).filter(Boolean).join('\n');
      const cfg = { welcome: { enabled: true, join_message: lines(old.join), leave_message: lines(old.leave) } };
      db.run("UPDATE channels SET type = 'text', locked = ?, icon = COALESCE(icon, 'door-open'), config = ? WHERE id = ?", old.allow_chat ? ch.locked : 1, JSON.stringify(cfg), ch.id);
      welcome++;
    }
    starboard = db.run("UPDATE channels SET type = 'text', locked = 1, icon = COALESCE(icon, 'star'), config = '{}' WHERE type = 'starboard'").changes;
  });
  if (welcome || starboard) console.log(`[communities] converted ${welcome} welcome and ${starboard} starboard channel(s) to text channels`);
  return { welcome, starboard };
}
function cleanWelcome(raw, prev) {
  if (raw === undefined) return prev; // (not sent: it stays as it is)
  if (!raw || typeof raw !== 'object') return { enabled: false, join_message: prev.join_message, leave_message: prev.leave_message };
  const msg = (v, old) => {
    if (v === undefined || v === null) return old;
    const t = String(v).replace(/\r\n?/g, '\n').trim();
    if (t.length > Math.max(WELCOME_MAX, old.length)) throw err('welcome_message_too_long'); // (what is stored already always stays editable)
    return t;
  };
  return { enabled: !!raw.enabled, join_message: msg(raw.join_message, prev.join_message), leave_message: msg(raw.leave_message, prev.leave_message) };
}
// what someone with Manage channels sent -> what gets stored (shop roles need Manage roles + to sit below you)
// current = the channel row being edited (null when creating)
function cleanConfig(type, raw, snap, me, current = null) {
  raw = raw && typeof raw === 'object' ? raw : {};
  if (type === 'text') { // the welcome setting, + a CloudLink bridge
    const welcome = cleanWelcome(raw.welcome, welcomeOf(current && current.type === 'text' ? cfgOf(current) : {}));
    return { ...require('./bridge/cloudlink').cleanChannelConfig(raw, snap, me, current), ...(welcome.enabled || welcome.join_message || welcome.leave_message ? { welcome } : {}) };
  }
  if (type === 'forum') return { tags: FORUMS().cleanTags(raw.tags) };
  if (type === 'dynamic') return require('./plugins/plugins').cleanChannelConfig(raw, snap, me, current); // which plugin draws it
  if (type === 'voice') { // + stage: a stage channel (PROTOCOL §6.12); its wait music is uploaded on its own route and kept here
    const old = current && current.type === 'voice' ? cfgOf(current) : {};
    return { allow_call_in: !!raw.allow_call_in, user_limit: Math.min(Math.max(Math.trunc(Number(raw.user_limit) || 0), 0), 99), ...(raw.stage ? { stage: true, ...(old.stage_music ? { stage_music: old.stage_music } : {}) } : {}) };
  }
  if (type === 'link') {
    const url = String(raw.url || '').trim().slice(0, 500);
    if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) throw err('bad_link');
    return { url };
  }
  if (type === 'roles') {
    const mine = snap.top(me.id), items = [];
    // categories: headings in the shop, in this order, each drawn as big cards or as small toggle buttons
    const categories = [];
    for (const k of (Array.isArray(raw.categories) ? raw.categories : []).slice(0, SHOP_CATS)) {
      const id = String(k?.id || ''), name = clean(k?.name, 40);
      if (!/^[a-z0-9]{1,12}$/i.test(id) || !name || categories.some(x => x.id === id)) continue;
      categories.push({ id, name, style: SHOP_STYLES.includes(k.style) ? k.style : 'cards' });
    }
    for (const it of (Array.isArray(raw.items) ? raw.items : []).slice(0, 25)) {
      const r = snap.roles.find(x => x.rid === it?.rid);
      if (!r || r.is_default || items.some(x => x.rid === r.rid)) continue;
      if (Number(r.permissions) & P.ADMIN) throw err('shop_admin_role');
      if (r.position >= mine) throw err('role_too_high', 403);
      const item = { rid: r.rid, price: Math.min(Math.max(Math.trunc(Number(it.price) || 0), 0), 1000000), desc: clean(it.desc, 200) };
      if (categories.some(k => k.id === it.cat)) item.cat = String(it.cat);
      if (/^#[0-9a-f]{6}$/i.test(String(it.color || ''))) item.color = String(it.color).toLowerCase(); // the role's colour in this shop only
      items.push(item);
    }
    if (items.length && !snap.can(me.id, P.MANAGE_ROLES)) throw err('not_allowed', 403);
    return categories.length ? { items, categories } : { items };
  }
  return {};
}
// onChannelsChanged(fn): fn(community) after any channel create / edit / delete / layout change (bridges, Ember Link)
const channelHooks = [];
const onChannelsChanged = fn => { channelHooks.push(fn); return () => { const i = channelHooks.indexOf(fn); if (i >= 0) channelHooks.splice(i, 1); }; };
function channelsChanged(c) {
  const snap = snapOf(c);
  gateway.emit(c.id, { type: 'chat_channels_update', server: c.sid, channels: snap.channels.map(ch => channelView(snap, ch)), categories: categoriesOf(c) });
  for (const fn of channelHooks) { try { fn(c); } catch (e) { console.error('[communities] channel hook', e.message); } }
}
function ensureCategory(c, cat) {
  const cats = categoriesOf(c);
  if (cat && !cats.includes(cat)) setCategories(c, [...cats, cat]);
}
function createChannel(sid, me, body = {}) {
  body = modernType(body);
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_CHANNELS)) throw err('not_allowed', 403);
  if (snap.channels.length >= LIMITS.channels) throw err('too_many_channels');
  const name = channelName(body.name);
  if (!name) throw err('name_required');
  const type = CHANNEL_TYPES.includes(body.type) ? body.type : 'text';
  let cat = clean(body.category, 40) || categoriesOf(c)[0] || 'Text channels';
  ensureCategory(c, cat);
  const slow = body.slowmode === undefined ? 0 : cleanSlowmode(body.slowmode); // (checked before anything is made)
  const row = insertChannel(c.id, { name, topic: body.topic, category: cat, locked: !!body.locked, icon: channelIcon(body.icon), type, config: cleanConfig(type, body.config, snap, me) }, (snap.channels[snap.channels.length - 1]?.position ?? -1) + 1);
  if (slow) db.run('UPDATE channels SET slowmode = ? WHERE id = ?', slow, row.id);
  const idrows = db.all('SELECT user_id FROM members WHERE community_id = ?', c.id);
  for (const m of idrows) db.run('INSERT OR IGNORE INTO read_state (user_id, channel_id, last_read_id) VALUES (?, ?, 0)', m.user_id, row.id);
  channelsChanged(c);
  audit(c, me, 'channel_create', { target: { kind: 'channel', id: row.cid, name: row.name }, details: { type } });
  const s2 = snapOf(c);
  return viewFor(s2, s2.channel(row.id), me.id);
}
function updateChannel(cid, me, body = {}) {
  const { ch, c, snap } = findChannel(cid, me);
  if (ch.parent_id != null) return FORUMS().updatePost({ ch, c, snap }, me, body);
  if (!snap.chCan(ch, me.id, P.MANAGE_CHANNELS)) throw err('not_allowed', 403); // (manage_channel in this channel, PROTOCOL §6.5)
  body = modernType(body);
  const set = {};
  if (body.icon !== undefined) set.icon = channelIcon(body.icon);
  if (body.name !== undefined) { set.name = channelName(body.name); if (!set.name) throw err('name_required'); }
  if (body.topic !== undefined) set.topic = clean(body.topic, 300);
  if (body.category !== undefined) {
    set.category = clean(body.category, 40);
    if (!set.category) throw err('category_required');
    ensureCategory(c, set.category);
  }
  if (body.locked !== undefined) set.locked = body.locked ? 1 : 0;
  if (body.slowmode !== undefined) set.slowmode = cleanSlowmode(body.slowmode);
  if (body.type !== undefined && CHANNEL_TYPES.includes(body.type)) set.type = body.type;
  const type = set.type || ch.type;
  if (ch.type === 'forum' && type !== 'forum' && db.get('SELECT 1 FROM channels WHERE parent_id = ?', ch.id)) throw err('forum_has_posts', 409);
  if (body.type !== undefined || body.config !== undefined) set.config = JSON.stringify(cleanConfig(type, body.config ?? (type === ch.type ? cfgOf(ch) : {}), snap, me, ch));
  if (type === 'voice') set.locked = 0;
  if (body.position !== undefined && Number.isFinite(Number(body.position))) set.position = Math.trunc(Number(body.position));
  if (Object.keys(set).length) {
    if (set.category !== undefined && set.category !== ch.category) keepOwnOverwrites(c, ch); // (moving never changes who sees it)
    db.run(`UPDATE channels SET ${Object.keys(set).map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...Object.values(set), ch.id);
    channelsChanged(c);
    audit(c, me, 'channel_update', { target: { kind: 'channel', id: ch.cid, name: set.name || ch.name }, details: { changed: Object.keys(set), ...(set.name && set.name !== ch.name ? { old_name: ch.name } : {}) } });
  }
  const s2 = snapOf(c);
  return viewFor(s2, s2.channel(ch.id), me.id);
}
function deleteChannel(cid, me) {
  const { ch, c, snap } = findChannel(cid, me);
  if (ch.parent_id != null) return FORUMS().deletePost({ ch, c, snap }, me);
  if (!snap.chCan(ch, me.id, P.MANAGE_CHANNELS)) throw err('not_allowed', 403);
  if (snap.channels.length <= 1) throw err('last_channel');
  db.run('DELETE FROM channels WHERE id = ?', ch.id);
  channelsChanged(c);
  audit(c, me, 'channel_delete', { target: { kind: 'channel', id: ch.cid, name: ch.name }, details: { type: ch.type } });
}
// the older route (PUT /api/v1/channels/:cid/perms): [{ rid, allow, deny }] replaces the channel's role overwrites, its member
// overwrites stay. Any channel permission now (overwrites.js has the full API and the rules)
function setChannelPerms(cid, me, list) {
  const { ch, c, snap } = findChannel(cid, me);
  const own = snap.owFor(ch);
  const keep = [...(own?.members || new Map())].map(([id, o]) => ({ type: 'member', id: auth.userById(id)?.principal, allow: o.allow, deny: o.deny })).filter(x => x.id);
  const roles = (Array.isArray(list) ? list : []).slice(0, 100).filter(x => snap.roles.some(r => r.rid === String(x?.rid || '')))
    .map(x => ({ type: 'role', id: String(x.rid), allow: (Number(x?.allow) || 0) & CHANNEL_BITS, deny: (Number(x?.deny) || 0) & CHANNEL_BITS }));
  require('./overwrites').replaceAll(c.sid, me, { cid: ch.cid }, [...roles, ...keep]);
  const s2 = snapOf(c);
  return viewFor(s2, s2.channel(ch.id), me.id);
}
// A channel that follows its category's overwrites and is about to land in another category (moved, or its category removed):
// it keeps the overwrites it has now as its own and stops following, so moving it never changes who sees it (PROTOCOL §6.5).
// Following the new category again is an explicit sync (overwrites.js, with its checks)
function keepOwnOverwrites(c, ch) {
  if (!ch.perms_synced) return;
  db.run('DELETE FROM perm_overwrites WHERE channel_id = ?', ch.id);
  for (const o of db.all('SELECT * FROM perm_overwrites WHERE community_id = ? AND category = ?', c.id, ch.category || '')) {
    db.run('INSERT INTO perm_overwrites (community_id, channel_id, target_type, target_id, allow, deny) VALUES (?, ?, ?, ?, ?, ?)', c.id, ch.id, o.target_type, o.target_id, o.allow, o.deny);
  }
  db.run('UPDATE channels SET perms_synced = 0 WHERE id = ?', ch.id);
}
// a category's new name: its overwrites and its channels go along (they keep following it)
function renameCategory(c, from, to) {
  db.run('UPDATE perm_overwrites SET category = ? WHERE community_id = ? AND category = ?', to, c.id, from);
  db.run('UPDATE channels SET category = ? WHERE community_id = ? AND category = ?', to, c.id, from);
}
// the sidebar layout: category order + which category each channel is in and its place (Manage channels)
// body: { categories: [name...], channels?: [{ cid, category }], renames?: { old: new } }. A name in the same place as one that
// is gone counts as a rename of it (its overwrites go along). Channels you may not manage (manage_channel there) stay put.
function setLayout(sid, me, body = {}) {
  const { c, snap } = memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_CHANNELS)) throw err('not_allowed', 403);
  const old = categoriesOf(c);
  const cats = [...new Set((Array.isArray(body.categories) ? body.categories : old).map(x => clean(x, 40)).filter(Boolean))].slice(0, 30);
  if (!cats.length && snap.channels.length) throw err('need_a_category');
  const renames = new Map();
  if (body.renames && typeof body.renames === 'object') for (const [a, b] of Object.entries(body.renames)) { const x = clean(a, 40), y = clean(b, 40); if (old.includes(x) && cats.includes(y) && !old.includes(y)) renames.set(x, y); }
  old.forEach((name, i) => { if (!renames.has(name) && !cats.includes(name) && cats[i] && !old.includes(cats[i]) && ![...renames.values()].includes(cats[i])) renames.set(name, cats[i]); });
  const home = cat => { // a deleted category's channels move to the one above it (else the next one)
    if (renames.has(cat)) return renames.get(cat);
    if (cats.includes(cat)) return cat;
    const i = old.indexOf(cat);
    for (let j = i - 1; j >= 0; j--) if (cats.includes(old[j])) return old[j];
    for (let j = i + 1; j < old.length; j++) if (cats.includes(old[j])) return old[j];
    return cats[0];
  };
  const mayMove = ch => snap.chCan(ch, me.id, P.MANAGE_CHANNELS);
  db.tx(() => {
    for (const [a, b] of renames) renameCategory(c, a, b);
    setCategories(c, cats);
    const now = () => db.all('SELECT * FROM channels WHERE community_id = ? AND parent_id IS NULL', c.id);
    if (Array.isArray(body.channels)) {
      let pos = 0;
      for (const x of body.channels.slice(0, LIMITS.channels)) {
        const ch = now().find(k => k.cid === String(x?.cid || ''));
        if (!ch) continue;
        if (!mayMove(snap.channel(ch.id))) { pos++; continue; }
        const wanted = clean(x.category, 40), to = cats.includes(wanted) ? wanted : home(ch.category);
        if (to !== ch.category) keepOwnOverwrites(c, ch);
        db.run('UPDATE channels SET category = ?, position = ? WHERE id = ?', to, pos++, ch.id);
      }
    }
    for (const ch of now()) if (!cats.includes(ch.category)) { keepOwnOverwrites(c, ch); db.run('UPDATE channels SET category = ? WHERE id = ?', home(ch.category), ch.id); }
    for (const o of db.all('SELECT DISTINCT category FROM perm_overwrites WHERE community_id = ? AND category IS NOT NULL', c.id)) if (!cats.includes(o.category)) db.run('DELETE FROM perm_overwrites WHERE community_id = ? AND category = ?', c.id, o.category);
  });
  channelsChanged(c);
  audit(c, me, 'channel_layout', { details: { categories: cats, ...(renames.size ? { renamed: Object.fromEntries(renames) } : {}) } });
  const s2 = snapOf(c);
  return { categories: cats, channels: s2.channels.map(ch => viewFor(s2, ch, me.id)) };
}
// PUT /api/v1/servers/:sid/categories/:name { name }: rename one (its overwrites and channels go along)
function renameCategoryRoute(sid, me, from, body = {}) {
  const { c } = memberCommunity(sid, me);
  const old = categoriesOf(c), name = decodeURIComponent(String(from || '')), to = clean(body.name, 40);
  if (!old.includes(name)) throw err('category_not_found', 404);
  if (!to) throw err('category_required');
  if (old.includes(to) && to !== name) throw err('category_taken', 409);
  return setLayout(sid, me, { categories: old.map(x => (x === name ? to : x)), renames: { [name]: to } });
}

// ---------- roles (Manage roles; you can only touch roles below your own highest one) ----------
const roleUploadMax = v => { if (v == null) return null; if (!Number.isInteger(v) || v < 1 || v > 500) throw err('invalid_upload_max_mb'); return v; };
const roleColor = v => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : null);
function findRole(snap, rid) {
  const r = snap.roles.find(x => x.rid === String(rid));
  if (!r) throw err('role_not_found', 404);
  return r;
}
function roleAccess(snap, me, role) {
  if (!snap.can(me.id, P.MANAGE_ROLES)) throw err('not_allowed', 403);
  if (role && !perms.canManageRole(snap.perms(me.id), snap.top(me.id), role)) throw err('role_too_high', 403);
}
function rolesChanged(c) {
  gateway.emit(c.id, { type: 'chat_roles_update', server: c.sid, roles: snapOf(c).roles.map(roleView) });
}
function createRole(sid, me, body = {}) {
  const { c, snap } = memberCommunity(sid, me);
  roleAccess(snap, me, null);
  if (snap.roles.length >= LIMITS.roles) throw err('too_many_roles');
  const mine = snap.perms(me.id), top = snap.top(me.id);
  // new roles go just under yours (or on top, for the owner)
  const pos = top === Infinity ? Math.max(0, ...snap.roles.map(r => r.position)) + 1 : Math.max(1, top);
  const row = db.tx(() => {
    db.run('UPDATE roles SET position = position + 1 WHERE community_id = ? AND is_default = 0 AND position >= ?', c.id, pos);
    return insertRole(c.id, { upload_max_mb: roleUploadMax(body.upload_max_mb), name: clean(body.name, 40) || 'new role', color: roleColor(body.color), position: pos, permissions: perms.grantable(perms.bitsFrom(body.permissions) ?? 0, mine), hoist: !!body.hoist, mentionable: !!body.mentionable });
  });
  rolesChanged(c);
  audit(c, me, 'role_create', { target: { kind: 'role', id: row.rid, name: row.name } });
  return roleView(row);
}
function updateRole(sid, me, rid, body = {}) {
  const { c, snap } = memberCommunity(sid, me);
  const r = findRole(snap, rid);
  roleAccess(snap, me, r);
  const mine = snap.perms(me.id), set = {};
  if (!r.is_default) {
    if (body.name !== undefined) { set.name = clean(body.name, 40); if (!set.name) throw err('name_required'); }
    if (body.color !== undefined) set.color = roleColor(body.color);
    if (body.icon_url !== undefined) set.icon_url = body.icon_url || null;
    if (body.hoist !== undefined) set.hoist = body.hoist ? 1 : 0;
    if (body.mentionable !== undefined) set.mentionable = body.mentionable ? 1 : 0;
  }
  if (body.upload_max_mb !== undefined) set.upload_max_mb = roleUploadMax(body.upload_max_mb);
  if (body.permissions !== undefined) {
    // a client from before the channel permissions (PROTOCOL §6.5) sends a role's bits without them: what it does not know stays
    // as it was, so an older role editor never takes reactions or voice away (full_permissions: true sends the whole field)
    const NEW = perms.MEMBER_DEFAULT | P.PIN_MESSAGES, want = perms.bitsFrom(body.permissions);
    if (want === null) throw err('invalid_permissions');
    const req = body.full_permissions === true || (want & NEW) ? want : want | (Number(r.permissions) & NEW);
    set.permissions = perms.grantable(req, mine, r.permissions);
  }
  if (Object.keys(set).length) {
    db.run(`UPDATE roles SET ${Object.keys(set).map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...Object.values(set), r.id);
    rolesChanged(c);
    gateway.emit(c.id, { type: 'chat_perms_changed', server: c.sid });
    audit(c, me, 'role_update', { target: { kind: 'role', id: r.rid, name: set.name || r.name }, details: { changed: Object.keys(set), ...(set.permissions !== undefined && set.permissions !== r.permissions ? { permissions: [Number(r.permissions), Number(set.permissions)] } : {}) } });
  }
  return roleView(db.get('SELECT * FROM roles WHERE id = ?', r.id));
}
function deleteRole(sid, me, rid) {
  const { c, snap } = memberCommunity(sid, me);
  const r = findRole(snap, rid);
  if (r.is_default) throw err('not_allowed', 403);
  roleAccess(snap, me, r);
  db.run('DELETE FROM roles WHERE id = ?', r.id);
  db.run("DELETE FROM perm_overwrites WHERE community_id = ? AND target_type = 'role' AND target_id = ?", c.id, r.id); // (its overwrites go with it)
  rolesChanged(c);
  audit(c, me, 'role_delete', { target: { kind: 'role', id: r.rid, name: r.name } });
  gateway.emit(c.id, { type: 'chat_members_stale', server: c.sid });
  gateway.emit(c.id, { type: 'chat_perms_changed', server: c.sid });
}
// order: role ids top to bottom (only the ones below you can move)
function orderRoles(sid, me, order) {
  const { c, snap } = memberCommunity(sid, me);
  roleAccess(snap, me, null);
  const top = snap.top(me.id);
  const list = (Array.isArray(order) ? order : []).map(x => snap.roles.find(r => r.rid === x)).filter(r => r && !r.is_default);
  const movable = list.filter(r => r.position < top);
  const slots = movable.map(r => r.position).sort((a, b) => b - a); // reuse their places, highest first
  db.tx(() => movable.forEach((r, i) => db.run('UPDATE roles SET position = ? WHERE id = ?', slots[i], r.id)));
  rolesChanged(c);
  if (movable.length) audit(c, me, 'role_order', { details: { order: movable.map(r => r.name) } });
  return snapOf(c).roles.map(roleView);
}
function setMemberRole(sid, me, targetPrincipal, rid, on) {
  const { c, snap } = memberCommunity(sid, me);
  const r = findRole(snap, rid);
  if (r.is_default) throw err('not_allowed', 403);
  roleAccess(snap, me, r);
  const t = userByPrincipalOrThrow(targetPrincipal);
  if (!snap.isMember(t.id)) throw err('not_a_member', 404);
  if (Number(t.id) !== Number(me.id) && snap.top(t.id) >= snap.top(me.id)) throw err('not_allowed', 403);
  const changed = on ? db.run('INSERT OR IGNORE INTO member_roles (community_id, user_id, role_id) VALUES (?, ?, ?)', c.id, t.id, r.id).changes
    : db.run('DELETE FROM member_roles WHERE community_id = ? AND user_id = ? AND role_id = ?', c.id, t.id, r.id).changes;
  memberChanged(c, t.id, 'role');
  if (changed) audit(c, me, on ? 'member_role_add' : 'member_role_remove', { target: who(t), details: { role: r.name } });
  gateway.pushToUser(t.id, { type: 'chat_perms_changed', server: c.sid }); // their own permissions changed
}
const setRoleIcon = (sid, me, rid, url) => updateRole(sid, me, rid, { icon_url: url });

// ---------- emojis (Manage server; usable anywhere) ----------
const emojiName = n => String(n || '').replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 32);
// origin: where a cloned one was first seen (clonelock.js), only on copies
const originOf = r => (r.origin ? require('./clonelock').parseOrigin(r.origin) : null);
const emojiView = e => ({ eid: e.eid, name: e.name, animated: !!e.animated, url: `${instanceOrigin()}/uploads/${e.file}`, ...(originOf(e) ? { origin: originOf(e) } : {}) });
function emojiCommunity(sid, me, needManage) {
  const r = memberCommunity(sid, me);
  if (needManage && !r.snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  return r;
}
function emojisChanged(c) {
  gateway.emit(c.id, { type: 'chat_emojis_update', server: c.sid, emojis: db.all('SELECT * FROM emojis WHERE community_id = ? ORDER BY id', c.id).map(emojiView) });
}
function listEmojis(sid, me) {
  const { c } = emojiCommunity(sid, me, false);
  return { emojis: db.all('SELECT * FROM emojis WHERE community_id = ? ORDER BY id', c.id).map(emojiView), max: Math.min(L().limit('emojis', c.id) ?? LIMITS.emojis, LIMITS.emojis) };
}
function allEmojis(me) {
  const out = [];
  for (const c of db.all("SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE c.kind = 'server' AND m.user_id = ? ORDER BY c.id", me.id)) {
    const emojis = db.all('SELECT * FROM emojis WHERE community_id = ? ORDER BY id', c.id).map(emojiView);
    if (emojis.length) out.push({ sid: c.sid, name: c.name, icon: c.icon_url || null, emojis, allow_cloning: clonelock().allowsCloning(c) });
  }
  return { servers: out };
}
function createEmoji(sid, me, { buffer, name, filename, origin = null }) {
  const { c } = emojiCommunity(sid, me, true);
  if (!buffer) throw err('no_file');
  const have = db.get('SELECT COUNT(*) AS n FROM emojis WHERE community_id = ?', c.id).n;
  L().assertRoom('emojis', have, c.id);
  if (have >= LIMITS.emojis) throw err('too_many_emojis');
  const up = require('./uploads');
  const eid = 'e' + require('./util').randHex(5);
  const { file, animated } = up.saveEmoji(buffer, eid);
  const nm = emojiName(name) || emojiName(String(filename || '').replace(/\.[^.]+$/, '')) || 'emoji';
  const row = db.run('INSERT INTO emojis (eid, community_id, name, animated, file, created_by, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', eid, c.id, nm, animated ? 1 : 0, file, me.id, now(), origin ? JSON.stringify(origin) : null);
  clonelock().saved(c.id, buffer, 'emojis', Number(row.lastInsertRowid));
  emojisChanged(c);
  audit(c, me, 'emoji_create', { target: { kind: 'emoji', id: eid, name: nm } });
  return { emoji: emojiView({ eid, name: nm, animated, file, origin: origin ? JSON.stringify(origin) : null }) };
}
function renameEmoji(sid, me, eid, name) {
  const { c } = emojiCommunity(sid, me, true);
  const nm = emojiName(name);
  if (!nm) throw err('name_required');
  const old = db.get('SELECT name FROM emojis WHERE eid = ? AND community_id = ?', eid, c.id);
  db.run('UPDATE emojis SET name = ? WHERE eid = ? AND community_id = ?', nm, eid, c.id);
  emojisChanged(c);
  if (old && old.name !== nm) audit(c, me, 'emoji_rename', { target: { kind: 'emoji', id: eid, name: nm }, details: { old_name: old.name } });
}
function deleteEmoji(sid, me, eid) {
  const { c } = emojiCommunity(sid, me, true);
  const e = db.get('SELECT * FROM emojis WHERE eid = ? AND community_id = ?', eid, c.id);
  if (!e) throw err('not_found', 404);
  db.run('DELETE FROM emojis WHERE id = ?', e.id);
  clonelock().forget();
  require('./uploads').removeFiles([e.file]);
  emojisChanged(c);
  audit(c, me, 'emoji_delete', { target: { kind: 'emoji', id: e.eid, name: e.name } });
}

// ---------- stickers (Manage server; server-only: sent as a message of their own server's channels) ----------
const stickerView = s => ({ tid: s.tid, name: s.name, animated: !!s.animated, url: `${instanceOrigin()}/uploads/${s.file}`, ...(originOf(s) ? { origin: originOf(s) } : {}) });
const stickersOf = c => db.all('SELECT * FROM stickers WHERE community_id = ? ORDER BY id', c.id).map(stickerView);
function stickersChanged(c) { gateway.emit(c.id, { type: 'chat_stickers_update', server: c.sid, stickers: stickersOf(c) }); }
function listStickers(sid, me) {
  const { c } = emojiCommunity(sid, me, false);
  return { stickers: stickersOf(c), max: LIMITS.stickers };
}
function allStickers(me) {
  const out = [];
  for (const c of db.all("SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE c.kind = 'server' AND m.user_id = ? ORDER BY c.id", me.id)) {
    const stickers = stickersOf(c);
    if (stickers.length) out.push({ sid: c.sid, name: c.name, icon: c.icon_url || null, stickers, allow_cloning: clonelock().allowsCloning(c) });
  }
  return { servers: out };
}
function createSticker(sid, me, { buffer, name, filename, origin = null }) {
  const { c } = emojiCommunity(sid, me, true);
  if (!buffer) throw err('no_file');
  if (db.get('SELECT COUNT(*) AS n FROM stickers WHERE community_id = ?', c.id).n >= LIMITS.stickers) throw err('too_many_stickers');
  const tid = 't' + require('./util').randHex(5);
  const { file, animated } = require('./uploads').saveSticker(buffer, tid);
  const nm = emojiName(name) || emojiName(String(filename || '').replace(/\.[^.]+$/, '')) || 'sticker';
  const row = db.run('INSERT INTO stickers (tid, community_id, name, animated, file, created_by, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', tid, c.id, nm, animated ? 1 : 0, file, me.id, now(), origin ? JSON.stringify(origin) : null);
  clonelock().saved(c.id, buffer, 'stickers', Number(row.lastInsertRowid));
  stickersChanged(c);
  audit(c, me, 'sticker_create', { target: { kind: 'sticker', id: tid, name: nm } });
  return { sticker: stickerView({ tid, name: nm, animated, file, origin: origin ? JSON.stringify(origin) : null }) };
}
function renameSticker(sid, me, tid, name) {
  const { c } = emojiCommunity(sid, me, true);
  const nm = emojiName(name);
  if (!nm) throw err('name_required');
  const old = db.get('SELECT name FROM stickers WHERE tid = ? AND community_id = ?', tid, c.id);
  if (!old) throw err('not_found', 404);
  db.run('UPDATE stickers SET name = ? WHERE tid = ? AND community_id = ?', nm, tid, c.id);
  stickersChanged(c);
  if (old.name !== nm) audit(c, me, 'sticker_update', { target: { kind: 'sticker', id: tid, name: nm }, details: { old_name: old.name } });
}
function deleteSticker(sid, me, tid) {
  const { c } = emojiCommunity(sid, me, true);
  const s = db.get('SELECT * FROM stickers WHERE tid = ? AND community_id = ?', tid, c.id);
  if (!s) throw err('not_found', 404);
  db.run('DELETE FROM stickers WHERE id = ?', s.id);
  clonelock().forget();
  require('./uploads').removeFiles([s.file]);
  stickersChanged(c);
  audit(c, me, 'sticker_delete', { target: { kind: 'sticker', id: s.tid, name: s.name } });
}

// click an emoji: which community it is from (or, for one a Discord / Fluxer bridge brought in, where it came from)
function emojiInfo(eid, me) {
  const e = db.get('SELECT e.eid, e.name, e.animated, e.community_id, e.origin FROM emojis e WHERE e.eid = ?', String(eid));
  if (!e) {
    const ext = require('./bridge/bridge').foreignEmojiInfo(eid);
    if (ext) return ext;
    throw err('not_found', 404);
  }
  const c = db.get('SELECT * FROM communities WHERE id = ?', e.community_id);
  const joined = snapOf(c).isMember(me.id);
  const open = joined || !!c.listed;
  return { emoji: { eid: e.eid, name: e.name, animated: !!e.animated }, ...(originOf(e) ? { origin: originOf(e) } : {}), server: open ? { sid: c.sid, name: c.name, icon: c.icon_url || null, discoverable: !!c.listed, joined, member_count: memberCount(c.id) } : null };
}

// a pasted link to a channel / message (Ember's link pill): what the server and channel are called. Members see it when they
// can see the channel; anyone else only when the server is listed, and only a channel @everyone can see.
function linkInfo(sid, cid, me) {
  const c = db.get('SELECT * FROM communities WHERE sid = ?', String(sid));
  if (!c) throw err('not_found', 404);
  const snap = snapOf(c);
  const ch = snap.byCid(String(cid));
  if (!ch) throw err('not_found', 404);
  const server = { sid: c.sid, name: c.name, icon: c.icon_url || null };
  const chView = { cid: ch.cid, name: ch.name };
  if (me && snap.isMember(me.id)) return { server, channel: snap.canView(ch, me.id) ? chView : null, joined: true };
  if (!c.listed) throw err('not_found', 404);
  const base = perms.basePerms({ isMember: true, isOwner: false, roles: snap.roles, roleIds: new Set() });
  const g = perms.gameView(snap.forumOf(ch) || ch, base);
  const open = g !== null ? g : perms.canView(base, perms.channelPerms(base, { overwrites: snap.owFor(ch)?.roles, everyoneId: snap.everyone?.id, roleIds: new Set() }), true);
  return { server, channel: open ? chView : null, joined: false };
}

// ---------- roles shop (self-assign roles; priced ones are paid through Nookara, see relay/shop.js) ----------
function shopChannel(cid, me) {
  const r = findChannel(cid, me);
  if (r.ch.type !== 'roles') throw err('not_a_shop');
  return r;
}
function shopView(cid, me) {
  const { ch, snap } = shopChannel(cid, me);
  const mine = snap.roleIds(me.id);
  const bought = new Set(db.all('SELECT role_id FROM role_purchases WHERE community_id = ? AND user_id = ?', snap.c.id, me.id).map(b => b.role_id)); // paid through Nookara (relay/shop.js)
  const items = (cfgOf(ch).items || []).map(it => {
    const r = snap.roles.find(x => x.rid === it.rid);
    return r && { role: roleView(r), price: it.price || 0, desc: it.desc || '', has: mine.has(r.id), owned: !it.price || snap.isOwner(me.id) || bought.has(r.id), cat: it.cat || null, color: it.color || null };
  }).filter(Boolean);
  return { items, categories: cfgOf(ch).categories || [], balance: null, owner_free: snap.isOwner(me.id) };
}
function shopRole(cid, me, rid, on) {
  const { ch, c, snap } = shopChannel(cid, me);
  const item = (cfgOf(ch).items || []).find(i => i.rid === rid);
  const r = item && snap.roles.find(x => x.rid === item.rid);
  if (!r) throw err('role_not_found', 404);
  if (on) {
    if (Number(r.permissions) & P.ADMIN) throw err('shop_admin_role');
    if (!snap.roleIds(me.id).has(r.id)) {
      // priced roles are paid through Nookara first (relay/shop.js buy); once bought they go on and off for free
      if ((Number(item.price) || 0) > 0 && !snap.isOwner(me.id) && !db.get('SELECT 1 FROM role_purchases WHERE community_id = ? AND user_id = ? AND role_id = ?', c.id, me.id, r.id)) throw err('payment_unavailable', 402);
      db.run('INSERT OR IGNORE INTO member_roles (community_id, user_id, role_id) VALUES (?, ?, ?)', c.id, me.id, r.id);
    }
  } else db.run('DELETE FROM member_roles WHERE community_id = ? AND user_id = ? AND role_id = ?', c.id, me.id, r.id);
  memberChanged(c, me.id, 'role');
  gateway.pushToUser(me.id, { type: 'chat_perms_changed', server: c.sid });
  return shopView(cid, me);
}

// ---------- identities, per-user settings, notification prefs ----------
function identities(idsParam) {
  const ids = [...new Set(String(idsParam || '').split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length || ids.length > 200 || ids.some(x => !/^[vlb]:[0-9]{1,20}$/.test(x) && !(x.length <= 320 && require('./federation/rules').parseSub(x)))) throw err('invalid_user_ids');
  return { users: ids.map(id => { const u = auth.userByPrincipal(id); return (u && !(u.kind === 'bot' && auth.systemOf(u.principal)) ? userView(u) : null) || { id, username: null }; }) };
}
const SETTING_DEFAULTS = {
  show_typing: true, share_typing: true, sounds: true, notify_sound: 'short', notifications: 'mentions', compact: false, animations: true,
  link_images: true, server_order: [], developer_mode: false, allow_vc_calls: true, dm_from: 'friends',
};
// dm_from: who may start a DM with this account (PROTOCOL §4c): friends, anyone, nobody
const SETTING_CHOICES = { notify_sound: ['short', 'long', 'classic'], notifications: ['all', 'mentions', 'none'], dm_from: ['friends', 'anyone', 'nobody'] };
function validSetting(k, v) {
  if (!/^[a-z0-9_]{1,40}$/.test(k)) return false;
  if (k === 'server_order') return Array.isArray(v) && v.length <= 200 && v.every(x => /^s[0-9a-f]{10}$/.test(String(x)));
  if (SETTING_CHOICES[k]) return SETTING_CHOICES[k].includes(v);
  if (k in SETTING_DEFAULTS) return typeof v === typeof SETTING_DEFAULTS[k];
  return v === null || ['string', 'number', 'boolean'].includes(typeof v) ? (typeof v !== 'string' || v.length <= 500) : false; // other keys: small scalars only
}
function getSettings(me) {
  let saved = {};
  try { saved = JSON.parse(db.get('SELECT settings FROM users WHERE id = ?', me.id)?.settings || '{}') || {}; } catch { saved = {}; }
  const s = { ...SETTING_DEFAULTS };
  for (const [k, v] of Object.entries(saved)) if (validSetting(k, v)) s[k] = v;
  return s;
}
function setSettings(me, patch) {
  const cur = getSettings(me);
  for (const [k, v] of Object.entries(patch && typeof patch === 'object' ? patch : {})) if (validSetting(k, v) && Object.keys(cur).length < 80) cur[k] = v;
  db.run('UPDATE users SET settings = ? WHERE id = ?', JSON.stringify(cur), me.id);
  return cur;
}
const FOREVER = 4102444800000;
function notifyList(me) {
  return Object.fromEntries(db.all('SELECT * FROM notify WHERE user_id = ?', me.id).map(r => [r.target, { level: r.level, muted_until: r.muted_until, push: !!r.push }]));
}
function setNotify(me, target, body = {}) {
  target = String(target || '');
  if (!db.get('SELECT 1 FROM channels WHERE cid = ?', target) && !db.get('SELECT 1 FROM communities WHERE sid = ?', target)) throw err('not_found', 404);
  const cur = { level: 'default', muted_until: null, push: true, ...(notifyList(me)[target] || {}) };
  if (['default', 'all', 'mentions', 'none'].includes(body.level)) cur.level = body.level;
  if (body.mute_minutes !== undefined) { const m = Number(body.mute_minutes); cur.muted_until = m === 0 ? null : m < 0 ? FOREVER : now() + Math.min(m, 60 * 24 * 365) * 60000; }
  if (typeof body.push === 'boolean') cur.push = body.push;
  db.run('INSERT OR REPLACE INTO notify (user_id, target, level, muted_until, push) VALUES (?, ?, ?, ?, ?)', me.id, target, cur.level, cur.muted_until, cur.push ? 1 : 0);
  return cur;
}

module.exports = { linkInfo,
  canManageClones,
  LIMITS, CHANNEL_TYPES, modernType, channelsChanged, forViewer, viewFor, JOIN_POLICIES, Snap, snapOf, snapById, findCommunity, memberCommunity, findChannel, userByPrincipalOrThrow, memberCount, categoriesOf, cfgOf,
  effectiveUploadMax, botUploadBytes, roleView, serverView, channelView, memberView, setNick, readState, mentionCounts, myServers, serverDetail,
  createCommunity, insertRole, insertChannel, updateServer, deleteCommunity, addMember, removeMember, memberChanged, leaveServer, memberList, channelViewers, moderateMember, banList, discover, discoveryCommunity, discoveryView, listedCommunities, communityCount, pickCommunity, resolveAddress, addressOf, assertMayCreate,
  findInvite, inviteInfo, listInvites, createInvite, deleteInvite, joinServer, listRequests, resolveRequest,
  channelName, createChannel, updateChannel, deleteChannel, setChannelPerms, setLayout, renameCategoryRoute, keepOwnOverwrites, viewFor, viewForWire, channelsChanged, onChannelsChanged, setCategories,
  createRole, updateRole, deleteRole, orderRoles, setMemberRole, setRoleIcon,
  listEmojis, allEmojis, createEmoji, renameEmoji, deleteEmoji, emojiView, listStickers, allStickers, createSticker, renameSticker, deleteSticker, stickerView, emojiInfo, shopView, shopRole, welcomeMessage, welcomeOf, cleanWelcome, convertLegacyTypes, cleanConfig,
  identities, getSettings, setSettings, SETTING_DEFAULTS, notifyList, setNotify, instanceOrigin,
};
