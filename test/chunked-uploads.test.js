'use strict';
// Uploads in pieces (PROTOCOL §11.1): start, PUT pieces in order, complete -> the same answer as a whole-file upload.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { startServer } = require('../src/index');
const { tmpDir, api } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, sid;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test.before(async () => { inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} }); base = inst.url; });
test.after(async () => { await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); assert.equal(r.status, 200); return { ...r.body, a: api(base, r.body.session) }; };
const put = (session, id, offset, body) => fetch(`${base}/api/v1/media/upload/chunked/${id}?offset=${offset}`, { method: 'PUT', headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/octet-stream' }, body });

test('setup', async () => {
  alice = await reg('alice'); bob = await reg('bob');
  assert.equal((await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() })).status, 200);
  sid = (await alice.a.post('/api/v1/servers', { name: 'Camp', join_policy: 'open' })).body.server.sid;
});

test('a file in pieces comes out the same as one upload', async () => {
  const blob = Buffer.concat([PNG, Buffer.alloc(3000, 7)]);
  const start = await alice.a.post(`/api/v1/media/upload/chunked?sid=${sid}`, { size: blob.length, filename: 'big.png' });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.ok(start.body.chunk_size >= 1024 * 1024);
  const id = start.body.upload_id;
  // someone else can't touch it
  assert.equal((await put(bob.session, id, 0, blob.subarray(0, 10))).status, 404);
  const r1 = await put(alice.session, id, 0, blob.subarray(0, 1000));
  assert.deepEqual(await r1.json(), { received: 1000 });
  assert.equal((await put(alice.session, id, 0, blob.subarray(0, 1000))).status, 200); // a piece sent again is ignored
  const skip = await put(alice.session, id, 2000, blob.subarray(2000));
  assert.equal(skip.status, 409);
  assert.equal((await skip.json()).received, 1000);
  assert.equal((await alice.a.post(`/api/v1/media/upload/chunked/${id}/complete`)).status, 409); // not all there yet
  assert.equal((await put(alice.session, id, 1000, blob.subarray(1000))).status, 200);
  const done = await alice.a.post(`/api/v1/media/upload/chunked/${id}/complete`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(done.body.url);
  const got = Buffer.from(await (await fetch(new URL(done.body.url, base))).arrayBuffer());
  assert.equal(got.length, blob.length);
  assert.equal((await alice.a.post(`/api/v1/media/upload/chunked/${id}/complete`)).status, 404); // gone once used
});

test('too much data and too big a file are refused', async () => {
  const big = await alice.a.post(`/api/v1/media/upload/chunked?sid=${sid}`, { size: 10 * 1024 * 1024 * 1024, filename: 'x.bin' });
  assert.equal(big.status, 413);
  const s = await alice.a.post(`/api/v1/media/upload/chunked?sid=${sid}`, { size: 10, filename: 'x.bin' });
  assert.equal((await put(alice.session, s.body.upload_id, 0, Buffer.alloc(50))).status, 413);
  assert.equal((await put(alice.session, s.body.upload_id, 0, Buffer.alloc(10))).status, 200); // and the piece can be sent again
  assert.equal((await alice.a.del(`/api/v1/media/upload/chunked/${s.body.upload_id}`)).status, 200);
});

test('only members with attach permission can start one', async () => {
  const outsider = await reg('carol');
  const r = await outsider.a.post(`/api/v1/media/upload/chunked?sid=${sid}`, { size: 10, filename: 'x.bin' });
  assert.ok(r.status === 403 || r.status === 404, String(r.status));
});
