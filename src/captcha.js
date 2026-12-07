'use strict';
// Captchas (PROTOCOL §6.10). A bot asks people to prove they are human: its message carries a captcha (messages.captcha), and
// clients show Cap's full-size widget under it (the box with the check, solved when it is pressed). Everyone in the channel can
// solve one, or only the one person it is for (`user`). A solve is checked with the captcha service (Nookara's Cap by default),
// kept in captcha_solves, and told to the bots there (CAPTCHA_SOLVE). One for a person that runs out unsolved tells them
// CAPTCHA_EXPIRE. messages.captcha_ends is set while one has an end coming, and cleared once it is over.
// The same check guards joining a server that asks for it (Server settings > Joining > join.captcha, communities.joinServer).
const config = require('./config');
const db = require('./db');
const gateway = require('./gateway');
const { P } = require('./perms');
const { err, limiter } = require('./util');

const M = () => require('./messages');
const MIN = 60000, SHORTEST = 1, LONGEST = 7 * 24 * 60; // minutes
const SOLVERS_MAX = 1000;
const solveLimit = limiter(10, 60000);
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

// ---------- the captcha service ----------
// EMBER_CAPTCHA_URL: where the widget's calls go and tokens are checked (<url>/challenge, /redeem, /verify), Nookara's by default.
// EMBER_CAPTCHA_ASSETS: the widget's files (widget.js and its WASM solvers). EMBER_CAPTCHA_VERIFY_URL: only the token check, for a
// homeserver that reaches the service a shorter way than its people do.
const strip = s => String(s || '').trim().replace(/\/+$/, '');
const base = () => strip(process.env.EMBER_CAPTCHA_URL) || `${strip(config.get().nookara_url)}/ember/captcha`;
const service = () => ({
  endpoint: base() + '/',
  assets: (strip(process.env.EMBER_CAPTCHA_ASSETS) || `${strip(config.get().nookara_url)}/cap/assets`) + '/',
});
const verifyUrl = () => strip(process.env.EMBER_CAPTCHA_VERIFY_URL) || base() + '/verify';
const isToken = t => typeof t === 'string' && t.length <= 600 && /^[0-9a-f]{6,64}:[^:\s]+:[^:\s]+$/i.test(t);
let testVerify = null; // (tests)

// a token from the widget -> fine, or throws captcha_required / captcha_failed / captcha_unavailable
async function check(token) {
  if (!token) throw err('captcha_required', 403, { captcha: service() });
  if (testVerify) { if (await testVerify(token)) return; throw err('captcha_failed', 400); }
  if (!isToken(token)) throw err('captcha_failed', 400);
  let res, data;
  try {
    res = await fetch(verifyUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }), signal: AbortSignal.timeout(10000) });
    data = await res.json().catch(() => null);
  } catch (e) {
    console.error('[captcha] the captcha service did not answer:', e.message);
    throw err('captcha_unavailable', 503);
  }
  if (data?.success === true) return;
  if (!data || res.status >= 500) throw err('captcha_unavailable', 503);
  throw err('captcha_failed', 400);
}

// ---------- on a message ----------
// what a bot sends: { user?: principal or numeric id (only they can solve it), duration?: minutes (null = until it is ended) }
// -> what is kept: { user, ends_at, closed_at, outcome }
function clean(raw, snap) {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw err('invalid_captcha', 400, { message: 'captcha must be an object' });
  let user = null;
  if (raw.user !== undefined && raw.user !== null && raw.user !== '') {
    const u = require('./auth').userByPrincipal(String(raw.user)) || (/^\d{1,15}$/.test(String(raw.user)) ? require('./auth').userById(Number(raw.user)) : null);
    if (!u || !snap.isMember(u.id)) throw err('invalid_captcha', 400, { message: 'captcha.user is not a member of this server' });
    if (u.kind === 'bot') throw err('invalid_captcha', 400, { message: 'captcha.user can not be a bot' });
    user = u.principal;
  }
  const dflt = user ? 5 : null; // one for a person runs out after 5 minutes unless it says otherwise
  const mins = raw.duration === undefined ? dflt : raw.duration === null ? null : Math.round(Number(raw.duration));
  if (mins !== null && !(mins >= SHORTEST && mins <= LONGEST)) throw err('invalid_captcha', 400, { message: `captcha.duration is ${SHORTEST} to ${LONGEST} minutes, or null` });
  return { user, ends_at: mins === null ? null : Date.now() + mins * MIN, closed_at: null, outcome: null };
}
const solvedCount = id => db.get('SELECT COUNT(*) AS n FROM captcha_solves WHERE message_id = ?', id).n;
const personOf = p => { const u = p ? require('./auth').userByPrincipal(p) : null; return u ? { id: u.principal, username: u.username, display_name: u.display_name || null } : null; };
// a message row -> what everyone sees. `mine` (did I solve it) is added by forViewer
function view(r) {
  const k = json(r.captcha, null);
  if (!k) return undefined;
  return { user: k.user ? personOf(k.user) || { id: k.user, username: null, display_name: null } : null, ends_at: k.ends_at, closed_at: k.closed_at, outcome: k.outcome, solved: solvedCount(r.id) };
}
const mineOf = (id, uid) => !!db.get('SELECT 1 FROM captcha_solves WHERE message_id = ? AND user_id = ?', Number(id), uid);
function forViewer(msgs, me) { for (const m of msgs) if (m.captcha) m.captcha.mine = mineOf(m.id, me.id); return msgs; }
const store = (id, k) => db.run('UPDATE messages SET captcha = ?, captcha_ends = ? WHERE id = ?', JSON.stringify(k), k.closed_at ? null : k.ends_at, id);

function captchaCtx(id, me) {
  const x = M().messageCtx(id, me), k = json(x.r.captcha, null);
  if (!k) throw err('not_a_captcha', 400);
  return { ...x, k };
}
const event = (x, extra) => ({ type: 'chat_captcha', server: x.c.sid, channel: x.ch.cid, id: String(x.r.id), bot: x.r.user_id, captcha: view(db.get('SELECT id, captcha FROM messages WHERE id = ?', x.r.id)), ...extra });
const isOpen = k => !k.closed_at && !(k.ends_at && k.ends_at <= Date.now());

// someone pressed the check and Cap gave them a token
async function solve(id, me, token) {
  const x = captchaCtx(id, me);
  if (me.kind === 'bot') throw err('not_for_bots', 403);
  if (mineOf(x.r.id, me.id)) return { captcha: { ...view(x.r), mine: true } };
  if (x.k.user && x.k.user !== me.principal) throw err('captcha_not_for_you', 403);
  if (!isOpen(x.k)) throw err('captcha_closed', 409);
  if (!solveLimit.hit(me.id)) throw err('rate_limited', 429);
  await check(token);
  const k = json(db.get('SELECT captcha FROM messages WHERE id = ?', x.r.id)?.captcha, null); // (it may have ended while Cap was asked)
  if (!k || !isOpen(k)) throw err('captcha_closed', 409);
  db.run('INSERT OR IGNORE INTO captcha_solves (message_id, user_id, created_at) VALUES (?, ?, ?)', x.r.id, me.id, Date.now());
  if (k.user) store(x.r.id, { ...k, closed_at: Date.now(), outcome: 'solved' });
  const ev = event(x, { user_id: me.principal, username: me.username, solved: true });
  gateway.emit(x.c.id, ev);
  gateway.pushToUser(me.id, { ...ev, captcha: { ...ev.captcha, mine: true } });
  return { captcha: { ...ev.captcha, mine: true } };
}
function close(x, outcome) {
  const k = { ...x.k, closed_at: Date.now(), outcome };
  if (!db.run('UPDATE messages SET captcha = ?, captcha_ends = NULL WHERE id = ? AND captcha IS NOT NULL', JSON.stringify(k), x.r.id).changes) return;
  gateway.emit(x.c.id, event(x, outcome === 'expired' ? { expired: true, user_id: k.user } : { ended: true }));
}
// its bot (or someone with Manage messages) stops taking solves
function end(id, me) {
  const x = captchaCtx(id, me);
  if (Number(x.r.user_id) !== Number(me.id) && !x.snap.chCan(x.ch, me.id, P.MANAGE_MESSAGES)) throw err('not_allowed', 403);
  if (!x.k.closed_at) close(x, 'ended');
  return { captcha: { ...view(db.get('SELECT id, captcha FROM messages WHERE id = ?', x.r.id)), mine: mineOf(x.r.id, me.id) } };
}
// who solved it (its bot, or Manage messages)
function solvers(id, me) {
  const x = captchaCtx(id, me);
  if (Number(x.r.user_id) !== Number(me.id) && !x.snap.chCan(x.ch, me.id, P.MANAGE_MESSAGES)) throw err('not_allowed', 403);
  const rows = db.all('SELECT u.*, s.created_at AS solved_at FROM captcha_solves s JOIN users u ON u.id = s.user_id WHERE s.message_id = ? ORDER BY s.created_at LIMIT ?', x.r.id, SOLVERS_MAX);
  return { users: rows.map(u => ({ ...M().personView(u, x.snap), solved_at: u.solved_at })) };
}
function sweep() {
  for (const r of db.all('SELECT * FROM messages WHERE captcha_ends IS NOT NULL AND captcha_ends <= ? ORDER BY captcha_ends LIMIT 100', Date.now())) {
    try { close({ r, k: json(r.captcha, {}), ...M().ctxOf(db.get('SELECT * FROM channels WHERE id = ?', r.channel_id)) }, 'expired'); }
    catch (e) { console.error('[captcha]', e.message); db.run('UPDATE messages SET captcha_ends = NULL WHERE id = ?', r.id); }
  }
}
let timer = null;
function start() { clearInterval(timer); timer = setInterval(() => { try { sweep(); } catch (e) { console.error('[captcha]', e.message); } }, 5000); timer.unref(); }
function stop() { clearInterval(timer); timer = null; }

module.exports = { service, check, clean, view, forViewer, store, solve, end, solvers, sweep, start, stop, _test: { verify(fn) { testVerify = fn; } } };
