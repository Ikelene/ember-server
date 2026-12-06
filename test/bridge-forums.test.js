'use strict';
// Discord forum <-> forum here (bridge.js, "forums"): a thread there is a post here and the other way round, against a local
// fake of Discord's REST API and gateway. Pairing on the first message, tags by name, replies into the thread, edits /
// deletes with thread_id, renames both ways without echo, a deleted thread unpairs, threads under text channels stay out.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const { WebSocketServer } = require('ws');
const { startServer } = require('../src/index');
const { tmpDir, api, wsClient } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
delete process.env.EMBER_DISCORD_TOKEN;
const dir = tmpDir();
const TOKEN = 'good.discord.token-FRMS';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout'); await sleep(25); } }

const calls = [];
const gw = new Set();
let hookN = 0, msgN = 0, threadN = 0, fake, fbase, goneThread = null;
const THREADS = { 700: { id: '700', type: 11, parent_id: '600', name: 'From Discord', applied_tags: ['t1'] }, 710: { id: '710', type: 11, parent_id: '222', name: 'Side chat' } };
function fakeServer() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname, auth = req.headers.authorization || null;
      const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      let parsed = null; try { parsed = body ? JSON.parse(body) : null; } catch { /* not json */ }
      calls.push({ method: req.method, path: p + u.search, body: parsed });
      if (p === '/users/@me') return auth === `Bot ${TOKEN}` ? json(200, { id: '900', username: 'TestBot' }) : json(401, { message: '401: Unauthorized' });
      if (p.startsWith('/webhooks/')) {
        const [, , id, tok, , mid] = p.split('/');
        if (tok !== `tok${id}`) return json(401, { message: 'Invalid Webhook Token' });
        const th = u.searchParams.get('thread_id');
        if (req.method === 'POST') {
          if (th && th === goneThread) return json(404, { message: 'Unknown Channel', code: 10003 });
          if (parsed?.thread_name) return json(200, { id: `8${++msgN}`, channel_id: String(7900 + ++threadN), webhook_id: id });
          return json(200, { id: `8${++msgN}`, channel_id: th || '600', webhook_id: id });
        }
        if (req.method === 'PATCH' || req.method === 'DELETE') return mid ? json(200, { id: mid }) : (res.writeHead(204), res.end());
      }
      if (auth !== `Bot ${TOKEN}`) return json(401, { message: '401: Unauthorized' });
      if (p === '/gateway/bot') return json(200, { url: fbase.replace('http', 'ws') + '/gw' });
      if (p === '/users/@me/guilds') return json(200, [{ id: '111', name: 'Fake Guild', icon: null }]);
      if (p === '/guilds/111') return json(200, { id: '111', name: 'Fake Guild' });
      if (p === '/guilds/111/channels') return json(200, [{ id: '222', type: 0, name: 'General', position: 0 }, { id: '600', type: 15, name: 'Help', position: 1, available_tags: [{ id: 't1', name: 'Bug' }, { id: 't2', name: 'Idea' }] }]);
      if (p === '/guilds/111/roles' || p === '/guilds/111/emojis') return json(200, []);
      const one = /^\/channels\/(\d+)$/.exec(p);
      if (one && req.method === 'GET') return THREADS[one[1]] ? json(200, THREADS[one[1]]) : json(200, { id: one[1], type: 0, name: 'x' });
      if (one && req.method === 'PATCH') return json(200, { id: one[1], ...parsed });
      if (/^\/channels\/\d+\/webhooks$/.test(p) && req.method === 'POST') { const id = String(7000 + ++hookN); return json(200, { id, token: `tok${id}` }); }
      if (/^\/channels\/\d+\/messages\/\d+$/.test(p) && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      json(404, { message: 'Unknown' });
    });
  });
  const wss = new WebSocketServer({ server, path: '/gw' });
  wss.on('connection', ws => {
    gw.add(ws);
    ws.on('close', () => gw.delete(ws));
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }));
    ws.on('message', raw => {
      const m = JSON.parse(String(raw));
      if (m.op === 2) ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { id: '900', username: 'TestBot' } } }));
      if (m.op === 1) ws.send(JSON.stringify({ op: 11 }));
    });
  });
  return server;
}
let seq = 1;
const dispatch = (t, d) => { for (const ws of gw) ws.send(JSON.stringify({ op: 0, t, s: ++seq, d })); };

let inst, base, B;
const clients = [];
test.before(async () => {
  fake = fakeServer();
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  fbase = `http://127.0.0.1:${fake.address().port}`;
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  B = require('../src/bridge/bridge');
  require('../src/bridge/platform')._test.set('discord', { api: fbase, cdn: fbase, media: /^http:\/\/127\.0\.0\.1:\d+\// });
});
test.after(async () => { clients.forEach(c => c.close()); await inst.close(); for (const ws of gw) ws.terminate(); fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); const a = api(base, r.body.session), post = a.post; a.post = (p, b) => { if (/\/(messages|posts)$/.test(p)) { require('../src/messages')._sendLimit.reset(); require('../src/forums')._makeLimit.reset?.(); } return post(p, b); }; return { ...r.body, a }; };
let alice, sid, forum, wa;
const S = p => `/api/v1/servers/${sid}${p}`;
const hookPosts = () => calls.filter(c => c.method === 'POST' && /^\/webhooks\/\d+\/tok\d+\?wait=true/.test(c.path));

test('setup: a forum here and one over there with the same name link up', async () => {
  alice = await reg('alice');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  sid = (await alice.a.post('/api/v1/servers', { name: 'Bridged', join_policy: 'open' })).body.server.sid;
  forum = (await alice.a.post(S('/channels'), { name: 'help', type: 'forum', config: { tags: [{ name: 'bug' }, { name: 'Idea' }] } })).body.channel;
  wa = await wsClient(base).login(alice.session); clients.push(wa);
  assert.equal((await alice.a.patch('/api/v1/bridge/settings', { discord: { token: TOKEN } })).status, 200);
  await until(async () => (await alice.a.get('/api/v1/bridge/settings')).body.bridges.discord.state === 'ready');
  const st = (await alice.a.put(`/api/v1/bridge/servers/${sid}`, { platform: 'discord', guild_id: '111' })).body;
  const b = st.bridges[0];
  assert.deepEqual(b.links.find(l => l.cid === forum.cid), { cid: forum.cid, ext_channel_id: '600', ext_name: 'Help', hook: true, kind: 'forum' });
  assert.deepEqual(b.ext_channels.map(x => [x.id, x.kind]), [['222', 'text'], ['600', 'forum']]);
  assert.ok(calls.some(c => c.method === 'POST' && c.path === '/channels/600/webhooks'));
});

test('a forum links only to a forum over there, and a text channel never to a forum', async () => {
  const general = (await alice.a.get(S(''))).body.channels.find(c => c.type === 'text').cid;
  assert.equal((await alice.a.put(`/api/v1/bridge/servers/${sid}/channels/${general}`, { platform: 'discord', ext_channel_id: '600' })).body.error, 'text_channels_only');
  assert.equal((await alice.a.put(`/api/v1/bridge/servers/${sid}/channels/${forum.cid}`, { platform: 'discord', ext_channel_id: '222' })).body.error, 'forum_channels_only');
});

let fromThere;
test('Discord -> here: a thread\'s first message makes the post (title + tags by name), the next ones go into it', async () => {
  dispatch('THREAD_CREATE', THREADS[700]);
  dispatch('MESSAGE_CREATE', { id: '5001', channel_id: '700', guild_id: '111', type: 0, author: { id: '42', username: 'zed' }, content: 'it crashes' });
  const made = await wa.waitFor(f => f.type === 'chat_forum_post' && f.created && f.post.name === 'From Discord');
  fromThere = made.post.cid;
  assert.deepEqual(made.post.post.tags.map(t => t.name), ['bug']);
  await wa.waitFor(f => f.type === 'chat_message' && f.message.channel === fromThere && f.message.body === 'it crashes');
  dispatch('MESSAGE_CREATE', { id: '5002', channel_id: '700', guild_id: '111', type: 0, author: { id: '43', username: 'amy' }, content: 'same here' });
  await wa.waitFor(f => f.type === 'chat_message' && f.message.channel === fromThere && f.message.body === 'same here');
  await B.idle();
  const posts = (await alice.a.get(`/api/v1/channels/${forum.cid}/posts`)).body.posts;
  assert.equal(posts.filter(x => x.name === 'From Discord').length, 1); // one post, not one per message
  assert.ok(!hookPosts().some(c => c.body?.content === 'it crashes')); // never sent back
});

test('here -> Discord: a reply in that post goes into its thread; edits and deletes name the thread', async () => {
  const m = (await alice.a.post(`/api/v1/channels/${fromThere}/messages`, { message: 'try turning it off' })).body.message;
  const c = await until(() => hookPosts().find(x => x.body?.content === 'try turning it off'));
  assert.match(c.path, /&thread_id=700$/);
  assert.equal(c.body.thread_name, undefined);
  await B.idle();
  await alice.a.patch(`/api/v1/messages/${m.id}`, { message: 'try turning it off and on' });
  await until(() => calls.find(x => x.method === 'PATCH' && /^\/webhooks\/\d+\/tok\d+\/messages\/8\d+\?thread_id=700$/.test(x.path)));
  await B.idle();
  await alice.a.del(`/api/v1/messages/${m.id}`);
  await until(() => calls.find(x => x.method === 'DELETE' && /^\/webhooks\/\d+\/tok\d+\/messages\/8\d+\?thread_id=700$/.test(x.path)));
});

let fromHere;
test('here -> Discord: a new post makes a thread (title + tags by name); its replies follow into that thread', async () => {
  const tags = (await alice.a.get(S(''))).body.channels.find(c => c.cid === forum.cid).tags;
  const r = await alice.a.post(`/api/v1/channels/${forum.cid}/posts`, { name: 'Ideas thread', message: 'what if', tags: [tags.find(t => t.name === 'Idea').id] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  fromHere = r.body.cid;
  const open = await until(() => hookPosts().find(x => x.body?.content === 'what if'));
  assert.equal(open.body.thread_name, 'Ideas thread');
  assert.deepEqual(open.body.applied_tags, ['t2']);
  assert.ok(!/thread_id=/.test(open.path));
  await B.idle();
  const thread = String(7900 + threadN);
  await alice.a.post(`/api/v1/channels/${fromHere}/messages`, { message: 'like this' });
  const next = await until(() => hookPosts().find(x => x.body?.content === 'like this'));
  assert.match(next.path, new RegExp(`thread_id=${thread}$`));
  assert.equal(next.body.thread_name, undefined);
  // their reply over there lands in the same post (not a new one)
  dispatch('MESSAGE_CREATE', { id: '5003', channel_id: thread, guild_id: '111', type: 0, author: { id: '42', username: 'zed' }, content: 'love it' });
  await wa.waitFor(f => f.type === 'chat_message' && f.message.channel === fromHere && f.message.body === 'love it');
  // and our own webhook's posts in the thread never come back
  dispatch('MESSAGE_CREATE', { id: next.body.id || '899', channel_id: thread, guild_id: '111', type: 0, webhook_id: '7001', author: { id: '7001', username: 'alice' }, content: 'like this' });
  await sleep(100); await B.idle();
  const msgs = (await alice.a.get(`/api/v1/channels/${fromHere}/messages`)).body.messages;
  assert.equal(msgs.filter(x => x.body === 'like this').length, 1);
});

test('renames go both ways, and the echo of our own change changes nothing', async () => {
  await alice.a.patch(`/api/v1/channels/${fromHere}`, { name: 'Ideas (sorted)', locked: true });
  const thread = String(7900 + threadN);
  const patch = await until(() => calls.find(x => x.method === 'PATCH' && x.path === `/channels/${thread}`));
  assert.equal(patch.body.name, 'Ideas (sorted)');
  assert.equal(patch.body.locked, true);
  dispatch('THREAD_UPDATE', { id: '700', type: 11, parent_id: '600', name: 'Crash on start', applied_tags: ['t1', 't2'], thread_metadata: { locked: false } });
  const up = await wa.waitFor(f => f.type === 'chat_forum_post' && !f.created && f.post.cid === fromThere);
  assert.equal(up.post.name, 'Crash on start');
  assert.deepEqual(up.post.post.tags.map(t => t.name).sort(), ['Idea', 'bug']);
  await B.idle();
  assert.ok(!calls.some(x => x.method === 'PATCH' && x.path === '/channels/700')); // a change from there isn't sent back
});

test('a thread deleted over there: the post stays, and its next message starts a new thread', async () => {
  dispatch('THREAD_DELETE', { id: '700', type: 11, parent_id: '600', guild_id: '111' });
  await sleep(100);
  await alice.a.post(`/api/v1/channels/${fromThere}/messages`, { message: 'still here' });
  const c = await until(() => hookPosts().find(x => x.body?.content === 'still here'));
  assert.equal(c.body.thread_name, 'Crash on start');
  assert.ok(!/thread_id=/.test(c.path));
  await B.idle();
  // the same when Discord says the thread is gone only when we post
  goneThread = String(7900 + threadN);
  await alice.a.post(`/api/v1/channels/${fromThere}/messages`, { message: 'and again' });
  const again = await until(() => hookPosts().filter(x => x.body?.content === 'and again').find(x => x.body.thread_name));
  assert.equal(again.body.thread_name, 'Crash on start');
  await B.idle();
});

test('a thread under a text channel stays over there', async () => {
  const before = (await alice.a.get(`/api/v1/channels/${forum.cid}/posts`)).body.posts.length;
  dispatch('MESSAGE_CREATE', { id: '5009', channel_id: '710', guild_id: '111', type: 0, author: { id: '42', username: 'zed' }, content: 'side talk' });
  await sleep(150); await B.idle();
  assert.equal((await alice.a.get(`/api/v1/channels/${forum.cid}/posts`)).body.posts.length, before);
  const general = (await alice.a.get(S(''))).body.channels.find(c => c.type === 'text').cid;
  assert.ok(!(await alice.a.get(`/api/v1/channels/${general}/messages`)).body.messages.some(x => x.body === 'side talk'));
});
