'use strict';
// Bridged members (src/bridge/members.js, PROTOCOL §16.8) against local fakes of Discord and a Matrix homeserver:
// the member intents are asked for only while switched on and dropped when the gateway refuses them (4014), a linked guild is
// asked for its people once (op 8), statuses / activities / joins / leaves follow, the bot itself is hidden, a big guild lists
// only who is online, a server can hide members or just their status, only its members see them, avatars are re-hosted lazily
// and only for people listed; Matrix rooms' joined members with presence.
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
delete process.env.EMBER_MATRIX_TOKEN;
delete process.env.EMBER_MATRIX_HOMESERVER;
const dir = tmpDir();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const TOKEN = 'good.discord.token-WXYZ', MTOKEN = 'syt_good_matrix_token_WXYZ', MBOT = '@emberbot:fake.test';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout'); await sleep(25); } }

// ---- fake Discord ----
const idents = [], ops8 = [], calls = [], gw = new Set();
let refuseMembers = false, fake, fbase;
const user = (id, username, extra = {}) => ({ id, username, global_name: null, avatar: null, ...extra });
const GUILD_MEMBERS = [
  { user: user('42', 'zed', { global_name: 'Zed', avatar: 'abc123' }), nick: 'Zeddy' },
  { user: user('43', 'quiet') },
  { user: user('44', 'helper', { bot: true }) },
  { user: user('900', 'TestBot', { bot: true }) }, // the bridge's own bot: never listed
];
const PRESENCES = [{ user: { id: '42' }, status: 'dnd', activities: [{ type: 4, name: 'Custom Status', state: 'busy coding' }, { type: 0, name: 'Minecraft', details: 'Survival' }] }];
let seq = 1;
const send = (ws, t, d) => ws.send(JSON.stringify({ op: 0, t, s: ++seq, d }));
const dispatch = (t, d) => { for (const ws of gw) send(ws, t, d); };
function fakeServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, auth = req.headers.authorization || null;
    const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    calls.push({ method: req.method, path: p });
    if (p.startsWith('/avatars/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (auth !== `Bot ${TOKEN}`) return json(401, { message: '401: Unauthorized' });
    if (p === '/users/@me') return json(200, { id: '900', username: 'TestBot' });
    if (p === '/gateway/bot') return json(200, { url: fbase.replace('http', 'ws') + '/gw' });
    if (p === '/users/@me/guilds') return json(200, [{ id: '111', name: 'Fake Guild', icon: null }]);
    if (p === '/guilds/111') return json(200, { id: '111', name: 'Fake Guild' });
    if (p === '/guilds/111/channels') return json(200, [{ id: '222', type: 0, name: 'General', position: 1 }, { id: '223', type: 0, name: 'elsewhere', position: 2 }]);
    if (p === '/guilds/111/members/77') return json(200, { nick: null, user: user('77', 'latecomer') });
    if (/^\/channels\/\d+\/webhooks$/.test(p)) return json(200, { id: '7001', token: 'tok7001' });
    json(404, { message: 'Unknown' });
  });
  const wss = new WebSocketServer({ server, path: '/gw' });
  wss.on('connection', ws => {
    gw.add(ws);
    ws.on('close', () => gw.delete(ws));
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }));
    ws.on('message', raw => {
      const m = JSON.parse(String(raw));
      if (m.op === 2) {
        idents.push(m.d);
        if (refuseMembers && (m.d.intents & 2)) return ws.close(4014, 'Disallowed intent(s)');
        send(ws, 'READY', { session_id: `s${idents.length}`, user: { id: '900', username: 'TestBot' } });
        send(ws, 'GUILD_CREATE', { id: '111', name: 'Fake Guild', member_count: 4, members: [], presences: [] });
      }
      if (m.op === 1) ws.send(JSON.stringify({ op: 11 }));
      if (m.op === 8) { ops8.push(m.d); send(ws, 'GUILD_MEMBERS_CHUNK', { guild_id: m.d.guild_id, members: GUILD_MEMBERS, presences: PRESENCES, chunk_index: 0, chunk_count: 1 }); }
    });
  });
  return server;
}

// ---- fake Matrix homeserver (just enough: whoami, joined rooms + members, sync, media) ----
const ROOM = '!gen:fake.test';
let mfake, mbase, batch = 1;
const mqueue = [], mwaiters = [];
function mpush(body) { const w = mwaiters.shift(); body = { next_batch: `s${++batch}`, ...body }; if (w) w(body); else mqueue.push(body); }
const joinedMembers = { [MBOT]: { display_name: 'Ember' }, '@ana:other.test': { display_name: 'Ana', avatar_url: 'mxc://other.test/anapic' }, '@bo:other.test': { display_name: 'Bo' } };
function matrixServer() {
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname), auth = req.headers.authorization || null;
    const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (p === '/.well-known/matrix/client') return json(404, {});
    if (p.startsWith('/_matrix/client/v1/media/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (auth !== `Bearer ${MTOKEN}`) return json(401, { errcode: 'M_UNKNOWN_TOKEN' });
    const v3 = p.replace('/_matrix/client/v3', '');
    if (v3 === '/account/whoami') return json(200, { user_id: MBOT });
    if (v3 === '/joined_rooms') return json(200, { joined_rooms: [ROOM] });
    if (v3 === `/rooms/${ROOM}/joined_members`) return json(200, { joined: joinedMembers });
    if (v3 === `/rooms/${ROOM}/state/m.room.name/`) return json(200, { name: 'General' });
    if (/^\/rooms\/[^/]+\/state\//.test(v3)) return json(404, { errcode: 'M_NOT_FOUND' });
    if (v3 === '/sync') {
      if (!u.searchParams.get('since')) return json(200, { next_batch: `s${batch}` });
      if (mqueue.length) return json(200, mqueue.shift());
      const w = b => { clearTimeout(t); json(200, b); };
      const t = setTimeout(() => { const i = mwaiters.indexOf(w); if (i >= 0) mwaiters.splice(i, 1); json(200, { next_batch: `s${batch}` }); }, 150);
      mwaiters.push(w);
      res.on('close', () => { const i = mwaiters.indexOf(w); if (i >= 0) { mwaiters.splice(i, 1); clearTimeout(t); } });
      return undefined;
    }
    return json(404, { errcode: 'M_UNRECOGNIZED' });
  });
}

let inst, base, PL, MB, MX;
const clients = [];
test.before(async () => {
  fake = fakeServer(); mfake = matrixServer();
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  await new Promise(r => mfake.listen(0, '127.0.0.1', r));
  fbase = `http://127.0.0.1:${fake.address().port}`;
  mbase = `http://127.0.0.1:${mfake.address().port}`;
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  PL = require('../src/bridge/platform');
  MB = require('../src/bridge/members');
  MX = require('../src/bridge/matrix');
  PL._test.set('discord', { api: fbase, cdn: fbase, media: /^http:\/\/127\.0\.0\.1:\d+\// });
});
test.after(async () => {
  clients.forEach(c => c.close()); await inst.close(); for (const ws of gw) ws.terminate();
  MX._test.allowLocal(false); mwaiters.splice(0).forEach(w => w({ next_batch: 'end' }));
  fake.close(); mfake.closeAllConnections?.(); mfake.close(); fs.rmSync(dir, { recursive: true, force: true });
});

const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); return { ...r.body, a: api(base, r.body.session) }; };
let alice, bob, carol, sid, general, wb;
const list = async (who = bob) => (await who.a.get(`/api/v1/servers/${sid}/bridged-members`));
const discordOf = async () => (await list()).body.bridges.find(b => b.platform === 'discord');

test('setup', async () => {
  alice = await reg('alice'); bob = await reg('bob'); carol = await reg('carol');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Bridged', join_policy: 'open' })).body;
  sid = d.server.sid; general = d.channels.find(c => c.type === 'text').cid;
  await bob.a.post(`/api/v1/servers/${sid}/join`);
  wb = await wsClient(base).login(bob.session); clients.push(wb);
});

test('members off: the gateway asks for the old intents only, and the list says why it is empty', async () => {
  assert.equal((await alice.a.patch('/api/v1/bridge/settings', { discord: { token: TOKEN } })).status, 200);
  await until(() => idents.length === 1);
  assert.equal(idents[0].intents & (2 | 256), 0);
  const st = await alice.a.put(`/api/v1/bridge/servers/${sid}`, { platform: 'discord', guild_id: '111' });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.bridges[0].show_members, true); // a server shows them unless it says no
  assert.equal(st.body.bridges[0].show_presence, true);
  assert.equal(st.body.bridges[0].members, 'off');
  const d = await discordOf();
  assert.equal(d.unavailable, 'members_off');
  assert.deepEqual(d.members, []);
  assert.deepEqual(d.channels, [general]);
  assert.equal(ops8.length, 0);
});

test('a gateway that refuses the member intents (4014) carries on without them', async () => {
  refuseMembers = true;
  const r = await alice.a.patch('/api/v1/bridge/settings', { discord: { members: true } });
  assert.equal(r.status, 200);
  await until(() => idents.length >= 3); // with them (closed 4014), then again without
  assert.ok(idents[1].intents & 2 && idents[1].intents & 256);
  assert.equal(idents[2].intents & (2 | 256), 0);
  await until(async () => (await alice.a.get('/api/v1/bridge/settings')).body.bridges.discord.state === 'ready');
  assert.equal((await alice.a.get('/api/v1/bridge/settings')).body.bridges.discord.members, 'intents_refused');
  assert.equal((await discordOf()).unavailable, 'intents_refused');
});

test('with the intents: the linked guild is asked once (op 8) and its people are listed, the bot itself hidden', async () => {
  refuseMembers = false;
  await alice.a.patch('/api/v1/bridge/settings', { discord: { members: false } });
  await alice.a.patch('/api/v1/bridge/settings', { discord: { members: true } }); // switched on again: identify again
  await until(() => idents.length >= 4 && (idents.at(-1).intents & 258) === 258); // (the switched-off client may be replaced before it identifies)
  await until(() => ops8.length === 1);
  assert.deepEqual(ops8[0], { guild_id: '111', query: '', limit: 0, presences: true });
  const d = await until(async () => { const x = await discordOf(); return x.members.length ? x : null; });
  assert.equal(d.unavailable, undefined);
  assert.equal(d.guild_name, 'Fake Guild');
  assert.equal(d.platform_name, 'Discord');
  assert.equal(d.big, false);
  const byId = Object.fromEntries(d.members.map(m => [m.id, m]));
  assert.deepEqual(Object.keys(byId).sort(), ['discord:42', 'discord:43', 'discord:44']);
  const zed = byId['discord:42'];
  assert.equal(zed.name, 'Zeddy');
  assert.equal(zed.username, 'zed');
  assert.equal(zed.status, 'dnd');
  assert.equal(zed.custom_status, 'busy coding');
  assert.deepEqual(zed.activity, { type: 'playing', name: 'Minecraft', detail: 'Survival' });
  assert.equal(zed.url, 'https://discord.com/users/42');
  assert.match(zed.avatar, /\/api\/v1\/bridge\/avatars\/[0-9a-f]{24}$/);
  assert.equal(byId['discord:43'].status, 'offline');
  assert.equal(byId['discord:43'].avatar, null);
  assert.equal(byId['discord:44'].bot, true);
  // another look doesn't ask Discord again
  await discordOf(); await sleep(100);
  assert.equal(ops8.length, 1);
});

test('avatars are re-hosted the first time they are looked at, and only for people listed', async () => {
  const zed = (await discordOf()).members.find(m => m.id === 'discord:42');
  const before = calls.filter(c => c.path.startsWith('/avatars/42/')).length;
  const r = await fetch(zed.avatar.replace(/^https?:\/\/[^/]+/, base), { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location'), /\/uploads\/bridge\/avatars\/discord_42_abc123\.png$/);
  assert.equal(calls.filter(c => c.path.startsWith('/avatars/42/')).length, before + 1);
  await fetch(zed.avatar.replace(/^https?:\/\/[^/]+/, base), { redirect: 'manual' });
  assert.equal(calls.filter(c => c.path.startsWith('/avatars/42/')).length, before + 1); // kept
  assert.equal((await fetch(`${base}/api/v1/bridge/avatars/0123456789abcdef01234567`)).status, 404);
});

test('statuses, activities, joins and leaves arrive live as chat_bridged_presence', async () => {
  dispatch('PRESENCE_UPDATE', { guild_id: '111', user: { id: '43' }, status: 'online', activities: [{ type: 2, name: 'Spotify', details: 'A Song' }] });
  dispatch('PRESENCE_UPDATE', { guild_id: '111', user: { id: '900' }, status: 'online', activities: [] }); // the bot: ignored
  dispatch('GUILD_MEMBER_ADD', { guild_id: '111', user: user('45', 'newbie'), nick: null });
  dispatch('GUILD_MEMBER_REMOVE', { guild_id: '111', user: { id: '44' } });
  await until(() => MB._rosters.get('discord:111')?.members.has('45') && !MB._rosters.get('discord:111')?.members.has('44'));
  MB.flush();
  const f = await wb.waitFor(x => x.type === 'chat_bridged_presence' && x.members.some(m => m.id === 'discord:43'));
  assert.equal(f.server, sid);
  assert.equal(f.platform, 'discord');
  const quiet = f.members.find(m => m.id === 'discord:43');
  assert.equal(quiet.status, 'online');
  assert.deepEqual(quiet.activity, { type: 'listening', name: 'Spotify', detail: 'A Song' });
  assert.ok(f.members.some(m => m.id === 'discord:45' && m.name === 'newbie'));
  assert.ok(!f.members.some(m => m.id === 'discord:900'));
  assert.deepEqual(f.gone, ['discord:44']);
  // someone we never had, coming online: looked up once
  dispatch('PRESENCE_UPDATE', { guild_id: '111', user: { id: '77' }, status: 'idle', activities: [] });
  await until(() => MB._rosters.get('discord:111')?.members.get('77')?.status === 'idle');
  assert.equal((await discordOf()).members.find(m => m.id === 'discord:77').name, 'latecomer');
});

test('only the server\'s members see them; Manage server can hide their status, or them', async () => {
  assert.equal((await list(carol)).status, 403);
  assert.equal((await bob.a.patch(`/api/v1/bridge/servers/${sid}/members`, { platform: 'discord', show_presence: false })).status, 403);
  const st = await alice.a.patch(`/api/v1/bridge/servers/${sid}/members`, { platform: 'discord', show_presence: false });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.bridges[0].show_presence, false);
  await wb.waitFor(x => x.type === 'chat_bridged_members_stale' && x.platform === 'discord');
  const d = await discordOf();
  assert.equal(d.presence, false);
  assert.ok(d.members.length);
  assert.ok(d.members.every(m => m.status === undefined && m.activity === undefined && m.custom_status === undefined));
  await alice.a.patch(`/api/v1/bridge/servers/${sid}/members`, { platform: 'discord', show_members: false });
  assert.equal(await discordOf(), undefined);
  await alice.a.patch(`/api/v1/bridge/servers/${sid}/members`, { platform: 'discord', show_members: true, show_presence: true });
  assert.ok((await discordOf()).members.length);
});

test('a big guild lists only who is online', async () => {
  const r = MB._rosters.get('discord:111');
  const was = r.count;
  r.count = MB.BIG + 1;
  const d = await discordOf();
  assert.equal(d.big, true);
  assert.ok(d.members.length);
  assert.ok(d.members.every(m => m.status && m.status !== 'offline'));
  // and someone going offline there leaves the list
  dispatch('PRESENCE_UPDATE', { guild_id: '111', user: { id: '43' }, status: 'offline', activities: [] });
  await until(() => r.members.get('43').status === 'offline');
  MB.flush();
  const f = await wb.waitFor(x => x.type === 'chat_bridged_presence' && x.gone.includes('discord:43'));
  assert.ok(!f.members.some(m => m.id === 'discord:43'));
  r.count = was;
});

test('activityOf: custom status text and the first activity', () => {
  assert.deepEqual(MB.activityOf([{ type: 4, state: 'hi' }]), { custom_status: 'hi' });
  assert.deepEqual(MB.activityOf([{ type: 1, name: 'Twitch' }, { type: 3, name: 'TV' }]), { activity: { type: 'streaming', name: 'Twitch' } });
  assert.deepEqual(MB.activityOf(null), {});
});

test('Matrix: the linked rooms\' joined members, with presence from /sync', async () => {
  MX._test.allowLocal(true);
  const ok = await alice.a.patch('/api/v1/bridge/settings', { matrix: { homeserver: mbase, token: MTOKEN } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await until(async () => (await alice.a.get('/api/v1/bridge/settings')).body.bridges.matrix.state === 'ready');
  const st = await alice.a.put(`/api/v1/bridge/servers/${sid}`, { platform: 'matrix', guild_id: 'rooms' });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  const mx = async () => (await list()).body.bridges.find(b => b.platform === 'matrix');
  const m = await mx();
  assert.deepEqual(m.channels, [general]); // "General" == "general"
  const byId = Object.fromEntries(m.members.map(x => [x.id, x]));
  assert.deepEqual(Object.keys(byId).sort(), ['matrix:@ana:other.test', 'matrix:@bo:other.test']); // not the bot
  assert.equal(byId['matrix:@ana:other.test'].name, 'Ana');
  assert.equal(byId['matrix:@ana:other.test'].url, 'https://matrix.to/#/@ana:other.test');
  assert.match(byId['matrix:@ana:other.test'].avatar, /\/api\/v1\/bridge\/avatars\//);
  assert.equal(byId['matrix:@bo:other.test'].status, null); // the homeserver hasn't said: no dot
  const pic = await fetch(byId['matrix:@ana:other.test'].avatar.replace(/^https?:\/\/[^/]+/, base), { redirect: 'manual' });
  assert.equal(pic.status, 302);
  // presence + someone joining and leaving
  mpush({ presence: { events: [{ type: 'm.presence', sender: '@bo:other.test', content: { presence: 'unavailable', status_msg: 'afk' } }] } });
  await until(() => MB._rosters.get(`matrix:${require('../src/db').get('SELECT id FROM communities WHERE sid = ?', sid).id}`)?.members.get('@bo:other.test')?.status === 'idle');
  mpush({ rooms: { join: { [ROOM]: { timeline: { events: [
    { type: 'm.room.member', state_key: '@cy:other.test', sender: '@cy:other.test', event_id: '$j1', content: { membership: 'join', displayname: 'Cy' } },
    { type: 'm.room.member', state_key: '@ana:other.test', sender: '@ana:other.test', event_id: '$l1', content: { membership: 'leave' } },
  ] } } } } });
  const after = await until(async () => { const x = await mx(); return x.members.some(p => p.id === 'matrix:@cy:other.test') && !x.members.some(p => p.id === 'matrix:@ana:other.test') ? x : null; });
  const bo = after.members.find(p => p.id === 'matrix:@bo:other.test');
  assert.equal(bo.status, 'idle');
  assert.equal(bo.custom_status, 'afk');
  MB.flush();
  await wb.waitFor(x => x.type === 'chat_bridged_presence' && x.platform === 'matrix' && x.gone.includes('matrix:@ana:other.test'));
});
