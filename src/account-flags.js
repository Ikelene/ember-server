'use strict';
// Warning flags on accounts (PROTOCOL §4c.8). A homeserver's admins can mark any account, of this homeserver or another one,
// as a likely spammer, scammer or impersonator (or a label of their own). People see the flag on the account's profile and
// a warning in a DM with it; nothing else changes for the account (it is a warning, not a ban).
//
// Whose flags someone sees, and nobody else's:
//   - their own homeserver's (this one, for the accounts that sign in here), about any account anywhere;
//   - the account's own homeserver's, about its own account: the s2s profile carries it as `home_flag`, so an account of
//     another homeserver shows what its home said about it ("Flagged by <domain>"). A homeserver cannot flag accounts of
//     other homeservers for anyone but its own people.
// The flagged account never sees its own flag, bots never see flags, and people see which homeserver set one, not which admin.
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const { err, now, clean } = require('./util');
const R = require('./federation/rules');
const people = () => require('./social/people');
const gateway = () => require('./gateway');

const TYPES = { spam: 'Spam', scam: 'Potential scammer', impersonation: 'Impersonating someone', custom: null };
const MAX_LABEL = 40, MAX_REASON = 300;
const own = () => config.domain();

// ---------- the flags this homeserver set (a small table: kept in memory) ----------
let cache = null;
const rows = () => { if (!cache) cache = new Map(db.all('SELECT * FROM account_flags').map(r => [r.account_id, r])); return cache; };
const reset = () => { cache = null; };
const labelOf = r => (r.type === 'custom' ? r.label || 'Flagged' : TYPES[r.type] || 'Flagged');

// "l:5", "l:5@Own.Domain", "l:5@other.example" -> "l:5@own.domain" | null
function normalize(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  if (!text.includes('@')) text += '@' + own();
  const at = text.lastIndexOf('@');
  const who = R.parseSub(text.slice(0, at) + '@' + text.slice(at + 1).toLowerCase());
  return who ? `${who.id}@${who.domain}` : null;
}
const isLocal = id => id.slice(id.lastIndexOf('@') + 1) === own();

// what people are shown: { type, label, reason, set_at, source: 'homeserver' (this one) | 'home' (the account's own), domain }
const publicOf = (r, source, domain) => ({ type: r.type, label: labelOf(r), reason: r.reason || '', set_at: r.set_at, source, domain });
// what this homeserver says about its own account to the others (the s2s profile): no source, no admin
const homeOf = id => { const r = rows().get(id); return r ? { type: r.type, label: labelOf(r), reason: r.reason || '', set_at: r.set_at } : null; };
// another homeserver's `home_flag`, cut down to what we know
function cleanHome(o) {
  if (!o || typeof o !== 'object' || !Object.hasOwn(TYPES, o.type)) return null;
  const label = o.type === 'custom' ? clean(o.label, MAX_LABEL) || 'Flagged' : TYPES[o.type];
  return { type: o.type, label, reason: typeof o.reason === 'string' ? clean(o.reason, MAX_REASON) : '', set_at: Number.isFinite(o.set_at) ? o.set_at : null };
}

// may this viewer see flags at all, and are they one of this homeserver's people (signed in here with their own account)?
const ofHere = v => !!v && v.kind !== 'remote' && v.kind !== 'bot';
// the flag `viewer` (user row) sees on the account `rawId`, or null
function flagFor(rawId, viewer) {
  const id = normalize(rawId);
  if (!id || !viewer || viewer.kind === 'bot' || people().fullId(viewer) === id) return null;
  const here = ofHere(viewer), local = isLocal(id);
  const r = rows().get(id);
  if (r && (here || local)) {
    const f = publicOf(r, local ? 'home' : 'homeserver', own());
    if (auth.isAdmin(viewer)) { f.set_by = auth.userView(auth.userById(r.set_by)); f.own = true; }
    return f;
  }
  if (local || !here) return null;
  // what the account's own homeserver said about it (its profile, kept for ten minutes; an old one is fetched again)
  const hit = people().cached('profile', id);
  if (!hit) return null;
  if (now() - hit.at >= people().CACHE_TTL) people().refreshLater([id]);
  const home = cleanHome(hit.body?.home_flag);
  return home ? { ...home, source: 'home', domain: id.slice(id.lastIndexOf('@') + 1) } : null;
}
// short forms of accounts ({ id, ... }) with the flag the viewer sees on each
const decorate = (list, viewer) => (Array.isArray(list) ? list.map(m => { const f = m && flagFor(m.id, viewer); return f ? { ...m, flag: f } : m; }) : list);

// ---------- the homeserver's own audit log ----------
const ACTIONS = ['account_flag_set', 'account_flag_clear'];
function record(actor, action, { target = null, details = null } = {}) {
  try {
    db.run('INSERT INTO homeserver_audit (actor_id, action, target_kind, target_id, target_name, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      actor?.id ?? null, action, target?.kind || null, target?.id != null ? String(target.id).slice(0, 320) : null, target?.name != null ? String(target.name).slice(0, 120) : null,
      details ? JSON.stringify(details).slice(0, 4000) : null, now());
  } catch (e) { console.error('[audit] homeserver', action, e.message); }
}
function auditList({ action, before, limit } = {}) {
  let where = '1 = 1';
  const params = [];
  if (action && action !== 'all') { where += ' AND action = ?'; params.push(String(action)); }
  if (before && /^\d{1,15}$/.test(String(before))) { where += ' AND id < ?'; params.push(Number(before)); }
  const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  const list = db.all(`SELECT * FROM homeserver_audit WHERE ${where} ORDER BY id DESC LIMIT ${n}`, ...params);
  const json = s => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  return {
    entries: list.map(r => ({ id: String(r.id), action: r.action, actor: auth.userView(auth.userById(r.actor_id)), target: r.target_kind ? { kind: r.target_kind, id: r.target_id, name: r.target_name } : null, details: json(r.details), created_at: r.created_at })),
    has_more: list.length === n, actions: ACTIONS,
  };
}

// ---------- admins ----------
// the account named, as it is known here -> { id, snippet }. An account of another homeserver is asked for there; one we
// already know (it signed in here, or is cached) may be flagged while its homeserver does not answer
async function target(raw) {
  const id = normalize(raw);
  if (!id) throw err('user_not_found', 404);
  if (isLocal(id)) {
    const u = auth.userByPrincipal(id.slice(0, id.lastIndexOf('@')));
    if (!u) throw err('user_not_found', 404);
    return { id, user: u, snippet: people().snippetOf(u) };
  }
  try { return { id, user: auth.userByPrincipal(id), snippet: await people().findById(id) }; } catch (e) {
    const u = auth.userByPrincipal(id), hit = people().cached('user', id);
    if (e.status === 404 || (!u && !hit)) throw e.status === 404 ? e : err('user_not_found', 404);
    return { id, user: u, snippet: people().snippet(id) };
  }
}
const adminView = r => ({ account: people().snippet(r.account_id), type: r.type, label: labelOf(r), custom_label: r.type === 'custom' ? r.label : null, reason: r.reason || '', set_by: auth.userView(auth.userById(r.set_by)), set_at: r.set_at });
const list = () => ({ flags: db.all('SELECT * FROM account_flags ORDER BY set_at DESC').map(adminView), types: TYPES });
async function get(raw) { const t = await target(raw); const r = rows().get(t.id); return { account: t.snippet, flag: r ? adminView(r) : null, types: TYPES }; }

// every connected client hears the flag as it sees it (the flagged account does not)
function announce(id) {
  gateway().broadcastAll(null, user => {
    if (people().fullId(user) === id) return null;
    if (!ofHere(user) && !(isLocal(id) && user.kind !== 'bot')) return null;
    return { type: 'account_flag_update', account: id, flag: flagFor(id, user) };
  });
}

// PUT /api/v2/homeserver/flags/:id { type, label?, reason? }
async function set(me, raw, body = {}) {
  const t = await target(raw);
  if (t.id === people().fullId(me)) throw err('cannot_flag_yourself', 400);
  if (t.user && isLocal(t.id) && auth.isAdmin(t.user)) throw err('cannot_flag_admin', 403);
  const type = String(body.type || '');
  if (!Object.hasOwn(TYPES, type)) throw err('invalid_flag_type', 400, { types: Object.keys(TYPES) });
  const label = type === 'custom' ? clean(body.label, MAX_LABEL) : null;
  if (type === 'custom' && !label) throw err('label_required', 400, { max: MAX_LABEL });
  if (body.reason != null && typeof body.reason !== 'string') throw err('invalid_reason', 400);
  const reason = clean(body.reason, MAX_REASON);
  const before = rows().get(t.id);
  db.run(`INSERT INTO account_flags (account_id, type, label, reason, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET type = excluded.type, label = excluded.label, reason = excluded.reason, set_by = excluded.set_by, set_at = excluded.set_at`,
  t.id, type, label, reason, me.id, now());
  reset();
  record(me, 'account_flag_set', { target: { kind: 'user', id: t.id, name: t.snippet.display_name }, details: { type, label, reason, ...(before ? { previous: { type: before.type, label: before.label, reason: before.reason } } : {}) } });
  announce(t.id);
  return { account: t.snippet, flag: adminView(rows().get(t.id)) };
}
// DELETE /api/v2/homeserver/flags/:id
function clear(me, raw) {
  const id = normalize(raw);
  const before = id ? rows().get(id) : null;
  if (!before) throw err('not_flagged', 404);
  db.run('DELETE FROM account_flags WHERE account_id = ?', id);
  reset();
  record(me, 'account_flag_clear', { target: { kind: 'user', id, name: people().snippet(id).display_name }, details: { previous: { type: before.type, label: before.label, reason: before.reason } } });
  announce(id);
  return { ok: true };
}

function register(app) {
  app.get('/api/v2/homeserver/flags', { admin: true }, () => list());
  app.get('/api/v2/homeserver/flags/:id', { admin: true }, req => get(req.params.id));
  app.put('/api/v2/homeserver/flags/:id', { admin: true }, req => set(req.user, req.params.id, req.body || {}));
  app.delete('/api/v2/homeserver/flags/:id', { admin: true }, req => clear(req.user, req.params.id));
  app.get('/api/v2/homeserver/audit', { admin: true }, req => auditList(req.query || {}));
}

module.exports = { TYPES, register, flagFor, decorate, homeOf, cleanHome, normalize, record, auditList, list, set, clear, _test: { reset } };
