'use strict';
// Custom profile fields (PROTOCOL §4c.9): keys and values any client can save on its user's profile, kept by the account's own
// homeserver and shown to everyone who can see the profile. Keys follow Matrix's grammar for extended profiles (lower case,
// namespaced by whoever made them up: "cc.example.favourite"), a value is any JSON.
// A Nookara account of this homeserver has its profile at Nookara (social/where.js): its fields are read and written there
// with a signed request, so a client only ever asks its own homeserver.
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const { err, now, limiter } = require('./util');
const where = require('./social/where');
const P = () => require('./social/people');
const s2s = () => require('./social/s2s');

const KEY = /^[a-z][a-z0-9_.-]{0,254}$/;
const MAX_KEYS = 100, MAX_BYTES = 32 * 1024, MAX_DEPTH = 16;
const writeLimit = limiter(60, 60 * 1000), freshLimit = limiter(30, 60 * 1000);
const FRESH_FOR = 15 * 1000; // a copy this young is not asked for again, whatever the client says

const size = (key, json) => Buffer.byteLength(key) + Buffer.byteLength(json);
const tooDeep = (v, left = MAX_DEPTH) => v !== null && typeof v === 'object' && (left === 0 || Object.values(v).some(x => tooDeep(x, left - 1)));
function checkKey(key) { if (typeof key !== 'string' || !KEY.test(key)) throw err('invalid_field_key', 400); return key; }
function encode(value) {
  if (value === undefined) throw err('value_required', 400);
  if (tooDeep(value)) throw err('invalid_field_value', 400, { reason: 'too_deep' });
  return JSON.stringify(value);
}
// what another homeserver says an account's fields are: only what could have been saved here
function cleanFields(o) {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  let bytes = 0, n = 0;
  for (const [k, v] of Object.entries(o)) {
    if (!KEY.test(k) || v === undefined || tooDeep(v)) continue;
    bytes += size(k, JSON.stringify(v));
    if (++n > MAX_KEYS || bytes > MAX_BYTES) break;
    out[k] = v;
  }
  return out;
}

// ---------- the rows of an account kept here ----------
function fieldsOf(userId) {
  const out = {};
  for (const r of db.all('SELECT key, value FROM profile_fields WHERE user_id = ? ORDER BY key', userId)) { try { out[r.key] = JSON.parse(r.value); } catch { /* not a value */ } }
  return out;
}
function save(userId, key, json) {
  db.tx(() => {
    const rows = db.all('SELECT key, value FROM profile_fields WHERE user_id = ? AND key <> ?', userId, key);
    if (rows.length >= MAX_KEYS) throw err('too_many_fields', 400, { max: MAX_KEYS });
    if (rows.reduce((n, r) => n + size(r.key, r.value), size(key, json)) > MAX_BYTES) throw err('profile_too_large', 413, { max_bytes: MAX_BYTES });
    db.run('INSERT INTO profile_fields (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', userId, key, json, now());
    db.run('UPDATE users SET profile_updated_at = ? WHERE id = ?', now(), userId);
  });
}
const drop = (userId, key) => db.run('DELETE FROM profile_fields WHERE user_id = ? AND key = ?', userId, key).changes > 0;
const clear = userId => db.run('DELETE FROM profile_fields WHERE user_id = ?', userId).changes > 0; // (a moderator's reset)

// ---------- the routes ----------
const mine = me => { if (!auth.hostedHere(me)) throw err('local_accounts_only', 400); return me; };
// the place a Nookara account's profile is kept (a signed request to this homeserver's own domain: social/s2s.js)
const elsewhere = (me, method, path, body) => s2s().call(config.domain(), method, path, body);
const ownPath = me => `/profile/${encodeURIComponent(P().fullId(me))}/fields`;

async function getMine(me) {
  mine(me);
  if (where.apiElsewhere(me)) return { fields: cleanFields((await elsewhere(me, 'GET', ownPath(me))).fields) };
  return { fields: fieldsOf(me.id) };
}
async function setMine(me, key, value) {
  mine(me); checkKey(key);
  const json = encode(value);
  if (!writeLimit.hit(me.id)) throw err('rate_limited', 429);
  if (where.apiElsewhere(me)) { await elsewhere(me, 'POST', ownPath(me), { key, value }); copies.delete(P().fullId(me)); }
  else save(me.id, key, json);
  return { key, value };
}
async function deleteMine(me, key) {
  mine(me); checkKey(key);
  if (!writeLimit.hit(me.id)) throw err('rate_limited', 429);
  if (where.apiElsewhere(me)) { await elsewhere(me, 'POST', ownPath(me), { key, remove: true }); copies.delete(P().fullId(me)); }
  else if (!drop(me.id, key)) throw err('field_not_found', 404);
  return { ok: true };
}

// anyone's fields. fresh: ask their homeserver now instead of the copy that is kept for ten minutes
const copies = new Map(); // a Nookara account of this homeserver -> { at, fields }
async function of(me, rawId, fresh) {
  const p = P().mustParse(rawId);
  if (p.local && !where.s2sElsewhere(p.user)) return { id: p.id, fields: fieldsOf(p.user.id) };
  if (p.local) {
    const hit = copies.get(p.id), self = p.user.id === me.id;
    if (hit && now() - hit.at < (fresh ? FRESH_FOR : P().CACHE_TTL) && !self) return { id: p.id, fields: hit.fields };
    const fields = self ? (await getMine(me)).fields : cleanFields((await s2s().call(p.domain, 'GET', '/profile/' + encodeURIComponent(p.id))).fields);
    if (copies.size > 5000) copies.clear();
    if (!self) copies.set(p.id, { at: now(), fields });
    return { id: p.id, fields };
  }
  mine(me); // (other homeservers are only asked for accounts hosted here)
  const hit = P().cached('profile', p.id);
  const again = fresh && (!hit || now() - hit.at > FRESH_FOR) && freshLimit.hit(me.id);
  return { id: p.id, fields: (await P().profile(p.id, { fresh: again })).fields || {} };
}

function register(app) {
  app.get('/api/v2/profile/fields', req => getMine(req.user));
  app.get('/api/v2/profile/fields/:key', async req => one(await getMine(req.user), req.params.key));
  app.put('/api/v2/profile/fields/:key', req => setMine(req.user, req.params.key, req.body?.value));
  app.delete('/api/v2/profile/fields/:key', req => deleteMine(req.user, req.params.key));
  app.get('/api/v2/social/profile/:id/fields', req => of(req.user, req.params.id, req.query.fresh === '1'));
  app.get('/api/v2/social/profile/:id/fields/:key', async req => one(await of(req.user, req.params.id, req.query.fresh === '1'), req.params.key));
}
function one({ fields }, key) {
  checkKey(key);
  if (!Object.hasOwn(fields, key)) throw err('field_not_found', 404);
  return { key, value: fields[key] };
}

module.exports = { KEY, MAX_KEYS, MAX_BYTES, register, fieldsOf, cleanFields, clear, _test: { writeLimit, freshLimit, copies } };