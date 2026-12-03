'use strict';
// Device sign-in (PROTOCOL §4a.1, after RFC 8628): how something that cannot be an OAuth client with a redirect address (a
// Scratch project, a script, a game) signs a person in. It asks for a code, shows it, and opens this homeserver's own page
// (/account/device); there the person signs in and says yes, and the app, which has been asking, gets its tokens. It never
// sees a password. Codes live in memory: a restart only means asking for a new one.
// A session made this way says so (app: { device: true, name }): it chats, but the account itself, its keys and the
// homeserver's settings stay with the account's own clients (http.js, social/e2ee.js).
const crypto = require('crypto');
const config = require('./config');
const auth = require('./auth');
const O = require('./oauth');
const A = require('./account-page');
const page = require('./login-page');
const { err, b64url, sha256, safeEqual, now, clean, limiter } = require('./util');

const { esc } = page;
const CLIENT_ID = 'device', GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const TTL = 15 * 60 * 1000, INTERVAL = 3, MAX_WAITING = 5000;
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'; // (no vowels: no words; nothing that looks like something else)
const CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const startLimit = limiter(60, 10 * 60 * 1000), tokenLimit = limiter(600, 60 * 1000), lookLimit = limiter(30, 10 * 60 * 1000);
const PATH = '/account/device';

const waiting = new Map(); // sha256(device_code) -> { hash, code, name, origin, ip, exp, user, denied, asked, interval }
const byCode = new Map();  // user code -> the same
const oauthErr = (code, description, status = 400) => err(code, status, { error_description: description });
const forget = d => { waiting.delete(d.hash); byCode.delete(d.code); };
function sweep(t = now()) { for (const d of waiting.values()) if (d.exp < t) forget(d); }
setInterval(sweep, 60 * 1000).unref();
const normal = raw => { const s = String(raw || '').toUpperCase().replace(/[^A-Z]/g, ''); return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : ''; };
function newCode() {
  for (;;) {
    let s = '';
    for (let i = 0; i < 8; i++) s += LETTERS[crypto.randomInt(LETTERS.length)];
    s = `${s.slice(0, 4)}-${s.slice(4)}`;
    if (!byCode.has(s)) return s;
  }
}
const hostOf = origin => { try { const u = new URL(origin); return /^https?:$/.test(u.protocol) ? u.host.slice(0, 100) : null; } catch { return null; } };

// POST /api/v2/auth/device { client_name? }
function start(req) {
  if (config.mode() !== 'local') throw err('account_not_hosted_here', 403);
  if (!startLimit.hit(req.ip)) throw oauthErr('rate_limited', 'Too many sign-ins were started from here. Try again in a few minutes.', 429);
  sweep();
  if (waiting.size >= MAX_WAITING) throw err('busy', 503);
  const device = b64url(crypto.randomBytes(32)), code = newCode();
  const name = clean(String(req.body?.client_name ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' '), 48) || 'An app';
  const d = { hash: sha256(device), code, name, origin: hostOf(req.headers.origin), ip: req.ip, exp: now() + TTL, user: null, denied: false, asked: 0, interval: INTERVAL };
  waiting.set(d.hash, d); byCode.set(code, d);
  const uri = config.publicUrl() + PATH;
  return { device_code: device, user_code: code, verification_uri: uri, verification_uri_complete: `${uri}?code=${code}`, expires_in: TTL / 1000, interval: INTERVAL };
}

// POST /api/v2/auth/device/token: the device_code grant (asked every `interval` seconds) and refresh_token
function token(req) {
  if (!tokenLimit.hit(req.ip)) throw oauthErr('rate_limited', 'Too many requests.', 429);
  const b = req.body || {};
  if (b.grant_type === 'refresh_token') return O.refresh(b.refresh_token, CLIENT_ID);
  if (b.grant_type !== GRANT && b.grant_type !== 'device_code') throw oauthErr('unsupported_grant_type', `grant_type must be ${GRANT} or refresh_token.`);
  if (typeof b.device_code !== 'string' || !b.device_code || b.device_code.length > 200) throw oauthErr('invalid_request', 'device_code is required.');
  const d = waiting.get(sha256(b.device_code)), t = now();
  if (!d || d.exp < t) { if (d) forget(d); throw oauthErr('expired_token', 'This sign-in took too long. Start again.'); }
  if (d.denied) { forget(d); throw oauthErr('access_denied', 'The sign-in was refused.', 403); }
  if (!d.user) {
    const soon = d.asked && t - d.asked < d.interval * 1000 - 500;
    d.asked = t;
    if (soon) { d.interval = Math.min(d.interval + 5, 60); throw oauthErr('slow_down', `Ask every ${d.interval} seconds.`); }
    throw oauthErr('authorization_pending', 'Waiting for the person to say yes.');
  }
  forget(d);
  return O.issueTokens(O.usable(d.user), CLIENT_ID, undefined, { device: true, name: d.name }).body;
}

// ---------- the page ----------
const say = (res, title, text, bad = false, status = 200) => page.send(res, status, page.messagePage({ title, text, bad }));
// asking for the code (nobody opened the link with one in it, or it is wrong)
function askPage(error) {
  const h = page.head('Sign in to an app', 'account');
  return `${h.top}
  <h2>Sign in to an app</h2>
  ${error ? `<p class="msg bad" role="alert">${esc(error)}</p>` : '<p class="msg">Type the code the app shows you.</p>'}
  <form method="get" action="${PATH}">
    <label for="c">Code</label><input id="c" type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="XXXX-XXXX" required>
    <button class="btn primary" type="submit">Continue</button>
  </form>${h.bottom}`;
}
function confirmPage(s, d, ip) {
  const h = page.head(`Sign in to ${d.name}`, 'account'), u = auth.userById(s.user.id);
  const hidden = `<input type="hidden" name="csrf" value="${esc(A.csrfOf(s.token))}"><input type="hidden" name="code" value="${esc(d.code)}">`;
  return `${h.top}
  <h2>Sign in to ${esc(d.name)}?</h2>
  <p>${esc(d.name)}${d.origin ? ` (running on ${esc(d.origin)})` : ''} wants to use your account <strong>${esc(u.username)}@${esc(config.domain())}</strong>.</p>
  <p class="sub">It can read and send messages, join servers and voice channels, and change your profile fields as you. It cannot see your password, change how you sign in, or read your encrypted DMs.</p>
  <p class="msg">The app should be showing the code <strong>${esc(d.code)}</strong>.</p>
  <p class="msg bad" role="alert">Only continue if you just started this yourself. If someone sent you this link or code, they would get into your account.${d.ip !== ip ? ' This sign-in was started from a different network than the one you are on now.' : ''}</p>
  <form method="post" action="${PATH}">${hidden}
    <div class="inline"><button class="btn primary" type="submit" name="answer" value="yes">Allow</button><button class="btn" type="submit" name="answer" value="no">Don't allow</button></div>
    <button class="btn" type="submit" name="answer" value="switch">Use another account</button>
  </form>
  <p class="sub">You can end it any time on your account page, under Active sessions.</p>${h.bottom}`;
}
function find(req, s, raw) {
  if (!lookLimit.hit(s.user.id)) return { error: 'Too many tries. Wait a few minutes.' };
  const d = byCode.get(normal(raw));
  if (!d || d.exp < now() || d.user || d.denied) return { error: 'That code is wrong, already used or too old. Start the sign-in again in the app.' };
  return { d };
}
const here = res => { if (config.mode() === 'local') return true; say(res, 'No accounts here', 'This homeserver does not host accounts. Sign in where your account lives.', true, 404); return false; };

function register(app) {
  // an app is on any origin, and these calls carry no cookies
  app.cors('/api/v2/auth/device', () => true);
  app.post('/api/v2/auth/device', { auth: false, form: true }, start);
  app.post('/api/v2/auth/device/token', { auth: false, form: true }, token);

  app.get(PATH, { auth: false }, (req, res) => {
    if (!here(res)) return;
    const code = normal(req.query.code), s = A.session(req);
    if (!s) return A.toLogin(res, { device: CODE.test(code) ? code : 'ask' });
    if (!req.query.code) return page.send(res, 200, askPage());
    const { d, error } = find(req, s, code);
    page.send(res, d ? 200 : 404, d ? confirmPage(s, d, req.ip) : askPage(error));
  });
  app.post(PATH, { auth: false, form: true }, (req, res) => {
    if (!here(res)) return;
    const f = req.body || {}, code = normal(f.code), s = A.session(req);
    if (!s) return A.toLogin(res, { device: CODE.test(code) ? code : 'ask' });
    if (typeof f.csrf !== 'string' || !safeEqual(f.csrf, A.csrfOf(s.token))) return page.send(res, 403, askPage('This page was open for too long. Try again.'));
    if (f.answer === 'switch') { auth.revokeSession(s.token); return A.toLogin(res, { device: CODE.test(code) ? code : 'ask', another: true }); }
    const { d, error } = find(req, s, code);
    if (!d) return page.send(res, 404, askPage(error));
    if (f.answer !== 'yes') { d.denied = true; byCode.delete(d.code); return say(res, 'Not allowed', `${d.name} was not signed in. You can close this window.`); }
    d.user = s.user.id; byCode.delete(d.code);
    say(res, 'Signed in', `${d.name} is signed in as ${s.user.username}@${config.domain()}. You can close this window and go back to it.`);
  });
}
const discovery = () => ({ device_authorization_url: `${config.publicUrl()}/api/v2/auth/device`, device_token_url: `${config.publicUrl()}/api/v2/auth/device/token` });

module.exports = { register, discovery, CODE, _test: { waiting, byCode, startLimit, lookLimit, expire() { for (const d of waiting.values()) d.exp = 0; } } };
