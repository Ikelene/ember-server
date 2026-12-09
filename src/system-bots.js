'use strict';
// System bots (PROTOCOL §14.4): one per server, made by someone with Manage server. It is not a member (no members row, nothing in the
// member list, never pingable) and not a user of its own: it only registers and answers that server's slash commands, and everything
// it posts shows as the server (its name and icon, a SERVER tag). A bots row with system_sid set; its permissions are exactly the
// server permission bits in system_perms (no roles; the channel overwrites for @everyone still apply, communities.js Snap).
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const C = require('./communities');
const { P, ALL_PERMS, bitsFrom } = require('./perms');
const { err, sha256, now, b64url } = require('./util');

const B = () => require('./bots');
const DEFAULT_PERMS = P.SEND | P.EMBED_LINKS | P.MANAGE_CHANNELS; // (viewing the channels is implied, like for every member)
const SERVER_MASK = ALL_PERMS & ~P.ADMIN;
const audit = (...a) => require('./audit').record(...a);

const rowOf = c => db.get('SELECT b.*, u.principal FROM bots b JOIN users u ON u.id = b.user_id WHERE b.system_sid = ?', c.id);
const isSystem = userId => !!db.get('SELECT 1 FROM bots WHERE user_id = ? AND system_sid IS NOT NULL', Number(userId));
const view = r => (r ? { id: r.principal, created_at: r.created_at, permissions: String(r.system_perms), online: B().isOnline(r.user_id) } : null);
const manager = (sid, me) => {
  const { c, snap } = C.memberCommunity(sid, me);
  if (!snap.can(me.id, P.MANAGE_SERVER)) throw err('not_allowed', 403);
  return { c, snap };
};
// what a manager asks for -> bits: a bit string / number / list of permission names. No Administrator, nothing the manager does not hold
function wanted(snap, me, v) {
  const bits = bitsFrom(v);
  if (bits === null) throw err('invalid_permissions', 400);
  if (bits & P.ADMIN) throw err('invalid_permissions', 400, { message: 'A system bot cannot have Administrator' });
  return (bits & SERVER_MASK) & snap.perms(me.id);
}
const newToken = userId => `${b64url(String(userId))}.${b64url(crypto.randomBytes(30))}`;

function get(sid, me) { const { c } = manager(sid, me); return { system_bot: view(rowOf(c)) }; }
// creates it, or (when there is one) makes a new token and ends the old one
function create(sid, me, body = {}) {
  const { c, snap } = manager(sid, me);
  let r = rowOf(c), token;
  if (r) {
    token = newToken(r.user_id);
    db.run('UPDATE bots SET token_hash = ? WHERE user_id = ?', sha256(token), r.user_id);
    db.run('DELETE FROM bot_tokens WHERE user_id = ?', r.user_id);
    B().closeGatewaysOf(r.user_id, 4004, 'token reset');
    audit(c, me, 'system_bot_token', { target: { kind: 'bot', id: r.principal, name: c.name } });
  } else {
    const perms = body.permissions === undefined ? DEFAULT_PERMS : wanted(snap, me, body.permissions);
    db.tx(() => {
      const u = db.run("INSERT INTO users (principal, kind, username, display_name, username_lc, created_at) VALUES ('pending', 'bot', ?, ?, ?, ?)", c.name.slice(0, 64), c.name.slice(0, 64), c.name.toLowerCase().slice(0, 64), now());
      const id = Number(u.lastInsertRowid);
      db.run('UPDATE users SET principal = ? WHERE id = ?', 'b:' + id, id);
      token = newToken(id);
      db.run('INSERT INTO bots (user_id, owner_id, token_hash, description, public, created_at, system_sid, system_perms) VALUES (?, ?, ?, ?, 0, ?, ?, ?)', id, me.id, sha256(token), '', now(), c.id, perms);
    });
    r = rowOf(c);
    audit(c, me, 'system_bot_create', { target: { kind: 'bot', id: r.principal, name: c.name }, details: { permissions: r.system_perms } });
  }
  return { system_bot: view(rowOf(c)), token };
}
function update(sid, me, body = {}) {
  const { c, snap } = manager(sid, me);
  const r = rowOf(c);
  if (!r) throw err('system_bot_not_found', 404);
  if (body.permissions !== undefined) {
    // bits the manager cannot grant stay as they were (like editing a role)
    const bits = bitsFrom(body.permissions);
    if (bits === null || (bits & P.ADMIN)) throw err('invalid_permissions', 400, bits === null ? undefined : { message: 'A system bot cannot have Administrator' });
    const mine = snap.perms(me.id), next = ((bits & SERVER_MASK & mine) | (Number(r.system_perms) & ~mine)) & SERVER_MASK;
    db.run('UPDATE bots SET system_perms = ? WHERE user_id = ?', next, r.user_id);
    audit(c, me, 'system_bot_update', { target: { kind: 'bot', id: r.principal, name: c.name }, details: { permissions: next, before: Number(r.system_perms) } });
    try { require('./gateway').emit(c.id, { type: 'chat_commands_update', server: c.sid }); } catch { /* not running */ }
  }
  return { system_bot: view(rowOf(c)) };
}
function remove(sid, me) {
  const { c } = manager(sid, me);
  const r = rowOf(c);
  if (!r) throw err('system_bot_not_found', 404);
  audit(c, me, 'system_bot_delete', { target: { kind: 'bot', id: r.principal, name: c.name } });
  drop(r);
}
// its gateway, its commands, its account
function drop(r) {
  B().closeGatewaysOf(r.user_id, 4004, 'deleted');
  const ids = db.all('SELECT id FROM bot_commands WHERE bot_id = ?', r.user_id).map(x => x.id);
  db.run('DELETE FROM bot_command_perms WHERE bot_id = ?', r.user_id);
  db.run('DELETE FROM bot_commands WHERE bot_id = ?', r.user_id);
  db.run("DELETE FROM users WHERE id = ? AND kind = 'bot'", r.user_id);
  const c = db.get('SELECT * FROM communities WHERE id = ?', r.system_sid);
  if (c && ids.length) require('./commands').pingCommunity(c.id);
}
// the server is going away: the bot's account must go with it (its bots row follows the community on its own)
function purge(c) { const r = rowOf(c); if (r) drop(r); }
// the server's name or icon changed: open clients redraw the name and picture on its messages
function identityChanged(c) {
  const r = rowOf(c);
  if (r) require('./gateway').emit(c.id, { type: 'chat_identity_update', user: auth.userView(auth.userById(r.user_id)), previous_username: r.principal });
}
// the community a system bot belongs to (null for anyone else)
const communityOf = userId => { const r = db.get('SELECT system_sid FROM bots WHERE user_id = ? AND system_sid IS NOT NULL', Number(userId)); return r ? db.get('SELECT * FROM communities WHERE id = ?', r.system_sid) : null; };

module.exports = { rowOf, isSystem, view, get, create, update, remove, purge, identityChanged, communityOf, newToken, DEFAULT_PERMS };

function register(app) {
  const v1 = p => '/api/v1' + p;
  app.get(v1('/servers/:sid/system-bot'), req => get(req.params.sid, req.user));
  app.post(v1('/servers/:sid/system-bot'), req => create(req.params.sid, req.user, req.body || {}));
  app.patch(v1('/servers/:sid/system-bot'), req => update(req.params.sid, req.user, req.body || {}));
  app.delete(v1('/servers/:sid/system-bot'), req => { remove(req.params.sid, req.user); });
}
module.exports.register = register;
