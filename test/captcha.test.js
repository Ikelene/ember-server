'use strict';
// Captchas (PROTOCOL §6.10): a bot's "prove you're human" message, one for a single person that runs out, and joining a
// server that asks for one. The captcha service is stood in for: a token "ok:<anything>" passes, anything else fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const WebSocket = require('ws');
const { startServer } = require('../src/index');
const { tmpDir, api } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, eve, sid, cid, token, gw, chan, bobId, eveId;
const clients = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); return { ...r.body, a: api(base, r.body.session) }; };
const S = q => `/api/v1/servers/${sid}${q}`;
const botCall = async (method, p, body) => {
  require('../src/messages')._sendLimit.reset(); require('../src/routes/botapi')._hits.reset();
  const r = await fetch(base + '/bot/v1' + p, { method, headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};
const until = async (pred, from = 0) => { for (let i = 0; i < 100; i++) { const f = gw.slice(from).find(pred); if (f) return f.d; await sleep(40); } throw new Error('no frame: ' + gw.slice(from).map(f => f.t).join(',')); };
const solve = (who, id, tok) => who.a.post(`/api/v1/messages/${id}/captcha`, { token: tok });

test.before(async () => {
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  require('../src/captcha')._test.verify(async t => String(t).startsWith('ok:'));
  alice = await reg('alice'); bob = await reg('bob'); eve = await reg('eve');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Place', join_policy: 'open' })).body;
  sid = d.server.sid; cid = d.channels.find(c => c.type === 'text').cid;
  await bob.a.post(S('/join')); await eve.a.post(S('/join'));
  token = (await alice.a.post('/api/v1/bots', { name: 'Helper' })).body.token;
  await alice.a.post('/api/v1/bots/by-name/helper/add', { sid });
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/bot/gateway');
  gw = []; ws.on('message', m => gw.push(JSON.parse(m))); clients.push(ws);
  await new Promise(r => ws.on('open', r));
  ws.send(JSON.stringify({ op: 2, d: { token } }));
  await until(f => f.t === 'READY');
  const g = (await botCall('GET', '/users/@me/guilds')).body[0].id;
  chan = (await botCall('GET', `/guilds/${g}/channels`)).body.find(c => c.type === 0).id;
  const members = (await botCall('GET', `/guilds/${g}/members?limit=100`)).body;
  bobId = members.find(m => m.user.username === 'bob').user.id; eveId = members.find(m => m.user.username === 'eve').user.id;
});
test.after(async () => { clients.forEach(c => c.close()); require('../src/captcha')._test.verify(null); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('only bots make them, never in a person\'s message', async () => {
  require('../src/messages')._sendLimit.reset();
  const r = await bob.a.post(`/api/v1/channels/${cid}/messages`, { message: 'hi', captcha: {} });
  assert.equal(r.body.error, 'captcha_bots_only');
  const b1 = await botCall('POST', `/channels/${chan}/messages`, { content: 'x', captcha: { duration: 0 } });
  assert.equal(b1.status, 400, JSON.stringify(b1.body));
  const b2 = await botCall('POST', `/channels/${chan}/messages`, { content: 'x', captcha: { user: '999999' } });
  assert.equal(b2.status, 400, JSON.stringify(b2.body));
});

test('one for everyone: each person solves it once, the bot hears who', async () => {
  const r = await botCall('POST', `/channels/${chan}/messages`, { content: 'Prove you are human', captcha: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.captcha, { user_id: null, ends_at: null, closed_at: null, outcome: null, solved: 0 });
  const id = r.body.id;
  const seen = (await bob.a.get(`/api/v1/channels/${cid}/messages`)).body.messages.find(m => m.id === id);
  assert.equal(seen.captcha.mine, false);
  assert.equal(seen.captcha.user, null);
  assert.equal((await solve(bob, id, 'nope')).body.error, 'captcha_failed');
  assert.equal((await solve(bob, id, '')).body.error, 'captcha_required');
  const from = gw.length;
  const ok = await solve(bob, id, 'ok:1');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.captcha.mine, true);
  assert.equal(ok.body.captcha.solved, 1);
  const ev = await until(f => f.t === 'CAPTCHA_SOLVE', from);
  assert.equal(ev.message_id, id);
  assert.equal(ev.user_id, bobId);
  assert.equal(ev.user.username, 'bob');
  assert.equal(ev.mine, true);
  assert.equal((await solve(bob, id, 'ok:2')).body.captcha.solved, 1); // (already done: nothing new)
  await solve(eve, id, 'ok:3');
  const who = await botCall('GET', `/channels/${chan}/captchas/${id}/users`);
  assert.deepEqual(who.body.users.map(u => u.username), ['bob', 'eve']);
  assert.equal((await botCall('POST', `/channels/${chan}/captchas/${id}/end`)).body.captcha.outcome, 'ended');
  assert.equal((await solve(alice, id, 'ok:4')).body.error, 'captcha_closed');
});

test('one for a person: nobody else can, and it runs out', async () => {
  const r = await botCall('POST', `/channels/${chan}/messages`, { content: 'eve, prove it', captcha: { user: eveId, duration: 1 } });
  assert.equal(r.body.captcha.user_id, eveId);
  const id = r.body.id;
  assert.equal((await solve(bob, id, 'ok:1')).body.error, 'captcha_not_for_you');
  const done = await solve(eve, id, 'ok:2');
  assert.equal(done.body.captcha.outcome, 'solved');
  assert.equal((await solve(eve, id, 'ok:3')).body.captcha.mine, true);

  const r2 = await botCall('POST', `/channels/${chan}/messages`, { content: 'bob, prove it', captcha: { user: bobId, duration: 1 } });
  const from = gw.length;
  require('../src/db').run('UPDATE messages SET captcha_ends = ? WHERE id = ?', Date.now() - 1, Number(r2.body.id)); // (a minute later)
  require('../src/captcha').sweep();
  const ev = await until(f => f.t === 'CAPTCHA_EXPIRE', from);
  assert.equal(ev.message_id, r2.body.id);
  assert.equal(ev.user_id, bobId);
  assert.equal(ev.captcha.outcome, 'expired');
  assert.equal((await solve(bob, r2.body.id, 'ok:4')).body.error, 'captcha_closed');
});

test('a server that asks for one before joining', async () => {
  const p = await alice.a.patch(S('/settings'), { join: { captcha: true } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const fresh = await reg('frank');
  const no = await fresh.a.post(S('/join'), {});
  assert.equal(no.status, 403);
  assert.equal(no.body.error, 'captcha_required');
  assert.ok(no.body.captcha?.endpoint, 'it says where the widget goes');
  assert.equal((await fresh.a.post(S('/join'), { captcha_token: 'bad' })).body.error, 'captcha_failed');
  const yes = await fresh.a.post(S('/join'), { captcha_token: 'ok:join' });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.equal(yes.body.server.captcha_join, true);
});
