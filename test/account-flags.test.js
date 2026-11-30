'use strict';
// Warning flags on accounts (PROTOCOL §4c.8): homeserver admins flag accounts of any homeserver; people see their own
// homeserver's flags and what an account's own homeserver says about it, never the admin who set it; the flagged account
// and bots see nothing. Homeserver A runs in a worker thread, homeserver B in this one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { tmpDir, api, wsClient, startHomeserver } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
process.env.EMBER_DEV = '1';
for (const k of ['EMBER_OWNER', 'EMBER_MANAGED', 'EMBER_PUBLIC_URL']) delete process.env[k];
const { startServer } = require('../src/index');
const config = require('../src/config');
const db = require('../src/db');
const friendsMod = require('../src/social/friends');
const people = require('../src/social/people');

const dirA = tmpDir(), dirB = tmpDir();
let A, B, baseB, alice, amy, bo, bob, bea;
const sockets = [];
const PW = 'correct horse battery';
const ALICE = 'l:1@a.example', AMY = 'l:2@a.example', BOB = 'l:2@b.example', BEA = 'l:3@b.example';
const enc = encodeURIComponent;
const reg = async (base, n) => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: PW }); assert.equal(r.status, 200, JSON.stringify(r.body)); return { ...r.body, a: api(base, r.body.session) }; };
const friend = async (x, handle, y, id) => {
  friendsMod._test.requestLimit.reset();
  assert.equal((await x.a.post('/api/v2/social/friends', { handle })).status, 200);
  assert.equal((await y.a.post(`/api/v2/social/friends/${enc(id)}/accept`)).body.status, 'friends');
};
const profileOf = async (who, id) => { const r = await who.a.get(`/api/v2/social/profile/${enc(id)}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.profile; };
const flag = (who, id, body) => who.a.put(`/api/v2/homeserver/flags/${enc(id)}`, body);

test.before(async () => {
  B = await startServer({ dataDir: dirB, port: 0 });
  baseB = `http://localhost:${B.port}`;
  config.update({ domain: 'b.example', federation: { denylists: [] }, accounts: { remote_accounts: { mode: 'all', list: [] } } });
  bo = await reg(baseB, 'bo');
  assert.equal((await bo.a.post('/api/v1/instance/claim', { code: B.setup.current() })).status, 200);
  bob = await reg(baseB, 'bob'); bea = await reg(baseB, 'bea');
  A = await startHomeserver({ dataDir: dirA, config: { domain: 'a.example', accounts: { remote_accounts: { mode: 'all', list: [] } }, federation: { denylists: [], dev_origins: { 'b.example': baseB } } } });
  alice = await reg(A.url, 'alice');
  assert.equal((await alice.a.post('/api/v1/instance/claim', { code: A.setupCode })).status, 200);
  amy = await reg(A.url, 'amy');
  config.update({ federation: { dev_origins: { 'a.example': A.url } } });
});
test.after(async () => {
  sockets.forEach(s => s.close());
  await A?.close(); await B?.close();
  for (const d of [dirA, dirB]) fs.rmSync(d, { recursive: true, force: true });
});

test('only homeserver admins set flags, with a known type; never on themselves or another admin', async () => {
  let r = await flag(bob, BEA, { type: 'spam' });
  assert.deepEqual([r.status, r.body.error], [403, 'not_allowed']);
  assert.equal((await bob.a.get('/api/v2/homeserver/flags')).status, 403);
  assert.equal((await bob.a.get('/api/v2/homeserver/audit')).status, 403);
  r = await flag(bo, BEA, { type: 'evil' });
  assert.deepEqual([r.status, r.body.error], [400, 'invalid_flag_type']);
  r = await flag(bo, BEA, { type: 'custom', label: '   ' });
  assert.deepEqual([r.status, r.body.error], [400, 'label_required']);
  r = await flag(bo, 'l:1@b.example', { type: 'spam' });
  assert.deepEqual([r.status, r.body.error], [400, 'cannot_flag_yourself']);
  r = await flag(bo, 'l:99@b.example', { type: 'spam' });
  assert.deepEqual([r.status, r.body.error], [404, 'user_not_found']);
  const ann = await reg(baseB, 'ann');
  db.run("INSERT INTO instance_admins (user_id) SELECT id FROM users WHERE username = 'ann'");
  r = await flag(bo, ann.user.id, { type: 'spam' });
  assert.deepEqual([r.status, r.body.error], [403, 'cannot_flag_admin']);
  db.run("DELETE FROM instance_admins WHERE user_id IN (SELECT id FROM users WHERE username = 'ann')");
  assert.equal(db.get('SELECT COUNT(*) AS n FROM account_flags').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM homeserver_audit').n, 0);
});

test('a flag on an account here: people here and elsewhere see it, not who set it; the account itself does not', async () => {
  const wsBob = await wsClient(baseB).login(bob.session), wsBea = await wsClient(baseB).login(bea.session);
  sockets.push(wsBob, wsBea);
  const r = await flag(bo, 'l:3', { type: 'scam', reason: 'Asks people for gift cards' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.account.id, r.body.flag.type, r.body.flag.label, r.body.flag.reason, r.body.flag.set_by.id], [BEA, 'scam', 'Potential scammer', 'Asks people for gift cards', 'l:1']);
  // the clients of this homeserver hear it at once, except the flagged account's
  const live = await wsBob.waitFor(f => f.type === 'account_flag_update');
  assert.deepEqual([live.account, live.flag.type, live.flag.domain, live.flag.set_by], [BEA, 'scam', 'b.example', undefined]);
  await new Promise(res => setTimeout(res, 150));
  assert.equal(wsBea.frames.some(f => f.type === 'account_flag_update'), false);
  // bob sees it on her profile; bea does not see it on her own; the admin sees who set it
  const p = await profileOf(bob, BEA);
  assert.deepEqual(p.flag, { type: 'scam', label: 'Potential scammer', reason: 'Asks people for gift cards', set_at: p.flag.set_at, source: 'home', domain: 'b.example' });
  assert.equal((await profileOf(bea, BEA)).flag, undefined);
  assert.equal((await profileOf(bo, BEA)).flag.set_by.id, 'l:1');
  // and in friend requests: a request from her says so
  friendsMod._test.requestLimit.reset();
  assert.equal((await bea.a.post('/api/v2/social/friends', { handle: 'bob' })).status, 200);
  const inc = (await bob.a.get('/api/v2/social/friends')).body.incoming.find(x => x.id === BEA);
  assert.equal(inc.flag.type, 'scam');
  // another homeserver hears it in her profile (home_flag), and shows it to its people as her homeserver's word
  assert.equal((await profileOf(alice, BEA)).flag.type, 'scam');
  const pa = await profileOf(alice, BEA);
  assert.deepEqual([pa.flag.source, pa.flag.domain, pa.flag.set_by, pa.home_flag], ['home', 'b.example', undefined, undefined]);
  // the list and the audit log
  const l = (await bo.a.get('/api/v2/homeserver/flags')).body;
  assert.deepEqual(l.flags.map(f => [f.account.id, f.type, f.set_by.id]), [[BEA, 'scam', 'l:1']]);
  assert.deepEqual(Object.keys(l.types), ['spam', 'scam', 'impersonation', 'custom']);
  const a = (await bo.a.get('/api/v2/homeserver/audit')).body.entries;
  assert.deepEqual([a[0].action, a[0].actor.id, a[0].target.id, a[0].target.name, a[0].details.type], ['account_flag_set', 'l:1', BEA, 'bea', 'scam']);
});

test('changing and clearing a flag is logged with what it was', async () => {
  let r = await flag(bo, BEA, { type: 'custom', label: 'Fake giveaways', reason: '' });
  assert.deepEqual([r.status, r.body.flag.label, r.body.flag.custom_label], [200, 'Fake giveaways', 'Fake giveaways']);
  assert.equal((await profileOf(bob, BEA)).flag.label, 'Fake giveaways');
  r = await bo.a.del(`/api/v2/homeserver/flags/${enc(BEA)}`);
  assert.equal(r.status, 200);
  assert.equal((await profileOf(bob, BEA)).flag, undefined);
  assert.deepEqual([(await bo.a.del(`/api/v2/homeserver/flags/${enc(BEA)}`)).body.error], ['not_flagged']);
  const a = (await bo.a.get('/api/v2/homeserver/audit')).body.entries;
  assert.deepEqual(a.slice(0, 2).map(e => e.action), ['account_flag_clear', 'account_flag_set']);
  assert.deepEqual(a[0].details.previous, { type: 'custom', label: 'Fake giveaways', reason: '' });
  assert.equal(a[1].details.previous.type, 'scam');
  assert.equal((await bo.a.get('/api/v2/homeserver/audit?action=account_flag_clear')).body.entries.length, 1);
});

test('a flag on an account of another homeserver is for this homeserver\'s people only, in DMs and profiles', async () => {
  await friend(bob, 'alice@a.example', alice, BOB);
  const dm = (await bob.a.post('/api/v2/social/dms', { members: ['alice@a.example'] })).body.dm;
  let r = await flag(bo, ALICE, { type: 'impersonation', reason: 'Pretends to be staff' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // bob: in the DM and on her profile
  const mine = (await bob.a.get(`/api/v2/social/dms/${enc(dm.id)}`)).body.dm;
  assert.deepEqual(mine.members.map(m => [m.id, m.flag?.type || null, m.flag?.source || null]), [[BOB, null, null], [ALICE, 'impersonation', 'homeserver']]);
  assert.equal((await profileOf(bob, ALICE)).flag.label, 'Impersonating someone');
  // her own homeserver does not show it (B is not where she lives), not to her and not to amy
  assert.equal((await profileOf(alice, ALICE)).flag, undefined);
  assert.equal((await profileOf(amy, ALICE)).flag, undefined);
  const herList = (await alice.a.get('/api/v2/social/dms')).body.dms.find(x => x.id === dm.id);
  assert.equal(herList.members.some(m => m.flag), false);
  // nor does B tell A about it: a DM host's member list carries no flags
  assert.equal(JSON.stringify(await A.call('sql', { query: 'SELECT members_json FROM dm_pointers' })).includes('flag'), false);
  await bo.a.del(`/api/v2/homeserver/flags/${enc(ALICE)}`);
});

test('an account\'s own homeserver flagging it reaches the DM partners elsewhere', async () => {
  // A's admin flags amy; bob (on B) is in a DM with her that bob's homeserver points at
  const r = await flag(alice, 'l:2', { type: 'spam', reason: 'Mass DMs links' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await friend(bob, 'amy@a.example', amy, BOB);
  const dm = (await amy.a.post('/api/v2/social/dms', { members: ['bob@b.example'] })).body.dm; // hosted on A, a pointer on B
  const p = await profileOf(bob, AMY); // (fetched over s2s, home_flag kept with it)
  assert.deepEqual([p.flag.type, p.flag.source, p.flag.domain, p.flag.reason], ['spam', 'home', 'a.example', 'Mass DMs links']);
  const ptr = (await bob.a.get('/api/v2/social/dms')).body.dms.find(x => x.id === dm.id);
  assert.equal(ptr.hosted_here, false);
  assert.equal(ptr.members.find(m => m.id === AMY).flag.type, 'spam');
  // a home_flag of a type nobody knows is dropped
  people.remember('profile', AMY, { ...people.cached('profile', AMY).body, home_flag: { type: 'weird' } });
  assert.equal((await bob.a.get(`/api/v2/social/dms/${enc(dm.id)}`)).body.dm.members.find(m => m.id === AMY).flag, undefined);
});

test('the server member list shows flags to the people who may see them', async () => {
  const sv = (await bo.a.post('/api/v1/servers', { name: 'Flags', join_policy: 'open' })).body.server;
  assert.ok(sv?.sid, 'server');
  for (const who of [bob, bea]) { const j = await who.a.post(`/api/v1/servers/${sv.sid}/join`, {}); assert.equal(j.status, 200, JSON.stringify(j.body)); }
  await flag(bo, BEA, { type: 'spam' });
  const asBob = (await bob.a.get(`/api/v1/servers/${sv.sid}/members`)).body.members;
  assert.equal(asBob.find(m => m.id === 'l:3').flag.type, 'spam');
  const asBea = (await bea.a.get(`/api/v1/servers/${sv.sid}/members`)).body.members;
  assert.equal(asBea.some(m => m.flag), false);
});

test('bots never see flags', () => {
  const F = require('../src/account-flags');
  const bot = { id: 999, kind: 'bot', principal: 'b:1' };
  assert.equal(F.flagFor(BEA, bot), null);
  assert.equal(F.flagFor(BEA, db.get("SELECT * FROM users WHERE username = 'bob'")).type, 'spam');
});
