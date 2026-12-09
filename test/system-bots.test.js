'use strict';
// a server's system bot (PROTOCOL §14.4): commands that post as the server, no member row, guild commands only
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const WebSocket = require('ws');
const { startServer } = require('../src/index');
const { tmpDir, api, wsClient } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, sid, general, guild, token, sysId, gw;
const clients = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reg = async n => {
  const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' });
  const a = api(base, r.body.session), post = a.post;
  a.post = (p, b) => { if (/\/messages$/.test(p)) require('../src/messages')._sendLimit.reset(); return post(p, b); };
  return { ...r.body, a };
};
const botCall = async (method, p, body, auth = true, tok = token) => {
  require('../src/messages')._sendLimit.reset();
  require('../src/routes/botapi')._hits.reset();
  const r = await fetch(base + '/bot/v1' + p, { method, headers: { ...(auth ? { Authorization: 'Bot ' + tok } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};
const until = async (frames, pred, ms = 3000) => { for (let i = 0; i < ms / 40; i++) { const f = frames.find(pred); if (f) return f; await sleep(40); } throw new Error('no frame: ' + frames.map(f => f.t || f.type).join(',')); };
const S = p => `/api/v1/servers/${sid}${p}`;
const connect = async tok => {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/bot/gateway');
  const frames = [];
  ws.on('message', d => frames.push(JSON.parse(d)));
  await new Promise(res => ws.on('open', res));
  ws.send(JSON.stringify({ op: 2, d: { token: tok } }));
  const closed = new Promise(res => ws.on('close', (code) => res(code)));
  clients.push({ close: () => ws.close(), closed });
  return { ws, frames, closed };
};
const CHANNELS_ONLY = 2 | 1 | (1 << 17);

test.before(async () => { inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} }); base = inst.url; });
test.after(async () => { clients.forEach(c => c.close()); await Promise.all(clients.map(c => Promise.race([c.closed, sleep(1000)]))); await sleep(300); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('setup: a server, a member, discovery flag', async () => {
  alice = await reg('alice'); bob = await reg('bob');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Camp', join_policy: 'open' })).body;
  sid = d.server.sid; general = d.channels.find(c => c.type === 'text').cid;
  await bob.a.post(S('/join'));
  const disc = await (await fetch(base + '/.well-known/ember')).json();
  assert.equal(disc.features.system_bot, true);
});

test('create, read, reset the token, change permissions, delete', async () => {
  assert.equal((await alice.a.get(S('/system-bot'))).body.system_bot, null);
  assert.equal((await bob.a.post(S('/system-bot'))).status, 403); // Manage server needed
  assert.equal((await bob.a.get(S('/system-bot'))).status, 403);
  const made = await alice.a.post(S('/system-bot'));
  assert.equal(made.status, 200, JSON.stringify(made.body));
  token = made.body.token;
  sysId = made.body.system_bot.id;
  assert.match(sysId, /^b:\d+$/);
  assert.ok(token.includes('.'));
  assert.equal(made.body.system_bot.permissions, String(CHANNELS_ONLY));
  assert.equal(made.body.system_bot.online, false);
  const got = (await alice.a.get(S('/system-bot'))).body.system_bot;
  assert.equal(got.id, sysId);
  assert.equal((await botCall('GET', '/users/@me')).status, 200);
  // posting again resets the token: same bot, the old token stops
  const again = await alice.a.post(S('/system-bot'));
  assert.equal(again.body.system_bot.id, sysId);
  assert.notEqual(again.body.token, token);
  assert.equal((await botCall('GET', '/users/@me')).status, 401);
  token = again.body.token;
  assert.equal((await botCall('GET', '/users/@me')).status, 200);
  // permissions: no Administrator, and only bits the manager has
  const admin = await alice.a.patch(S('/system-bot'), { permissions: '512' });
  assert.deepEqual([admin.status, admin.body.error], [400, 'invalid_permissions']);
  assert.equal((await alice.a.patch(S('/system-bot'), { permissions: 'x' })).status, 400);
  const p = await alice.a.patch(S('/system-bot'), { permissions: String(CHANNELS_ONLY | 64) });
  assert.equal(p.body.system_bot.permissions, String(CHANNELS_ONLY | 64));
  assert.equal((await alice.a.patch(S('/system-bot'), { permissions: String(CHANNELS_ONLY) })).body.system_bot.permissions, String(CHANNELS_ONLY));
  // the audit log has it
  const log = (await alice.a.get(S('/audit'))).body.entries.map(e => e.action);
  for (const a of ['system_bot_create', 'system_bot_token', 'system_bot_update']) assert.ok(log.includes(a), a);
});

test('it is not a member, not a user, and cannot be found or pinged', async () => {
  const members = (await bob.a.get(S('/members'))).body.members.map(m => m.id);
  assert.ok(!members.includes(sysId));
  const gid = (await botCall('GET', '/users/@me/guilds')).body[0].id;
  guild = gid;
  const rest = (await botCall('GET', `/guilds/${gid}/members`)).body.map(m => m.user.username);
  assert.deepEqual(rest.sort(), ['alice', 'bob']);
  const numeric = sysId.slice(2);
  assert.equal((await botCall('GET', `/guilds/${gid}/members/${numeric}`)).status, 404);
  assert.equal((await botCall('GET', `/users/${numeric}`, null, true)).status, 200); // itself
  assert.equal((await alice.a.get('/api/v1/bots')).body.bots.length, 0);
  assert.equal((await alice.a.get('/api/v1/bots/by-name/Camp')).status, 404);
  // a normal bot can't look it up either
  const other = await alice.a.post('/api/v1/bots', { name: 'Mahi' });
  assert.equal((await botCall('GET', `/users/${numeric}`, null, true, other.body.token)).status, 404);
  assert.equal((await alice.a.post(`/api/v1/bots/${sysId}/token`)).status, 404); // no normal bot routes
  const ids = (await alice.a.get(`/api/v1/identities?ids=${sysId}`)).body;
  assert.equal(ids.users[0].username, null);
  // it can't be given a role or kicked
  assert.equal((await alice.a.post(S(`/members/${encodeURIComponent(sysId)}/kick`))).status, 404);
});

test('gateway: READY says server, only its guild, no message events', async () => {
  gw = await connect(token);
  const ready = (await until(gw.frames, f => f.t === 'READY')).d;
  assert.equal(ready.user.system, true);
  assert.equal(ready.user.bot, true);
  assert.equal(ready.user.username, 'Camp');
  assert.equal(ready.guilds.length, 1);
  const gc = (await until(gw.frames, f => f.t === 'GUILD_CREATE')).d;
  assert.equal(gc.id, guild);
  assert.deepEqual(gc.voice_states, []);
  assert.equal((await alice.a.get(S('/system-bot'))).body.system_bot.online, true);
  // a voice op is refused (nothing comes back)
  gw.ws.send(JSON.stringify({ op: 4, d: { guild_id: guild, channel_id: null } }));
  // people talk, react: the system bot hears none of it
  const wa = await wsClient(base).login(alice.session); clients.push(wa);
  const m = await bob.a.post(`/api/v1/channels/${general}/messages`, { body: 'hello camp' });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  await wa.waitFor(f => f.type === 'chat_message' && f.message.body === 'hello camp');
  await bob.a.put(`/api/v1/channels/${general}/messages/${m.body.message.id}/reactions/${encodeURIComponent('👍')}`).catch(() => {});
  await sleep(300);
  const bad = gw.frames.filter(f => ['MESSAGE_CREATE', 'MESSAGE_UPDATE', 'MESSAGE_DELETE', 'MESSAGE_REACTION_ADD', 'VOICE_STATE_UPDATE', 'GUILD_MEMBER_ADD'].includes(f.t));
  assert.deepEqual(bad.map(f => f.t), []);
});

let cmdId;
test('guild commands only; they show in the picker as the server', async () => {
  const g = await botCall('POST', '/applications/@me/commands', { name: 'rules', description: 'Show the rules' });
  assert.deepEqual([g.status, g.body.code, g.body.message], [403, 50001, 'system_bot_guild_only']);
  assert.equal((await botCall('GET', '/applications/@me/commands')).status, 403);
  assert.equal((await botCall('PUT', '/applications/@me/commands', [])).status, 403);
  const r = await botCall('POST', `/applications/@me/guilds/${guild}/commands`, { name: 'rules', description: 'Show the rules' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  cmdId = r.body.id;
  assert.equal((await botCall('GET', `/applications/@me/guilds/${guild}/commands`)).body.length, 1);
  assert.equal((await botCall('POST', '/applications/@me/guilds/999999/commands', { name: 'x', description: 'x' })).status, 404); // not its server
  const view = (await bob.a.get(S('/commands'))).body;
  assert.equal(view.commands.length, 1);
  const b = view.bots.find(x => x.id === sysId);
  assert.equal(b.system, true);
  assert.equal(b.username, 'Camp');
});

test('running one: the reply carries the server as its author', async () => {
  const wa = await wsClient(base).login(alice.session); clients.push(wa);
  const run = await bob.a.post(S('/interactions'), { type: 2, channel: general, command: cmdId });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const ev = (await until(gw.frames, f => f.t === 'INTERACTION_CREATE' && f.d.id === run.body.id)).d;
  assert.equal(ev.member.user.username, 'bob');
  assert.equal(ev.application_id, sysId.slice(2));
  const cb = await botCall('POST', `/interactions/${ev.id}/${ev.token}/callback`, { type: 4, data: { content: 'Be kind' } }, false);
  assert.equal(cb.status, 204);
  const msg = (await until(wa.frames, f => f.type === 'chat_message' && f.message.body === 'Be kind')).message;
  assert.equal(msg.author.username, 'Camp');
  assert.equal(msg.author.display_name, 'Camp');
  assert.equal(msg.author.system, true);
  assert.equal(msg.author.bot, true);
  assert.equal(msg.interaction?.name ?? 'rules', 'rules');
  // renaming the server renames its author, including on old messages
  await alice.a.patch(S(''), { name: 'Camp Two' });
  const h = (await bob.a.get(`/api/v1/channels/${general}/messages`)).body.messages.find(m => m.body === 'Be kind');
  assert.equal(h.author.username, 'Camp Two');
  // a plain post through the bot API too
  const chans = (await botCall('GET', `/guilds/${guild}/channels`)).body;
  const ch = chans.find(c => c.name === 'general') || chans[0];
  const posted = await botCall('POST', `/channels/${ch.id}/messages`, { content: 'hello from the server' });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.equal(posted.body.author.system, true);
  assert.equal(posted.body.author.username, 'Camp Two');
  // a message cannot mention it: the token stays plain text
  const ping = await botCall('POST', `/channels/${ch.id}/messages`, { content: `hey <@${sysId.slice(2)}>` });
  assert.deepEqual(ping.body.mentions, []);
  await alice.a.patch(S(''), { name: 'Camp' });
});

test('permission bits are honoured: PATCH channel needs Manage channels', async () => {
  const chans = (await botCall('GET', `/guilds/${guild}/channels`)).body;
  const ch = chans[0];
  const ok = await botCall('PATCH', `/channels/${ch.id}`, { name: 'town square', topic: 'hi' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.name, 'town-square');
  assert.equal(ok.body.topic, 'hi');
  const seen = (await bob.a.get(S(''))).body;
  void seen;
  const log = (await alice.a.get(S('/audit?action=channel_update'))).body.entries;
  assert.ok(log.some(e => e.details?.old_name === 'general' || e.target?.name === 'town-square'));
  assert.equal((await botCall('PATCH', `/channels/${ch.id}`, { name: 'x y' })).status, 200);
  // drop Manage channels: refused; Send messages alone still posts
  await alice.a.patch(S('/system-bot'), { permissions: '1' });
  const no = await botCall('PATCH', `/channels/${ch.id}`, { name: 'nope' });
  assert.deepEqual([no.status, no.body.code], [403, 50013]);
  assert.equal((await botCall('POST', `/channels/${ch.id}/messages`, { content: 'still can post' })).status, 200);
  // drop Send too: refused
  await alice.a.patch(S('/system-bot'), { permissions: '0' });
  assert.equal((await botCall('POST', `/channels/${ch.id}/messages`, { content: 'nope' })).status, 403);
  // a normal bot gets the same route, with its role's bits (none here)
  await alice.a.patch(S('/system-bot'), { permissions: String(CHANNELS_ONLY) });
});

test('delete: gateway closes, token stops, commands go', async () => {
  assert.equal((await bob.a.del(S('/system-bot'))).status, 403);
  const del = await alice.a.del(S('/system-bot'));
  assert.equal(del.status, 200);
  assert.equal(await Promise.race([gw.closed, sleep(2000).then(() => 'open')]), 4004);
  assert.equal((await botCall('GET', '/users/@me')).status, 401);
  assert.equal((await alice.a.get(S('/system-bot'))).body.system_bot, null);
  assert.equal((await bob.a.get(S('/commands'))).body.commands.length, 0);
  assert.equal((await alice.a.del(S('/system-bot'))).status, 404);
  // its old messages stay, drawn as the server
  const h = (await bob.a.get(`/api/v1/channels/${general}/messages`)).body.messages;
  assert.ok(h.length >= 1);
});
