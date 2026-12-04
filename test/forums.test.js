'use strict';
// Forums (PROTOCOL §6.8): a post is a channel with a parent. It takes its forum's permissions, comes with the server, has its own
// messages, and stays out of everything that counts or sorts channels. Plus migration v41 (logs and game channels are gone).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { unzipSync, strFromU8 } = require('fflate');
const { startServer } = require('../src/index');
const { tmpDir, api, wsClient } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, eve, sid, wb, forum, post;
const clients = [];
const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); assert.equal(r.status, 200); return { ...r.body, a: api(base, r.body.session) }; };
const S = q => `/api/v1/servers/${sid}${q}`;
const make = (who, b) => who.a.post(`/api/v1/channels/${forum.cid}/posts`, b);
const seen = async (who, cid) => (await who.a.get(S(''))).body.channels.find(c => c.cid === cid);

test.before(async () => {
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  alice = await reg('alice'); bob = await reg('bob'); eve = await reg('eve');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  sid = (await alice.a.post('/api/v1/servers', { name: 'Place', join_policy: 'open' })).body.server.sid;
  await bob.a.post(S('/join')); await eve.a.post(S('/join'));
  wb = await wsClient(base).login(bob.session); clients.push(wb);
});
test.after(async () => { clients.forEach(c => c.close()); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a forum has tags, and posts are channels under it', async () => {
  forum = (await alice.a.post(S('/channels'), { name: 'help', type: 'forum', config: { tags: [{ name: 'Bug', color: '#FF0000' }, { name: 'Idea' }, { name: 'bug' }] } })).body.channel;
  assert.equal(forum.type, 'forum');
  assert.deepEqual(forum.tags.map(t => [t.name, t.color]), [['Bug', '#ff0000'], ['Idea', undefined]]);
  assert.equal((await seen(bob, forum.cid)).can_create, true);
  assert.equal((await seen(bob, forum.cid)).can_post, false);
  assert.equal((await alice.a.post(`/api/v1/channels/${forum.cid}/messages`, { message: 'x' })).status, 403);
  assert.equal((await make(bob, { name: 'x' })).body.error, 'empty_message');
  assert.equal((await make(bob, { message: 'x' })).body.error, 'name_required');
  const r = await make(bob, { name: 'It broke', message: 'help me', tags: [forum.tags[0].id, 'nope'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  post = r.body.channel;
  assert.equal(post.forum, forum.cid); assert.equal(post.name, 'It broke'); assert.equal(post.post.by.username, 'bob'); assert.equal(post.post.joined, true); assert.equal(post.post.count, 1); assert.equal(post.can_post, true);
  assert.deepEqual(post.post.tags.map(t => t.name), ['Bug']);
  const ev = await wb.waitFor(f => f.type === 'chat_forum_post' && f.created);
  assert.equal(ev.channel, forum.cid); assert.equal(ev.post.cid, post.cid);
  await wb.waitFor(f => f.type === 'chat_message' && f.message.channel === post.cid);
});

test('it comes with the server and works like a channel', async () => {
  assert.equal((await seen(eve, post.cid)).post.joined, false);
  assert.equal((await eve.a.post(`/api/v1/channels/${post.cid}/messages`, { message: 'me too' })).status, 200);
  assert.deepEqual((await bob.a.get(`/api/v1/channels/${post.cid}/messages`)).body.messages.map(m => m.body), ['help me', 'me too']);
  assert.equal((await eve.a.get(`/api/v1/channels/${post.cid}`)).body.channel.forum, forum.cid);
  const p = await seen(eve, post.cid);
  assert.equal(p.post.count, 2); assert.equal(p.post.joined, true); assert.equal(p.can_post, true);
  const l = (await eve.a.get(`/api/v1/channels/${forum.cid}/posts?q=brok&tag=${forum.tags[0].id}`)).body;
  assert.deepEqual(l.posts.map(x => x.cid), [post.cid]); assert.equal(l.more, false);
  assert.equal((await eve.a.get(`/api/v1/channels/${forum.cid}/posts?tag=${forum.tags[1].id}`)).body.posts.length, 0);
  const s = (await eve.a.get(S('/search?q=help'))).body;
  assert.ok((s.messages || s.results || []).some(m => m.channel === post.cid), JSON.stringify(s).slice(0, 200));
});

test('who may change it: its author the title and tags, moderators also pin and lock', async () => {
  const P = `/api/v1/channels/${post.cid}`;
  assert.equal((await eve.a.patch(P, { name: 'mine now' })).status, 403);
  assert.equal((await bob.a.patch(P, { locked: true })).status, 403);
  assert.equal((await bob.a.patch(P, { name: 'It broke again', tags: [forum.tags[1].id] })).body.channel.name, 'It broke again');
  assert.equal((await alice.a.patch(P, { pinned: true, locked: true })).body.channel.post.pinned, true);
  await wb.waitFor(f => f.type === 'chat_forum_post' && f.post.post.locked && f.post.post.pinned);
  assert.equal((await eve.a.post(`${P}/messages`, { message: 'x' })).status, 403);
  assert.equal((await bob.a.patch(P, { name: 'again' })).status, 403); // locked: its author too
  assert.equal((await alice.a.patch(P, { locked: false })).status, 200);
  // a locked forum: only moderators start posts, everyone still answers
  await alice.a.patch(`/api/v1/channels/${forum.cid}`, { locked: true });
  assert.equal((await make(bob, { name: 'a', message: 'b' })).body.error, 'channel_locked');
  assert.equal((await eve.a.post(`${P}/messages`, { message: 'still here' })).status, 200);
  await alice.a.patch(`/api/v1/channels/${forum.cid}`, { locked: false });
});

test('who can\'t see the forum can\'t see its posts', async () => {
  const roles = (await alice.a.get(S(''))).body.server.roles || (await alice.a.get(S(''))).body.roles, every = roles.find(r => r.is_default || r.default || r.name === '@everyone' || r.name === 'everyone') || roles.at(-1);
  const r = await alice.a.put(`/api/v1/channels/${forum.cid}/perms`, { overwrites: [{ rid: every.rid, allow: 0, deny: require('../src/perms').P.VIEW }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await seen(eve, post.cid), undefined);
  assert.equal((await eve.a.get(`/api/v1/channels/${post.cid}/messages`)).status, 404);
  assert.equal((await eve.a.get(`/api/v1/channels/${forum.cid}/posts`)).status, 404);
  assert.equal((await eve.a.get(`/api/v1/channels/${post.cid}`)).status, 404);
  const n = wb.frames.length;
  await alice.a.post(`/api/v1/channels/${post.cid}/messages`, { message: 'secret' });
  await new Promise(x => setTimeout(x, 100));
  assert.ok(!wb.frames.slice(n).some(f => f.type === 'chat_message'));
  await alice.a.put(`/api/v1/channels/${forum.cid}/perms`, { overwrites: [] });
  assert.ok(await seen(eve, post.cid));
});

test('posts stay out of the channel list, and travel in an export', async () => {
  const lay = await alice.a.get(S(''));
  assert.equal((await alice.a.patch(`/api/v1/channels/${forum.cid}`, { type: 'text' })).body.error, 'forum_has_posts');
  assert.ok(lay.body.channels.some(c => c.cid === post.cid));
  const zip = (await alice.a.get(S('/export'))).body;
  assert.ok(JSON.parse(strFromU8(unzipSync(new Uint8Array(zip))['community.json'])));
  const f = new FormData(); f.append('file', new Blob([zip]), 'x.zip');
  await alice.a.del(S(''));
  const r = await alice.a.raw('POST', '/api/v1/import', f);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  sid = r.body.sid;
  const chans = (await alice.a.get(S(''))).body.channels, f2 = chans.find(c => c.type === 'forum'), p2 = chans.find(c => c.forum === f2.cid);
  assert.equal(p2.name, 'It broke again'); assert.equal(p2.post.pinned, true); assert.deepEqual(p2.post.tags.map(t => t.name), ['Idea']);
  assert.ok((await alice.a.get(`/api/v1/channels/${p2.cid}/messages`)).body.messages.some(m => m.body === 'help me'));
  forum = f2; post = p2;
});

test('deleting: a post alone, or the forum with everything in it', async () => {
  const mine = (await make(alice, { name: 'one', message: 'x' })).body.channel, other = (await make(alice, { name: 'two', message: 'y' })).body.channel;
  assert.equal((await alice.a.del(`/api/v1/channels/${mine.cid}`)).status, 200);
  assert.equal(await seen(alice, mine.cid), undefined);
  assert.equal((await alice.a.del(`/api/v1/channels/${forum.cid}`)).status, 200);
  assert.equal((await alice.a.get(`/api/v1/channels/${other.cid}/messages`)).status, 404);
  assert.equal(require('../src/db').get('SELECT COUNT(*) AS n FROM channels WHERE parent_id IS NOT NULL').n, 0);
});

test('migration v41: logs become locked text channels, Minecraft channels dynamic ones', async () => {
  const start = () => startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  await inst.close();
  inst = await start();
  const db = require('../src/db'), c = db.get('SELECT id FROM communities WHERE sid = ?', sid).id;
  const add = (cid, type, cfg, locked = 0) => db.run('INSERT INTO channels (cid, community_id, name, position, locked, type, config, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, 1)', cid, c, cid, locked, type, JSON.stringify(cfg));
  add('l1', 'logs', {}); add('l2', 'logs', { mode: 'cloudlink', url: 'wss://x/' }); add('g1', 'game', { game: 'minecraft', instance: 'g1', purpose: 'chat', events: { join: false } }); add('t1', 'text', {});
  db.raw().exec('PRAGMA user_version = 40');
  await inst.close();
  inst = await start();
  const row = cid => { const r = db.get('SELECT * FROM channels WHERE cid = ?', cid); return { ...r, config: JSON.parse(r.config) }; };
  assert.deepEqual(['l1', 'l2', 'g1', 't1'].map(x => [row(x).type, row(x).locked]), [['text', 1], ['text', 0], ['dynamic', 0], ['text', 0]]);
  assert.equal(row('l2').config.mode, 'cloudlink');
  assert.equal(row('g1').config.plugin, 'g1'); assert.equal(row('g1').config.mode, 'chat'); assert.equal(row('g1').config.state.events.join, false); assert.equal(row('g1').config.state.events.leave, true);
});
