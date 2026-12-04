'use strict';
// Signing in with a Rotur account (rotur.dev, the accounts of originChats; PROTOCOL §4a "rotur"). Rotur is no Ember homeserver:
// instead of signing a token (§4b) it vouches for its account with a validator, a proof for one key that anyone may check.
//   1. /login/start/<id> sends the browser to rotur.dev/auth, which asks the person and comes back with a rotur token in the
//      address fragment. A fragment is never sent, so this server never sees that token
//   2. the page it comes back to (its only script is JS below) has rotur make a validator for the key this sign-in was given,
//      ends the token and posts the validator here
//   3. check() asks rotur whose it is. They become a user of kind 'remote', "<rotur id>@rotur.dev", like any remote account
// Everything that stops a remote account stops these too: bans, deny lists, a server's own rules, the limits (federation/).
const config = require('./config');
const safe = require('./safe-http');
const R = require('./federation/rules');
const page = require('./login-page');
const branding = require('./branding');
const { clean } = require('./util');

const DOMAIN = 'rotur.dev';
let SITE = 'https://rotur.dev', API = 'https://api.rotur.dev/v3'; // (tests: their own)

const is = domain => domain === DOMAIN;
const method = () => config.get().accounts.login_methods.find(m => m.kind === 'rotur' && m.enabled) || null;
// Rotur accounts come in through the login method or through originChats' own app (originchats/, PROTOCOL §21) and nothing else:
// while one of them is on, whatever remote_accounts says about Ember homeservers, unless its list blocks rotur.dev by name
function allowed() {
  const r = config.get().accounts.remote_accounts;
  return config.mode() === 'local' && (!!method() || config.get().originchats.enabled) && !(r.mode === 'blocklist' && R.domainMatches(r.list, DOMAIN));
}

// The key a validator is made for names this server and one sign-in. It has the shape originChats uses, the one rotur holds a
// parent's list of allowed chat servers against. state: 32 characters (login-providers.js), made for this sign-in only
const hostHere = () => new URL(config.publicUrl()).host;
const keyFor = state => `originChats-${hostHere()}-${state}`;

// ---------- the two pages ----------
const JS = `'use strict';
(function () {
  var go = document.getElementById('rotur-go');
  if (go) { // on the way there. rotur.dev hands its answer to the window that opened this one, if there is one: that is Ember, not us
    try { window.opener = null; } catch (e) { /* none */ }
    location.replace(go.href);
    return;
  }
  var form = document.getElementById('rotur-back');
  if (!form) return;
  var q = new URLSearchParams(location.hash.slice(1)), token = q.get('rotur_token');
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* fine */ }
  var set = function (k, v) { form.elements[k].value = v; };
  var post = function (path, body) {
    return fetch(form.dataset.api + path, { method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  };
  if (!token || q.get('state') !== form.elements.state.value) { set('error', q.get('rotur_error') || 'failed'); form.submit(); return; }
  post('/validators', { key: form.dataset.key }).then(function (r) { return r.json(); }).then(function (d) {
    if (d && typeof d.validator === 'string') set('validator', d.validator); else set('error', String((d && d.code) || 'failed'));
  }).catch(function () { set('error', 'failed'); }).then(function () {
    return post('/tokens/self/revoke', {}).catch(function () { /* it ends by itself */ });
  }).then(function () { form.submit(); });
})();
`;
branding.registerScript('rotur', JS);

const csp = formTo => branding.csp({ formTo, script: "'self'", connect: new URL(API).origin });
const withScript = (html, inner) => html.replace('</div>\n</main>', `${inner}</div>\n</main>${branding.scriptTag('rotur')}`);
const NOSCRIPT = '<noscript><p class="msg bad">This way to sign in needs JavaScript. Turn it on for this page and try again.</p></noscript>';

// step 1: on to rotur.dev. back: the address it returns to
function startPage(state, back) {
  const u = new URL('/auth', SITE);
  for (const [k, v] of Object.entries({ return_to: back, requires: 'validators:generate', state, response_mode: 'fragment' })) u.searchParams.set(k, v);
  return { csp: csp(null), html: withScript(page.messagePage({ title: 'Going to Rotur', text: 'You sign in on rotur.dev and come straight back.' }), `<a class="btn primary" id="rotur-go" href="${page.esc(u.href)}">Continue</a>${NOSCRIPT}`) };
}
// step 2: back with the token. formTo: the client the sign-in ends at
function backPage({ id, state, csrf, formTo }) {
  const fields = { csrf, state, validator: '', error: '' };
  const form = `<form id="rotur-back" method="post" action="/login/callback/${encodeURIComponent(id)}" data-api="${page.esc(API)}" data-key="${page.esc(keyFor(state))}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${page.esc(v)}">`).join('')}</form>${NOSCRIPT}`;
  return { csp: csp(formTo), html: withScript(page.messagePage({ title: 'Signing you in', text: 'One moment.' }), form) };
}

// ---------- asking rotur ----------
const fail = (code, why) => Object.assign(new Error(code), { login: code, why });
const REFUSED = { account_blocked: 'rotur_blocked', parental_block: 'rotur_parental' };
// what its script could not get -> the page's message
const errorOf = code => (code === 'access_denied' ? 'provider_denied' : REFUSED[code] || 'provider_failed');

const picture = v => { try { const u = new URL(v); return u.protocol === 'https:' && (u.hostname === DOMAIN || u.hostname.endsWith('.' + DOMAIN)) && u.href.length <= 500 ? u.href : null; } catch { return null; } };
// what anyone can read about an account. null when rotur does not say
async function publicProfile(id) {
  let r; try { r = await safe.request('GET', `${API}/users/${encodeURIComponent(id)}`, { timeout: 8000 }); } catch { return null; }
  const d = r.status === 200 ? r.json() : null;
  if (!d || typeof d !== 'object' || d.id !== id || typeof d.username !== 'string') return null;
  const line = (v, n) => (typeof v === 'string' ? clean(v, n) : '') || null;
  return { username: d.username, name: line(d.display_name, 64), picture: picture(d.pfp), banner: picture(d.banner), bio: typeof d.bio === 'string' ? d.bio.slice(0, 300) : null, pronouns: line(d.pronouns, 40) };
}
// a validator made for this sign-in -> what upsertUser (federation/remote.js) takes. Throws { login }
// origin: only one made by a page of this server counts
const check = (state, validator) => verify(validator, { key: keyFor(state), origin: new URL(config.publicUrl()).origin });
// the same for a key this server gave originChats' app (originchats/conn.js), which makes its validators on its own page
const checkKey = (key, validator) => verify(validator, { key });
async function verify(validator, about) {
  if (typeof validator !== 'string' || !/^[A-Za-z0-9._:-]{1,64},[a-f0-9]{16,128}$/.test(validator)) throw fail('provider_failed', 'malformed validator');
  const q = new URLSearchParams({ ...about, v: validator });
  let r; try { r = await safe.request('GET', `${API}/validators/verify?${q}`); } catch (e) { throw fail('provider_failed', e.message); }
  const d = r.status === 200 ? r.json() : null;
  if (d?.valid !== true) throw fail(REFUSED[d?.code] || 'provider_failed', `verify ${r.status} ${d?.code || ''}`);
  if (typeof d.id !== 'string' || d.id !== validator.split(',')[0] || !R.parseSub(`${d.id}@${DOMAIN}`) || typeof d.username !== 'string') throw fail('provider_failed', 'verify answered no account');
  const p = await publicProfile(d.id);
  return { sub: `${d.id}@${DOMAIN}`, preferred_username: d.username, name: p?.name || d.username, picture: p?.picture || null };
}

const _test = { urls(site, api) { SITE = site; API = api; } };
module.exports = { DOMAIN, is, method, allowed, keyFor, startPage, backPage, errorOf, publicProfile, check, checkKey, _test };
