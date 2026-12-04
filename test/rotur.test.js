'use strict';
// Signing in with a rotur account (src/rotur.js, PROTOCOL §4a "rotur") against a stand-in for rotur: the two pages, the script
// of the second one, the check with rotur, who the person is here, and everything that can keep them out.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { tmpDir, api } = require('./helpers');

process.env.EMBER_DEV = '1'; // the stand-in is http on this machine
for (const k of ['ACCOUNTS_MODE', 'OWNER', 'MANAGED', 'PUBLIC_URL', 'NOOKARA_URL']) delete process.env['EMBER_' + k];

const config = require('../src/config');
const rotur = require('../src/rotur');
const { startServer } = require('../src/index');

const dir = tmpDir(), APP = 'https://app.example', MIST = '7ebdf483-5b9f-4b70-9edc-a1f2827391f9';
let inst, base, owner, rt;
test.after(async () => { await inst?.close(); rt?.server.close(); rt?.server.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); });

// rotur: tokens, validators (bound to the page's origin, like the real one) and what anyone can read
function standIn() {
  const p = { tokens: new Map(), made: new Map(), answer: null, users: { [MIST]: { id: MIST, username: 'Mist', display_name: 'Sophie', pfp: `https://avatars.rotur.dev/${MIST}?v=1`, bio: 'hi', pronouns: 'she/her', banner: 'https://elsewhere.example/b.png' } }, verifies: [] };
  p.server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), json = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      const who = p.tokens.get(String(req.headers.authorization || '').slice(7));
      if (u.pathname === '/v3/validators') {
        if (!who) return json({ code: 'invalid_token' });
        const v = `${who},${crypto.randomBytes(32).toString('hex')}`;
        p.made.set(v, { key: JSON.parse(body).key, origin: req.headers.origin });
        return json({ validator: v });
      }
      if (u.pathname === '/v3/tokens/self/revoke') { p.tokens.delete(String(req.headers.authorization).slice(7)); return json({}); }
      if (u.pathname === '/v3/validators/verify') {
        p.verifies.push(u.searchParams.get('key'));
        if (p.answer) return json(p.answer);
        const m = p.made.get(u.searchParams.get('v')), id = u.searchParams.get('v').split(',')[0];
        if (!m || m.key !== u.searchParams.get('key') || m.origin !== u.searchParams.get('origin')) return json({ valid: false, code: 'invalid_validator' });
        return json({ valid: true, id, username: p.users[id].username, minor: false });
      }
      if (u.pathname.startsWith('/v3/users/')) return json(p.users[u.pathname.slice(10)] || {});
      return json({});
    });
  });
  return new Promise(r => p.server.listen(0, '127.0.0.1', () => { p.url = `http://127.0.0.1:${p.server.address().port}`; r(p); }));
}
function browser() {
  const jar = {};
  const call = async (method, url, form) => {
    const headers = { Accept: 'text/html', ...(Object.keys(jar).length ? { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) };
    const r = await fetch(url.startsWith('http') ? url : base + url, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return { status: r.status, location: r.headers.get('location'), csp: r.headers.get('content-security-policy'), text: await r.text() };
  };
  return { get: u => call('GET', u), post: (u, f) => call('POST', u, f) };
}
const unesc = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"');
function authz() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = { response_type: 'code', client_id: 'ember', redirect_uri: `${APP}/auth/callback.html`, state: 'st-1', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
  return { q, verifier, qs: new URLSearchParams(q).toString() };
}
// the page's own script, with as much of a browser as it touches. -> the fields it posts
async function runScript(html, { hash = '', origin }) {
  const js = await (await fetch(base + /<script src="([^"]+)"/.exec(html)[1])).text();
  const attr = k => unesc((new RegExp(`data-${k}="([^"]*)"`).exec(html) || [])[1] || '');
  const elements = Object.fromEntries([...html.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)].map(m => [m[1], { value: unesc(m[2]) }]));
  const go = /id="rotur-go" href="([^"]+)"/.exec(html);
  return new Promise(done => {
    const form = { elements, dataset: { api: attr('api'), key: attr('key') }, submit: () => done(Object.fromEntries(Object.entries(elements).map(([k, v]) => [k, v.value]))) };
    const window = { opener: {} };
    vm.runInNewContext(js, {
      window, URLSearchParams, history: { replaceState() {} }, location: { hash, pathname: '/x', replace: u => done({ went: u, opener: window.opener }) },
      document: { getElementById: id => (id === 'rotur-go' ? (go ? { href: unesc(go[1]) } : null) : id === 'rotur-back' ? (form.dataset.key ? form : null) : null) },
      fetch: (u, o) => fetch(u, { ...o, headers: { ...o.headers, Origin: origin || base } }),
    });
  });
}
// to rotur.dev and back with its answer -> { b, a, page, fields }
async function toAndBack({ hash, who = MIST, origin } = {}) {
  const b = browser(), a = authz();
  const go = await b.get('/login/start/rotur?' + a.qs);
  assert.equal(go.status, 200, go.text);
  const left = await runScript(go.text, {}), u = new URL(left.went);
  assert.equal(left.opener, null); // (rotur.dev would answer the window that opened this one instead of coming back)
  assert.equal(u.origin + u.pathname, rt.url + '/auth');
  assert.equal(u.searchParams.get('requires'), 'validators:generate');
  assert.equal(u.searchParams.get('response_mode'), 'fragment');
  const token = crypto.randomBytes(8).toString('hex'); rt.tokens.set(token, who);
  const pg = await b.get(u.searchParams.get('return_to'));
  assert.equal(pg.status, 200, pg.text);
  const fields = await runScript(pg.text, { hash: hash || `#rotur_token=${token}&state=${u.searchParams.get('state')}`, origin });
  return { b, a, pg, fields, token, state: u.searchParams.get('state'), send: () => b.post('/login/callback/rotur', fields) };
}
async function signIn(o) {
  const t = await toAndBack(o), r = await t.send();
  if (r.status !== 302) return { ...t, r };
  const code = new URL(r.location).searchParams.get('code');
  const tok = await api(base).post('/api/v2/auth/token', { grant_type: 'authorization_code', client_id: 'ember', code, code_verifier: t.a.verifier, redirect_uri: t.a.q.redirect_uri });
  return { ...t, r, tok };
}
const accounts = patch => owner.patch('/api/v2/homeserver/accounts', patch);
const PW = { id: 'password', kind: 'password', name: 'Password', enabled: true }, RT = { id: 'rotur', kind: 'rotur', name: 'rotur', enabled: true };

test('setup: rotur is a sign-in method an admin adds, with nothing to fill in', async () => {
  rt = await standIn();
  rotur._test.urls(rt.url, rt.url + '/v3');
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1' });
  base = config.publicUrl();
  config.update({ ember_clients: [APP] });
  const reg = await api(base).post('/api/v1/auth/register', { username: 'olive', password: 'correct horse battery' });
  owner = api(base, reg.body.session);
  assert.equal((await owner.post('/api/v1/instance/claim', { code: inst.setup.current() })).status, 200);
  assert.equal((await browser().get('/login/start/rotur?' + authz().qs)).status, 400); // not added yet
  assert.equal((await accounts({ login_methods: [RT] })).body.error, 'no_login_method'); // never the only one: the owner has no rotur account here
  const r = await accounts({ login_methods: [PW, RT] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.login_methods[1], RT);
  assert.equal((await accounts({ login_methods: [PW, RT, { ...RT, id: 'two' }] })).status, 400);
  assert.ok((await api(base).get('/.well-known/ember')).body.login.methods.some(m => m.kind === 'rotur'));
  assert.match((await browser().get('/login?' + authz().qs)).text, /Continue with rotur/);
});

test('signing in: a remote account of rotur.dev, the token stays in the browser and is ended', async () => {
  const s = await signIn();
  assert.equal(s.tok.status, 200, JSON.stringify(s.tok.body));
  assert.deepEqual(s.tok.body.account, { id: `${MIST}@rotur.dev`, username: 'mist', domain: 'rotur.dev', handle: 'mist@rotur.dev', display_name: 'Sophie', avatar_url: `https://avatars.rotur.dev/${MIST}?v=1`, remote: true });
  assert.equal(rt.tokens.has(s.token), false);
  assert.ok(!JSON.stringify(s.fields).includes(s.token));
  assert.equal(rt.verifies.at(-1), `originChats-${new URL(base).host}-${s.state}`);
  assert.match(s.state, /^[A-Za-z0-9_-]{32}$/); // the length rotur reads the server's name out of the key by
  assert.match(s.pg.csp, new RegExp(`script-src 'self'; connect-src ${rt.url}`));
  assert.ok(s.pg.csp.includes(`form-action 'self' ${APP}`));
  // the same person next time, under the name they have then
  rt.users[MIST].username = 'Mistium';
  const again = await signIn();
  assert.equal(again.tok.body.account.id, s.tok.body.account.id);
  assert.equal(again.tok.body.account.handle, 'mistium@rotur.dev');
  rt.users[MIST].username = 'Mist';
});

test('a sign-in counts once, in the browser that began it, with a validator made on this server for it', async () => {
  const t = await toAndBack();
  assert.equal((await browser().post('/login/callback/rotur', t.fields)).status, 400); // someone else's browser
  assert.equal((await t.send()).status, 302);
  assert.match((await t.send()).text, /expired/);
  const other = await toAndBack({ origin: 'https://evil.example' }); // made on another website, passed on
  assert.match((await other.send()).text, /did not work/);
  const mixed = await toAndBack(), first = await toAndBack();
  assert.match((await mixed.b.post('/login/callback/rotur', { ...mixed.fields, validator: first.fields.validator })).text, /did not work/);
  for (const validator of ['', 'x', `${MIST},zz`, `a b,${'a'.repeat(64)}`]) { const m = await toAndBack(); assert.equal((await m.b.post('/login/callback/rotur', { ...m.fields, validator })).status, 400); }
  const no = await toAndBack({ hash: '#rotur_error=access_denied&state=x' });
  assert.match((await no.send()).text, /cancelled/);
  const s = await toAndBack(); assert.equal((await browser().get(`/login/callback/rotur?sign_in=${s.state}`)).status, 400);
});

test("rotur's own no is passed on in words", async () => {
  rt.answer = { valid: false, code: 'parental_block' };
  assert.match((await signIn()).r.text, /parent or carer/);
  rt.answer = { valid: false, code: 'account_blocked', id: MIST };
  assert.match((await signIn()).r.text, /cannot be used right now/);
  rt.answer = { valid: true, id: '00000000-0000-4000-8000-000000000000', username: 'olive' }; // about someone else
  assert.match((await signIn()).r.text, /did not work/);
  rt.answer = null;
});

test('in a server: joins without a wait, reads and writes, no friends or DMs, and its owner can say no', async () => {
  const den = (await owner.post('/api/v1/servers', { name: 'Den', join_policy: 'open' })).body.server, S = p => `/api/v1/servers/${den.sid}${p}`;
  const me = (await signIn()).tok.body, mist = api(base, me.access_token);
  const join = await mist.post(S('/join'));
  assert.equal(join.status, 200, JSON.stringify(join.body));
  const cid = (await mist.get(S(''))).body.channels.find(c => c.type === 'text' || !c.type).cid;
  const said = await mist.post(`/api/v1/channels/${cid}/messages`, { body: 'hello from rotur' });
  assert.equal(said.status, 200, JSON.stringify(said.body));
  const heard = (await owner.get(`/api/v1/channels/${cid}/messages`)).body.messages.find(m => m.body === 'hello from rotur');
  assert.deepEqual([heard.author.id, heard.author.username, heard.author.kind], [me.account.id, 'mist@rotur.dev', 'remote']);
  // the server's own rule for accounts from elsewhere holds for them
  assert.equal((await owner.patch(S('/settings'), { join: { remote_accounts: { mode: 'allowlist', list: ['b.example'] } } })).status, 200);
  assert.ok((await mist.get(S(''))).status >= 400);
  assert.equal((await owner.patch(S('/settings'), { join: { remote_accounts: { mode: 'allowlist', list: ['rotur.dev'] } } })).status, 200);
  assert.equal((await mist.get(S(''))).status, 200);
  assert.equal((await mist.post('/api/v2/auth/remote-token', { audience: 'https://b.example' })).body.error, 'account_not_hosted_here');
  assert.equal((await owner.get(`/api/v2/social/profile/${encodeURIComponent(me.account.id)}`)).body.profile.pronouns, 'she/her');
  const fr = await owner.post('/api/v2/social/friends', { handle: me.account.handle });
  assert.ok(fr.status >= 400, JSON.stringify(fr.body));
});

test('what keeps a rotur account out: the method off, rotur.dev blocked, a deny entry, a ban', async () => {
  const ok = async t => (await api(base, t).get('/api/v1/me')).status;
  const t = (await signIn()).tok.body;
  assert.equal(await ok(t.access_token), 200);
  await accounts({ login_methods: [PW, { ...RT, enabled: false }], remote_accounts: { mode: 'all' } }); // "all" is about homeservers
  assert.equal(await ok(t.access_token), 401);
  assert.equal((await api(base).post('/api/v2/auth/token', { grant_type: 'refresh_token', client_id: 'ember', refresh_token: t.refresh_token })).status, 400);
  await accounts({ login_methods: [PW, RT], remote_accounts: { mode: 'blocklist', list: ['rotur.dev'] } });
  assert.equal(await ok(t.access_token), 401);
  assert.equal((await browser().get('/login/start/rotur?' + authz().qs)).status, 400);
  await accounts({ remote_accounts: { mode: 'none', list: [] } }); // nobody from other homeservers, rotur still has its own switch
  assert.equal(await ok(t.access_token), 200);
  await owner.patch('/api/v2/homeserver/federation', { deny: [`${MIST}@rotur.dev`] });
  assert.equal(await ok(t.access_token), 401);
  assert.match((await signIn()).r.text, /not let in/);
  await owner.patch('/api/v2/homeserver/federation', { deny: [] });
  require('../src/db').run("UPDATE users SET banned = 1 WHERE principal = ?", `${MIST}@rotur.dev`);
  assert.match((await signIn()).r.text, /banned/);
});
