'use strict';
// Ember <-> originChats, nothing but translating (docs: PROTOCOL §21). No sockets and no answers in here: conn.js has those.
// originChats has no ids for channels and few for roles: it goes by names, so a server's channels and roles get unique ones here.
// Everything that depends on who is looking takes the viewer's user id.
const config = require('../config');
const db = require('../db');
const auth = require('../auth');
const perms = require('../perms');
const { P } = perms;
const { canonNookara, numberOf, idOfNumber } = require('../util');
const C = () => require('../communities');

const ROTUR = 'rotur.dev', PROFILE = 'ember-profile:';
const str = v => (typeof v === 'string' ? v : '');
const http = u => (/^https?:\/\//i.test(str(u)) ? u : null);
const sec = ms => (Number(ms) || 0) / 1000;
const nookaraHost = () => { try { return new URL(canonNookara(config.get().nookara_url)).hostname; } catch { return 'nookara.cc'; } };

// ---------- people ----------
// A Rotur account is itself over there: its own id, its plain name. Anyone else is "<id>~<home>" / "<name>~<home>", the way
// originChats writes accounts of other home servers
function idOf(principal) {
  const p = String(principal), m = /^([vlb]):(\d+)$/.exec(p);
  if (m) return m[1] === 'v' ? `${m[2]}~${nookaraHost()}` : `${m[1] === 'b' ? 'bot' : ''}${m[2]}~${config.domain()}`;
  const i = p.lastIndexOf('@');
  return i > 0 ? (p.slice(i + 1) === ROTUR ? p.slice(0, i) : `${p.slice(0, i)}~${p.slice(i + 1)}`) : p;
}
// and back: what somebody's id over there is called here (whether they exist or not), null when it is no id
function principalOf(id) {
  const s = str(id).trim(), i = s.lastIndexOf('~');
  if (!s || s.length > 320) return null;
  if (i <= 0) return /^[A-Za-z0-9._:-]{1,64}$/.test(s) ? `${s}@${ROTUR}` : null;
  const who = s.slice(0, i), host = s.slice(i + 1).toLowerCase();
  if (host === nookaraHost()) return /^\d{1,19}$/.test(who) ? `v:${who}` : null;
  if (host === config.domain()) { const m = /^(bot)?(\d{1,15})$/.exec(who); return m ? `${m[1] ? 'b' : 'l'}:${m[2]}` : null; }
  return `${who}@${host}`;
}
// u: a users row, or anything with principal / id, username and display_name
function nameOf(u) {
  const principal = String(u.principal ?? u.id), name = str(u.username);
  if (/^v:/.test(principal)) return `${name}~${nookaraHost()}`;
  if (/^[lb]:/.test(principal)) return `${name}~${config.domain()}`;
  const i = name.lastIndexOf('@'), plain = i > 0 ? name.slice(0, i) : name, host = i > 0 ? name.slice(i + 1) : '';
  if (host !== ROTUR) return host ? `${plain}~${host}` : plain;
  const dn = str(u.global_display_name ?? u.display_name); // (their name is kept in small letters here; the one they go by may have the capitals)
  return dn.toLowerCase() === plain ? dn : plain;
}
const homeOf = principal => { const p = String(principal); return /^v:/.test(p) ? nookaraHost() : /^[lb]:/.test(p) ? config.domain() : p.slice(p.lastIndexOf('@') + 1); };
// a name or an id somebody typed or an app sent -> the users row. `name`, `name~home`, an id, or <@id>
function userFrom(raw) {
  const s = str(raw).trim().replace(/^<@!?([^>]+)>$/, '$1').replace(/^@/, '');
  if (!s || s.length > 320) return null;
  const p = principalOf(s), byId = p && auth.userByPrincipal(p);
  if (byId) return byId;
  const i = s.lastIndexOf('~'), name = (i > 0 ? s.slice(0, i) : s).toLowerCase(), host = i > 0 ? s.slice(i + 1).toLowerCase() : ROTUR;
  const one = (kinds, n) => db.get(`SELECT * FROM users WHERE kind IN (${kinds.map(k => `'${k}'`).join(', ')}) AND LOWER(username) = ? ORDER BY last_login DESC LIMIT 1`, n);
  if (host === nookaraHost()) return db.get("SELECT * FROM users WHERE principal LIKE 'v:%' AND LOWER(username) = ? ORDER BY last_login DESC LIMIT 1", name) || null;
  return (host === config.domain() ? one(['local', 'bot'], name) : one(['remote'], `${name}@${host}`)) || null;
}

// ---------- one server, as it is right now ----------
// place: the address this connection came to: { address: 'host' or 'host/oc/slug', base: 'https://…', publicHost }
class Space {
  constructor(snap) { this.snap = snap; this.c = snap.c; }

  // ---------- roles: by name over there, one per Ember role. @everyone is `user`, and whoever owns the server is `owner` ----------
  get roleNames() {
    if (this._roles) return this._roles;
    const out = new Map(), taken = new Set(['user', 'owner']);
    for (const r of this.snap.roles) {
      if (r.is_default) { out.set(r.id, 'user'); continue; }
      const base = str(r.name).trim().replace(/^!+/, '') || 'role';
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
      taken.add(name.toLowerCase());
      out.set(r.id, name);
    }
    return (this._roles = out);
  }
  // highest first
  get ordered() { return this._ordered || (this._ordered = this.snap.roles.filter(r => !r.is_default).sort((a, b) => b.position - a.position || b.id - a.id)); }
  rolesOf(uid) {
    const ids = this.snap.roleIds(uid);
    return [...(this.snap.isOwner(uid) ? ['owner'] : []), ...this.ordered.filter(r => ids.has(r.id)).map(r => this.roleNames.get(r.id)), 'user'];
  }
  // (only what can be done from over there is listed: its app shows buttons for these)
  rolePerms(r) {
    const b = Number(r.permissions), admin = (b & P.ADMIN) !== 0;
    return [...(admin || b & (P.KICK | P.BAN) ? ['manage_users'] : []), ...(admin || b & P.MANAGE_NICKNAMES ? ['manage_nicknames'] : []), ...(admin || b & P.MENTION_EVERYONE ? ['mention_everyone'] : [])];
  }
  roles() {
    const out = {}, view = (name, r, position) => ({ id: r.rid, name, color: r.color || null, icon: http(r.icon_url), hoisted: !!r.hoist && !r.is_default, permissions: this.rolePerms(r), position });
    out.owner = { id: `owner-${this.c.sid}`, name: 'owner', color: null, hoisted: false, permissions: ['manage_users', 'manage_nicknames', 'mention_everyone'], position: 0 };
    this.ordered.forEach((r, i) => { const n = this.roleNames.get(r.id); out[n] = view(n, r, i + 1); });
    if (this.snap.everyone) out.user = { ...view('user', this.snap.everyone, this.ordered.length + 1), color: null, icon: null };
    return out;
  }

  // ---------- members ----------
  // u: a users row. statusOf(u) -> { status, text }. cracked is their word for an account that isn't Rotur's: their app asks Rotur
  // for everybody else's profile. The address of ours (profile.js) is filled in on the way out, it differs by connection
  user(u, statusOf) {
    const name = nameOf(u), v = C().memberView(this.snap, u), shown = v.display_name || '';
    const pfp = http(v.profile?.pfp) || http(u.pfp), home = homeOf(u.principal), look = require('./looks').ofUser(u);
    // (their app shows the nickname: without one everybody from elsewhere would be "name~home" in its lists)
    const nick = home !== ROTUR ? shown || str(u.username).split('@')[0] : shown && shown !== name && shown.toLowerCase() !== str(u.username).toLowerCase() ? shown : null;
    return {
      id: idOf(u.principal), username: name, nickname: nick, roles: this.rolesOf(u.id), color: this.ordered.find(r => r.color && this.snap.roleIds(u.id).has(r.id))?.color || null,
      ...(pfp ? { pfp, pfp_url: pfp } : {}), home_server: `https://${home}`,
      cracked: home !== ROTUR, ...(home !== ROTUR ? { profile: `${PROFILE}${require('./profile').path(u)}` } : {}),
      ...(look ? { account: look } : {}), // (a Nookara account's video and accent: their profile card reads a server account's `account`, looks.js)
      ...(u.kind === 'bot' ? { bot: true } : {}), clients: [], devices: [], status: statusOf(u),
    };
  }

  // ---------- channels: by name ----------
  // two channels of one name are fine in Ember: the older one keeps the plain name there, the other gets a bit of its id
  get channelNames() {
    if (this._chans) return this._chans;
    const out = new Map(), taken = new Set();
    for (const ch of [...this.snap.channels].sort((a, b) => a.id - b.id)) {
      const base = str(ch.name) || ch.cid;
      const name = taken.has(base.toLowerCase()) ? `${base}-${ch.cid.slice(-4)}` : base;
      taken.add(name.toLowerCase());
      out.set(ch.id, name);
    }
    return (this._chans = out);
  }
  static shown(ch) { return ['text', 'link'].includes(ch.type || 'text') || (ch.type === 'dynamic' && C().cfgOf(ch).mode === 'chat'); } // (a plugin's page can't be drawn there, and forums have no place there yet)
  static talks(ch) { return Space.shown(ch) && ch.type !== 'link'; }
  // a channel of that name that this member can see and read there, or null
  channel(name, uid) {
    const n = str(name).trim().replace(/^#/, '').toLowerCase();
    if (!n) return null;
    const ch = this.snap.channels.find(x => this.channelNames.get(x.id).toLowerCase() === n);
    return ch && Space.talks(ch) && this.snap.canView(ch, uid) ? ch : null;
  }
  // the roles that see a channel (their member list goes by it). When only a permission of their own lets the viewer in, everyone is listed
  viewers(ch, uid) {
    const o = this.snap.owFor(ch), every = this.snap.everyone, denied = !!every && !!(o?.roles.get(every.id)?.deny & P.VIEW);
    if (!denied) return ['user'];
    const names = this.snap.roles.filter(r => !r.is_default && (Number(r.permissions) & P.ADMIN || o.roles.get(r.id)?.allow & P.VIEW)).map(r => this.roleNames.get(r.id));
    const mine = this.rolesOf(uid);
    return names.some(n => mine.includes(n)) || this.snap.isOwner(uid) ? ['owner', ...names] : ['user'];
  }
  // what a channel allows is worked out for the one who is looking: yes is the role everyone has, no keeps that role out
  channelView(ch, uid, lastAt) {
    const name = this.channelNames.get(ch.id), yes = ok => (ok ? ['user'] : ['!user']), can = bit => this.snap.chCan(ch, uid, bit);
    const v = { name, display_name: ch.name, type: ch.type === 'link' ? 'link' : 'text', description: ch.topic || '', ...(http(ch.icon) ? { icon: ch.icon } : {}) };
    if (ch.type === 'link') return { ...v, url: http(C().cfgOf(ch).url), permissions: { view: this.viewers(ch, uid), send: ['!user'] } };
    return {
      ...v, ...(ch.last_message_id ? { last_message_id: String(ch.last_message_id), ...(lastAt ? { last_message: sec(lastAt) } : {}) } : {}),
      permissions: {
        view: this.viewers(ch, uid), send: yes(this.snap.canPost(ch, uid)), react: yes(can(P.ADD_REACTIONS)), delete: yes(can(P.MANAGE_MESSAGES)), pin: yes(can(P.PIN_MESSAGES) || can(P.MANAGE_MESSAGES)),
        edit: ['!user'], edit_own: ['user'], delete_own: ['user'], create_thread: ['!user'],
      },
    };
  }
  // in the order Ember shows them: those without a category, then each category under a heading of its own
  channels(uid) {
    const list = this.snap.visible(uid).filter(Space.shown), cats = C().categoriesOf(this.c), out = [];
    const ids = list.map(ch => ch.last_message_id).filter(Boolean);
    const at = new Map(ids.length ? db.all(`SELECT id, created_at FROM messages WHERE id IN (${db.inList(ids)})`, ...ids).map(r => [Number(r.id), r.created_at]) : []);
    const add = ch => out.push(this.channelView(ch, uid, at.get(Number(ch.last_message_id))));
    const known = [...new Set([...cats, ...list.map(ch => ch.category)].filter(Boolean))];
    list.filter(ch => !ch.category).forEach(add);
    for (const cat of known) {
      const inside = list.filter(ch => ch.category === cat);
      if (!inside.length) continue;
      out.push({ type: 'separator', name: `category:${cat}`, display_name: cat, permissions: { view: ['user'] } });
      inside.forEach(add);
    }
    return out;
  }

  // ---------- emojis and stickers ----------
  get emojis() { return this._emojis || (this._emojis = new Map(db.all('SELECT * FROM emojis WHERE community_id = ? ORDER BY id', this.c.id).map(e => [e.eid, e]))); }
  get stickers() { return this._stickers || (this._stickers = new Map(db.all('SELECT * FROM stickers WHERE community_id = ? ORDER BY id', this.c.id).map(s => [s.tid, s]))); }
  emojiList() { return Object.fromEntries([...this.emojis.values()].map(e => [numberOf(e.eid), { name: e.name, fileName: str(e.file).split('/').pop() }])); }
  stickerList() { return Object.fromEntries([...this.stickers.values()].map(s => [numberOf(s.tid), { name: s.name, fileName: str(s.file).split('/').pop() }])); }
  // an emoji of this server is written with the address the app knows this server by, so it is the same one its picker has. Their app
  // only reads <emoji:host/number>: with a path in the address it is the homeserver's own host, which has the picture too
  emojiOut(eid, place) {
    const here = this.emojis.has(eid) && !place.address.includes('/') ? place.address : db.get('SELECT 1 FROM emojis WHERE eid = ?', eid) ? place.publicHost : nookaraHost();
    return `<emoji:${here}/${numberOf(eid)}>`;
  }

  // ---------- text ----------
  textOut(text, place) {
    return outside(str(text), part => part
      .replace(/<a?:([\w~]{1,32}):(e[0-9a-f]{10})>/g, (all, name, eid) => this.emojiOut(eid, place))
      .replace(/<#(c[0-9a-f]{10})>/g, (all, cid) => { const ch = this.snap.channels.find(x => x.cid === cid); return ch ? `<https://originchats.com/app/${encodeURIComponent(place.address)}/${encodeURIComponent(this.channelNames.get(ch.id))}>` : all; })
      .replace(/<@!?([^&>\s][^>\s]*)>/g, (all, p) => `<@${idOf(p)}>`));
  }
  // -> { body, sticker }: sticker when the message is one of this server's and nothing else
  textIn(text, place) {
    const raw = str(text), only = STICKER_ONLY.exec(raw.trim());
    const tid = only && this.mine(only[1], place) && idOfNumber('t', only[2]);
    if (tid && this.stickers.has(tid)) return { body: '', sticker: tid };
    const body = outside(raw, part => part
      .replace(LINK, (all, inner, bare) => this.linkIn(inner || bare, place) || all)
      .replace(STICKER, (all, where, id) => { const u = assetUrl(where, 'stickers', id); return u ? `[sticker](${u})` : all; })
      .replace(EMOJI, (all, a, b, c) => { const ref = split(a || b || c); return (ref && this.emojiIn(ref, place)) || all; })
      .replace(/<@([^&!>\s][^>\s]*)>/g, (all, id) => { const p = principalOf(id); return p && auth.userByPrincipal(p) ? `<@${p}>` : all; }));
    return { body, sticker: null };
  }
  mine(where, place) { return where.toLowerCase() === place.address || place.names.includes(where.toLowerCase()); }
  emojiIn({ where, id }, place) {
    const w = where.toLowerCase(), eid = idOfNumber('e', id), e = eid && this.emojis.get(eid);
    if (e && (this.mine(w, place) || w === place.publicHost)) return `<${e.animated ? 'a' : ''}:${e.name}:${e.eid}>`;
    // (one of Nookara's or of another server here, as emojiOut writes them)
    const far = eid && w === place.publicHost && db.get('SELECT name, animated FROM emojis WHERE eid = ?', eid);
    if (far) return `<${far.animated ? 'a' : ''}:${far.name}:${eid}>`;
    if (eid && w === nookaraHost()) return `<:emoji:${eid}>`;
    const u = assetUrl(where, 'emojis', id);
    return u && `[emoji](${u})`;
  }
  // a link to a channel of this server is a channel mention here
  linkIn(href, place) {
    let u; try { u = new URL(href); } catch { return null; }
    if (!/^(www\.)?originchats\.com$/i.test(u.host)) return null;
    let parts; try { parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
    if (parts.length !== 3 || parts[0] !== 'app' || !this.mine(parts[1], place)) return null;
    const ch = this.snap.channels.find(x => this.channelNames.get(x.id) === parts[2]);
    return ch ? `<#${ch.cid}>` : null;
  }
  // one emoji, as reactions have it: a character, c:<eid>, or one of the spellings above
  reactionOut(emoji, place) { const m = /^c:(e[0-9a-f]{10})$/.exec(str(emoji)); return m ? this.emojiOut(m[1], place) : str(emoji); }
  reactionIn(emoji, place) {
    const s = str(emoji).trim(), m = new RegExp(`^(?:${EMOJI.source})$`, 'i').exec(s), ref = m && split(m[1] || m[2] || m[3]);
    if (!ref) return s;
    const e = this.emojiIn(ref, place);
    return e && /^<a?:/.test(e) ? e : s;
  }

  // ---------- messages ----------
  // m: a message as messages.js messageView makes it, me: the users row of who gets it. live: an event (what it doesn't carry stays as it is in their app)
  message(m, me, place, { live = false } = {}) {
    const a = m.author, alias = m.alias;
    const out = { id: String(m.id), user: '', content: '', timestamp: sec(m.created_at), pinned: !!m.pinned };
    if (m.system || !a || !a.id) { // a notice of the server, or a webhook / bridged post: a name and a picture, no account
      const name = m.system || !a ? this.c.name : str(a.username) || 'Webhook', avatar = http(m.system || !a ? this.c.icon_url : a.pfp);
      out.user = name;
      out.webhook = { id: m.system || !a ? 'ember-system' : `ember-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`, name, ...(avatar ? { avatar } : {}) };
    } else {
      out.user = nameOf(a); out.author_id = idOf(a.id);
      if (http(a.pfp)) out.author_pfp = a.pfp;
      if (alias) out.alias = { name: alias.name, ...(http(alias.avatar_url) ? { avatar: alias.avatar_url } : {}) };
    }
    const subject = m.system && Array.isArray(m.body_parts) ? m.body_parts.map(p => (p === null ? (m.subject?.id ? `<@${m.subject.id}>` : 'Someone') : p)).join('') : require('../polls').plain(m);
    out.content = this.textOut(subject, place);
    if (m.sticker) out.content = m.sticker.deleted ? 'A sticker that was deleted' : this.stickers.has(m.sticker.tid) && !place.address.includes('/') ? `<sticker:${place.address}/${numberOf(m.sticker.tid)}>` : m.sticker.url;
    if (m.edited_at) { out.edited = true; out.edited_at = sec(m.edited_at); }
    if (m.reply_to) out.reply_to = { id: String(m.reply_to), ...(m.reply?.author ? { user: nameOf(m.reply.author) } : {}), ...(typeof m.reply?.body === 'string' ? { preview: this.textOut(m.reply.body, place).slice(0, 40) } : {}) };
    if (m.attachments?.length) out.attachments = m.attachments.map(attachmentOut);
    const embeds = (m.embeds || []).map(embedOut).filter(Boolean);
    if (embeds.length || live) out.embeds = embeds;
    if (m.reactions?.length || !live) {
      out.reactions = {};
      for (const r of m.reactions || []) {
        const key = this.reactionOut(r.emoji, place);
        out.reactions[key] = r.user_ids.map((id, i) => nameOf({ principal: id, username: r.users[i] }));
        if (r.count > r.users.length) (out.reaction_counts ||= {})[key] = r.count;
      }
    }
    // "X used /cmd" on a bot's answer: who ran which command (their app shows it above the message), a subcommand named the way
    // slash.js lists it ("tools-ping", not "tools ping"). A private answer is theirs alone
    const i = m.interaction, by = i?.user?.id ? i.user : null;
    if (i?.name && by) out.interaction = { command: String(i.name).replace(/ /g, '-'), username: nameOf(by), user_id: idOf(by.id) };
    if (m.ephemeral) out.ephemeral = true;
    if (m.thinking && !out.content) out.content = `${out.user.replace(/~.*$/, '')} is thinking...`;
    out.pings = this.pings(m, me);
    return out;
  }
  pings(m, me) {
    const body = m.system ? '' : str(m.body), ids = [...new Set([...body.matchAll(/<@!?([^&>\s][^>\s]*)>/g)].map(x => x[1]))].slice(0, 50);
    const named = ids.length ? db.all(`SELECT * FROM users WHERE principal IN (${db.inList(ids)})`, ...ids) : [];
    const own = !!me && m.author?.id === me.principal, held = me ? this.snap.roleIds(me.id) : new Set();
    const reply = m.reply?.author?.id ? m.reply.author : null;
    return {
      users: named.map(nameOf), roles: m.mention_roles || [], replies: reply && reply.id !== m.author?.id ? [nameOf(reply)] : [], everyone: m.mention_everyone === 'everyone', here: m.mention_everyone === 'here',
      you: !!me && !own && !m.system && (ids.includes(me.principal) || reply?.id === me.principal || !!m.mention_everyone || this.snap.roles.some(r => held.has(r.id) && (m.mention_roles || []).includes(r.rid))),
    };
  }
}

// ---------- text helpers ----------
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/g; // (nothing in code is a token)
const outside = (text, f) => text.split(CODE).map((part, i) => (i % 2 ? part : f(part))).join('');
// <emoji:where/id>, where a server with a path has slashes of its own. The two older spellings are still around in old apps
const EMOJI = /<emoji:([^\s<>]{3,300})>|originChats:<emoji>\/\/([^\s<>]{3,300})|originChats:\/\/([^\s<>]{3,300})/gi;
const STICKER = /<sticker:([^\s<>]{1,300})\/([A-Za-z0-9_-]{1,80})>/gi;
const STICKER_ONLY = /^<sticker:([^\s<>]{1,300})\/([A-Za-z0-9_-]{1,80})>$/i;
const LINK = /<(https:\/\/(?:www\.)?originchats\.com\/app\/[^\s<>"']+)>|(?<!\]\()(https:\/\/(?:www\.)?originchats\.com\/app\/[^\s<>"')\]]+)/gi;
function split(v) {
  const m = /^(.+?)(?:\/emojis)?\/([A-Za-z0-9_-]{1,80})$/.exec(str(v));
  return m && { where: m[1], id: m[2] };
}
function assetUrl(where, kind, id) {
  const m = /^([a-z0-9][a-z0-9.-]{0,252}(?::\d{1,5})?)((?:\/[A-Za-z0-9_.-]{1,64}){0,3})$/i.exec(where);
  return m && m[1].includes('.') ? `https://${m[1].toLowerCase()}/${kind}${m[2]}/${id}` : null; // (what their app asks for when the address has a path)
}

// ---------- pictures ----------
// Their app loads pictures through wsrv.nl, which refuses every .cc name, unless they come from a server somebody added there. So this
// homeserver's files and Nookara's pictures go out with the server's own address, and come back as what they are. On the packet's
// JSON, whatever the picture is of. A server with a path in its address doesn't count as one there: nothing is changed then
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PATH = String.raw`\/(?:uploads|assets)\/[^\s"\\<>()]+?`, PICTURE = String.raw`\.(?:png|jpe?g|gif|webp|avif|mp4|webm|mov)(?![\w.-])`;
const nookaraHosts = () => String.raw`(?:(?:cdn|e-[a-z0-9-]{1,40})\.)?${esc(nookaraHost())}`;
function filesOut(json, place) {
  json = json.replaceAll(`"${PROFILE}/`, `"${place.base}/`);
  if (place.address.includes('/')) return json;
  return json.replaceAll(`${new URL(config.publicUrl()).origin}/uploads/`, `${place.base}/uploads/`)
    .replace(new RegExp(`https://(${nookaraHosts()})(${PATH}${PICTURE})`, 'gi'), (all, host, path) => `${place.base}/picture/${host.toLowerCase()}${path}`);
}
function filesIn(json, place) {
  if (place.address.includes('/')) return json;
  return json.replaceAll(`${place.base}/uploads/`, `${new URL(config.publicUrl()).origin}/uploads/`).replace(new RegExp(`${esc(place.base)}/picture/(${nookaraHosts()}${PATH}${PICTURE})`, 'gi'), 'https://$1');
}
// /picture/<host>/<path> -> where that picture is, null when it's none of Nookara's
const pictureAt = path => { const m = new RegExp(`^/picture/(${nookaraHosts()}${PATH}${PICTURE})$`, 'i').exec(path); return m && !m[1].includes('..') ? `https://${m[1]}` : null; };

// ---------- files and embeds ----------
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav',
  m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac', pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip',
};
const ofType = { image: 'image/png', gif: 'image/gif', video: 'video/mp4', audio: 'audio/mpeg' };
const ext = s => /\.([a-z0-9]{1,5})$/i.exec(str(s).split(/[?#]/)[0])?.[1]?.toLowerCase();
const fileId = url => Buffer.from(str(url).split('/uploads/')[1] || str(url)).toString('base64url').slice(0, 300);
function attachmentOut(a) {
  const mime = MIME[ext(a.url)] || MIME[ext(a.name)] || ofType[a.type] || 'application/octet-stream', name = str(a.name) || str(a.url).split(/[?#]/)[0].split('/').pop() || 'attachment';
  return { id: fileId(a.url), name, mime_type: mime, size: a.size || 0, url: a.url, ...(a.width && a.height ? { width: a.width, height: a.height } : {}) };
}
function embedOut(e) {
  if (!e || typeof e !== 'object') return null;
  const pic = v => { const u = http(typeof v === 'string' ? v : v?.url); return u ? { url: u, ...(v.width && v.height ? { width: v.width, height: v.height } : {}) } : undefined; };
  const out = {
    type: 'rich', title: str(e.title) || undefined, description: str(e.description) || undefined, url: http(e.url) || undefined, color: e.color ?? undefined, timestamp: str(e.timestamp) || undefined,
    author: str(e.author?.name) ? { name: e.author.name, url: http(e.author.url) || undefined, icon_url: http(e.author.icon_url) || undefined } : undefined,
    footer: str(e.footer?.text) ? { text: e.footer.text, icon_url: http(e.footer.icon_url) || undefined } : undefined,
    fields: Array.isArray(e.fields) && e.fields.length ? e.fields.map(f => ({ name: str(f?.name), value: str(f?.value), inline: !!f?.inline })) : undefined,
    image: pic(e.image), thumbnail: pic(e.thumbnail), video: pic(e.video),
  };
  return out.title || out.description || out.author || out.footer || out.fields || out.image || out.thumbnail || out.video ? out : null;
}

// a person named without the rest of them (their 2026-12-17 protocol: a user reference)
const refOf = u => ({ id: idOf(u.principal ?? u.id), username: nameOf(u) });

module.exports = { ROTUR, Space, idOf, principalOf, nameOf, refOf, userFrom, homeOf, nookaraHost, sec, http, attachmentOut, filesOut, filesIn, pictureAt };
