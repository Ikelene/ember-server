'use strict';
// Device sign-in (PROTOCOL §4a.1) and custom profile fields (§4c.9) on one homeserver
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { startServer } = require('../src/index');
const { tmpDir, api } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
for (const k of ['EMBER_OWNER', 'EMBER_MANAGED', 'EMBER_PUBLIC_URL']) delete process.env[k];
const dir = tmpDir(), PW = 'correct horse battery', GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
let inst, base, bob, al;
const D = require('../src/device-login')._test;

function browser() {
  const jar = new Map();
  const call = async (method, url, fields) => {
    const r = await fetch(new URL(url, base), { method, redirect: 'manual', headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, body: fields ? new URLSearchParams(fields).toString() : undefined });
    for (const l of r.headers.getSetCookie()) { const p = l.split(';')[0], i = p.indexOf('='); if (/max-age=0/i.test(l)) jar.delete(p.slice(0, i)); else jar.set(p.slice(0, i), p.slice(i + 1)); }
    return { status: r.status, location: r.headers.get('location'), text: await r.text() };
  };
  return { get: u => call('GET', u), form: (u, f) => call('POST', u, f) };
}
const hidden = html => Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(m => [m[1], m[2].replace(/&amp;/g, '&')]));
const post = async (path, body, headers = {}) => { const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://studio.penguinmod.com', ...headers }, body: JSON.stringify(body) }); return { status: r.status, cors: r.headers.get('access-control-allow-origin'), body: await r.json() }; };
const poll = device_code => post('/api/v2/auth/device/token', { grant_type: GRANT, device_code });
async function login(b, username, location) {
  const p = await b.get(location);
  const done = await b.form('/login', { ...hidden(p.text), username, password: PW });
  assert.equal(done.status, 302, done.text.slice(0, 300));
  return b.get(done.location);
}

test.before(async () => {
  inst = await startServer({ dataDir: dir, port: 0 });
  base = `http://localhost:${inst.port}`;
  const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: PW }); return { ...r.body, a: api(base, r.body.session) }; };
  bob = await reg('bob'); al = await reg('al');
  await bob.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
});
test.after(async () => { await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

let tokens;
test('a project gets a code, the person signs in and allows it, the project gets its tokens', async () => {
  const disc = (await api(base).get('/.well-known/ember')).body.login;
  assert.ok(disc.device_authorization_url.endsWith('/api/v2/auth/device'));
  const s = await post('/api/v2/auth/device', { client_name: 'My <b>game</b>' });
  assert.equal(s.status, 200);
  assert.equal(s.cors, 'https://studio.penguinmod.com');
  assert.match(s.body.user_code, /^[A-Z]{4}-[A-Z]{4}$/);
  assert.equal((await poll(s.body.device_code)).body.error, 'authorization_pending');
  assert.equal((await poll(s.body.device_code)).body.error, 'slow_down');
  const b = browser(), path = `/account/device?code=${s.body.user_code}`;
  const first = await b.get(path);
  assert.equal(first.status, 302);
  const cb = await login(b, 'al', first.location);
  assert.equal(cb.location, path);
  const page = await b.get(path);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('al@') && page.text.includes('studio.penguinmod.com') && page.text.includes(s.body.user_code) && !page.text.includes('<b>game'));
  assert.equal((await b.form('/account/device', { ...hidden(page.text), csrf: 'x', answer: 'yes' })).status, 403);
  assert.equal((await poll(s.body.device_code)).body.error, 'slow_down'); // still nobody said yes
  const ok = await b.form('/account/device', { ...hidden(page.text), answer: 'yes' });
  assert.ok(ok.text.includes('Signed in'));
  const t = await poll(s.body.device_code);
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal(t.body.account.username, 'al');
  tokens = t.body;
  assert.equal((await poll(s.body.device_code)).body.error, 'expired_token'); // once
  assert.equal((await b.get(path)).status, 404);
  assert.ok((await b.get('/account')).text.includes('App: My &lt;b&gt;game'));
});

test('its session chats, but the account and the homeserver stay out of reach, also after a refresh', async () => {
  const check = async tok => {
    const a = api(base, tok);
    assert.equal((await a.get('/api/v1/me')).body.user.username, 'al');
    for (const [m, p] of [['get', '/api/v2/account/logins'], ['get', '/api/v2/homeserver/accounts']]) assert.deepEqual([(await a[m](p)).status, (await a[m](p)).body.error], [403, 'own_clients_only'], p);
    assert.equal((await a.post('/api/v2/account/password', { new_password: 'x'.repeat(12) })).body.error, 'own_clients_only');
  };
  await check(tokens.access_token);
  assert.equal((await post('/api/v2/auth/token', { grant_type: 'refresh_token', client_id: 'ember', refresh_token: tokens.refresh_token })).body.error, 'invalid_grant');
  const r = await post('/api/v2/auth/device/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  assert.equal(r.status, 200);
  await check(r.body.access_token);
  await api(base, r.body.access_token).post('/api/v1/auth/logout');
  assert.equal((await post('/api/v2/auth/device/token', { grant_type: 'refresh_token', refresh_token: r.body.refresh_token })).body.error, 'invalid_grant');
});

test('refusing, changing account, old and wrong codes', async () => {
  const s = (await post('/api/v2/auth/device', {})).body, b = browser(), path = `/account/device?code=${s.user_code}`;
  await login(b, 'al', (await b.get(path)).location);
  const other = await b.form('/account/device', { ...hidden((await b.get(path)).text), answer: 'switch' });
  assert.match(other.location, /prompt=login/);
  assert.equal((await login(b, 'bob', other.location)).location, path);
  const page = await b.get(path);
  assert.ok(page.text.includes('bob@'));
  await b.form('/account/device', { ...hidden(page.text), answer: 'no' });
  assert.deepEqual([(await poll(s.device_code)).body.error, (await poll(s.device_code)).body.error], ['access_denied', 'expired_token']);
  assert.equal((await b.get('/account/device?code=BBBB-BBBB')).status, 404);
  assert.ok((await b.get('/account/device')).text.includes('Type the code'));
  const late = (await post('/api/v2/auth/device', {})).body;
  D.expire();
  assert.equal((await poll(late.device_code)).body.error, 'expired_token');
});

test('custom profile fields: saved, read by others, limited, gone after a reset', async () => {
  const F = '/api/v2/profile/fields', id = encodeURIComponent(al.user.id);
  assert.deepEqual((await al.a.get(F)).body, { fields: {} });
  const value = { a: [1, true, null], t: '<3 & "x"' };
  assert.deepEqual((await al.a.put(`${F}/cc.example.favourite`, { value })).body, { key: 'cc.example.favourite', value });
  assert.equal((await al.a.put(`${F}/constructor`, { value: 1 })).status, 200);
  assert.deepEqual((await bob.a.get(`/api/v2/social/profile/${id}/fields`)).body.fields, { 'cc.example.favourite': value, constructor: 1 });
  assert.deepEqual((await bob.a.get(`/api/v2/social/profile/${id}`)).body.profile.fields['cc.example.favourite'], value);
  assert.equal((await bob.a.get(`/api/v2/social/profile/${id}/fields/cc.example.favourite`)).body.value.t, value.t);
  assert.equal((await bob.a.get(`/api/v2/social/profile/${id}/fields/nope`)).body.error, 'field_not_found');
  for (const k of ['Upper', '1st', 'a b', '__proto__', 'x'.repeat(256)]) assert.equal((await al.a.put(`${F}/${encodeURIComponent(k)}`, { value: 1 })).body.error, 'invalid_field_key', k);
  assert.equal((await al.a.put(`${F}/a`, {})).body.error, 'value_required');
  assert.equal((await al.a.put(`${F}/a`, { value: 'x'.repeat(33000) })).body.error, 'profile_too_large');
  let deep = 1; for (let i = 0; i < 30; i++) deep = [deep];
  assert.equal((await al.a.put(`${F}/a`, { value: deep })).body.error, 'invalid_field_value');
  assert.equal((await al.a.del(`${F}/constructor`)).status, 200);
  assert.equal((await al.a.del(`${F}/constructor`)).body.error, 'field_not_found');
  const PF = require('../src/profile-fields');
  PF._test.writeLimit.reset();
  const db = require('../src/db'), uid = db.get("SELECT id FROM users WHERE username = 'al'").id;
  for (let i = 0; i < 99; i++) db.run('INSERT INTO profile_fields VALUES (?, ?, ?, 0)', uid, 'k' + i, '1');
  assert.equal((await al.a.put(`${F}/more`, { value: 1 })).body.error, 'too_many_fields');
  require('../src/account-profile').reset(require('../src/auth').userById(uid));
  assert.deepEqual((await al.a.get(F)).body.fields, {});
  // what another homeserver says is cut down to what could have been saved here
  assert.deepEqual(PF.cleanFields({ ok: 1, 'Bad Key': 2, deep, list: [1] }), { ok: 1, list: [1] });
  assert.deepEqual(PF.cleanFields('x'), {});
});
