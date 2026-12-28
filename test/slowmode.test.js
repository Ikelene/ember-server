'use strict';
// Slowmode (PROTOCOL §6.13).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../src/index');
const { tmpDir, api } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
let inst, base, alice, bob, sid, cid;
const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); return { ...r.body, a: api(base, r.body.session) }; };
const say = (who, message) => { require('../src/messages')._sendLimit.reset(); return who.a.post(`/api/v1/channels/${cid}/messages`, { message }); };
const set = (who, slowmode) => who.a.patch(`/api/v1/channels/${cid}`, { slowmode });

test.before(async () => {
  inst = await startServer({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  alice = await reg('alice'); bob = await reg('bob');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Place', join_policy: 'open' })).body;
  sid = d.server.sid; cid = d.channels.find(c => c.type === 'text').cid;
  await bob.a.post(`/api/v1/servers/${sid}/join`);
});
test.after(() => inst.close());

test('only channel managers set it, within 0 to 6 hours', async () => {
  assert.equal((await set(bob, 10)).status, 403);
  for (const bad of [-1, 1.5, 21601, 'soon']) assert.equal((await set(alice, bad)).body.error, 'invalid_slowmode');
  const r = await set(alice, 30);
  assert.equal(r.body.channel.slowmode, 30);
  assert.equal(r.body.channel.slowmode_exempt, true);
});

test('a member waits between messages, deleting does not reset it, managers never wait', async () => {
  const first = await say(bob, 'one');
  assert.equal(first.status, 200);
  await bob.a.del(`/api/v1/messages/${first.body.message.id}`);
  const second = await say(bob, 'two');
  assert.equal(second.status, 429);
  assert.equal(second.body.error, 'slowmode');
  assert.ok(second.body.retry_after >= 29 && second.body.retry_after <= 30);
  assert.equal((await say(alice, 'a')).status, 200);
  assert.equal((await say(alice, 'b')).status, 200);
});

test('turning it off lets them talk again', async () => {
  await set(alice, 0);
  assert.equal((await say(bob, 'three')).status, 200);
});
