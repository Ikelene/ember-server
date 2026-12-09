'use strict';
// Bot REST: making channels, channels a bot draws (PROTOCOL §18.13) and who reacted to a message. Registered by botapi.js.
const db = require('../db');
const C = require('../communities');
const M = require('../messages');
const B = require('../bots');
const auth = require('../auth');
const P = require('../plugins/plugins');
const BC = require('../plugins/botchan');
const { P: PERM } = require('../perms');
const { err } = require('../util');

const VIEW_JSON_MAX = 48 * 1024;

function register({ get, post, put, del, guild, channel }) {
  // POST /guilds/:gid/channels { name, type: 0 | "text" | "dynamic", topic?, category?, parent_id?, position?, locked? }, needs Manage channels.
  // parent_id = another channel's id: the new one goes in its category (Ember's categories are names; `category` says one outright)
  post('/guilds/:gid/channels', (req, bot) => {
    const { c, snap } = guild(bot, req.params.gid), b = req.body && typeof req.body === 'object' ? req.body : {};
    if (!snap.can(bot.id, PERM.MANAGE_CHANNELS)) throw err('not_allowed', 403);
    const kind = b.type === 0 || b.type === '0' || b.type === 'text' || b.type === undefined ? 'text' : b.type === 'dynamic' ? 'dynamic' : null;
    if (!kind) throw err('invalid_form_body', 400, { message: 'type must be 0 (text) or "dynamic"' });
    if (kind === 'dynamic' && BC.countOf(bot, c.id) >= BC.MAX_PER_BOT) throw err('too_many_channels');
    let category = typeof b.category === 'string' ? b.category : undefined;
    if (b.parent_id != null && category === undefined) {
      const p = /^\d{1,15}$/.test(String(b.parent_id)) && snap.channels.find(x => x.id === Number(b.parent_id));
      if (!p) throw err('channel_not_found', 404);
      category = p.category;
    }
    const made = C.createChannel(c.sid, bot, {
      name: b.name, topic: b.topic, category, locked: !!b.locked, icon: b.icon, type: kind,
      ...(kind === 'dynamic' ? { config: { bot: true } } : {}),
    });
    if (b.position !== undefined && Number.isFinite(Number(b.position))) C.updateChannel(made.cid, bot, { position: Number(b.position) });
    const s2 = C.snapOf(c), ch = s2.byCid(made.cid);
    return { __status: 201, body: { ...B.channelObj(ch, c, s2), cid: ch.cid, ember_type: ch.type } };
  });

  // the view of a channel this bot draws. PUT { view } (PROTOCOL §18.3) -> { rev }; with `user` (a user id or principal) it is
  // that person's own view instead (view: null takes it away). GET -> { view, rev, state, mode, access }
  put('/channels/:cid/view', (req, bot) => {
    const { ch } = BC.owned(bot, req.params.cid), b = req.body && typeof req.body === 'object' ? req.body : {};
    if (b.view !== null && (typeof b.view !== 'object' || Array.isArray(b.view))) throw err('invalid_form_body', 400, { message: 'view must be an object' });
    if (b.view && JSON.stringify(b.view).length > VIEW_JSON_MAX) throw err('invalid_form_body', 400, { message: 'view is over 48 KB' });
    if (b.user !== undefined) {
      const u = /^\d{1,15}$/.test(String(b.user)) ? auth.userById(Number(b.user)) : auth.userByPrincipal(String(b.user));
      P.setPersonal(bot.principal, ch.cid, u, b.view);
      return { ok: true };
    }
    if (b.view === null || b.view === undefined) throw err('invalid_form_body', 400, { message: 'view is required' });
    return { rev: P.setView(bot.principal, ch.cid, b.view) };
  });
  get('/channels/:cid/view', (req, bot) => {
    const { ch } = BC.owned(bot, req.params.cid), v = P.viewRow(ch), cfg = P.cfgOf(ch);
    return { view: v?.view || null, rev: v?.rev || 0, state: cfg.state || {}, mode: cfg.mode, access: cfg.access, readonly: !!cfg.readonly };
  });
  // the channel's own small store (8 KB), kept with the channel
  put('/channels/:cid/state', (req, bot) => { const { ch } = BC.owned(bot, req.params.cid); P.setState(bot.principal, ch.cid, req.body?.state); return { ok: true }; });
  // DELETE: a channel this bot draws, or one it can manage (Manage channels), like Discord's
  del('/channels/:cid', (req, bot) => {
    const row = /^\d{1,15}$/.test(req.params.cid) ? db.get('SELECT cid FROM channels WHERE id = ?', Number(req.params.cid)) : null;
    if (!row) throw err('channel_not_found', 404);
    const ch = db.get('SELECT * FROM channels WHERE cid = ?', row.cid);
    if (ch.type === 'dynamic' && P.cfgOf(ch).bot === bot.id) { // (its own: no visibility rules in the way)
      const c = db.get('SELECT * FROM communities WHERE id = ?', ch.community_id), snap = C.snapOf(c);
      if (!snap.isMember(bot.id)) throw err('not_a_member', 403);
      db.run('DELETE FROM channels WHERE id = ?', ch.id);
      C.channelsChanged(c);
      return;
    }
    channel(bot, req.params.cid); // (not a member -> 403, can't see it -> 404)
    C.deleteChannel(row.cid, bot);
  });

  // who reacted: GET .../reactions/:emoji?limit=<1-100>&after=<user id>, users in the order they reacted. :emoji = the character,
  // name:eid or c:eid for a custom one
  get('/channels/:cid/messages/:mid/reactions/:emoji', (req, bot) => {
    const ctx = channel(bot, req.params.cid);
    if (!ctx.snap.chCan(ctx.ch, bot.id, PERM.READ_HISTORY)) throw err('missing_access', 403);
    const r = /^\d{1,15}$/.test(req.params.mid) && db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', Number(req.params.mid), ctx.ch.id);
    if (!r) throw err('message_not_found', 404);
    let raw = req.params.emoji;
    try { raw = decodeURIComponent(raw); } catch { /* as sent */ }
    const eid = /^(?:c:)?(e[0-9a-f]{10})$/.exec(raw)?.[1] || /^<a?:\w{1,32}:(e[0-9a-f]{10})>$/.exec(raw)?.[1] || /^\w{1,32}:(e[0-9a-f]{10})$/.exec(raw)?.[1];
    if (raw === '⭐️') raw = '⭐';
    const rows = db.all('SELECT r.emoji, u.* FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.message_id = ? ORDER BY r.created_at, r.rowid', r.id)
      .filter(x => (eid ? new RegExp(`(^|:)${eid}>?$`).test(x.emoji) : x.emoji === raw));
    if (!rows.length && !eid && !/\S/.test(raw)) throw err('unknown_emoji', 404);
    const seen = new Set(), users = [];
    for (const x of rows) if (!seen.has(x.id)) { seen.add(x.id); users.push(x); }
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit) || 25), 1), 100), after = Number(req.query.after) || 0;
    const from = after ? users.findIndex(u => u.id === after) + 1 : 0;
    return users.slice(from, from + limit).map(u => B.userObj(u));
  });
}

module.exports = { register };
