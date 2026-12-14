'use strict';
// Welcome channels are a setting of text channels (PROTOCOL §6.1), starboards are gone, and a bot can make and draw a channel of its own (§18.13)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const WebSocket = require('ws');
const { startServer } = require('../src/index');
const { tmpDir, api } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, sid, general, bot, token, gw;
const clients = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reg = async n => {
  const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' });
  const a = api(base, r.body.session), post = a.post;
  a.post = (p, b) => { if (/\/messages$/.test(p)) require('../src/messages')._sendLimit.reset(); return post(p, b); };
  return { ...r.body, a };
};
const botCall = async (method, p, body, auth = true) => {
  require('../src/messages')._sendLimit.reset();
  require('../src/routes/botapi')._hits.reset();
  const r = await fetch(base + '/bot/v1' + p, { method, headers: { ...(auth ? { Authorization: 'Bot ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};
const until = async (frames, pred, ms = 3000) => { for (let i = 0; i < ms / 40; i++) { const f = frames.find(pred); if (f) return f; await sleep(40); } throw new Error('no frame: ' + frames.map(f => f.t || f.type || 'op').join(',')); };
const S = p => `/api/v1/servers/${sid}${p}`;
const chan = async cid => (await alice.a.get(S(''))).body.channels.find(c => c.cid === cid);
const texts = async cid => (await alice.a.get(`/api/v1/channels/${cid}/messages`)).body.messages.map(m => m.body);
const rowOf = cid => require('../src/db').get('SELECT * FROM channels WHERE cid = ?', cid);

test.before(async () => { inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} }); base = inst.url; });
test.after(async () => { clients.forEach(c => c.close()); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('setup: a server, two people, a bot with a gateway and Manage channels', async () => {
  alice = await reg('alice'); bob = await reg('bob');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Camp', join_policy: 'open' })).body;
  sid = d.server.sid; general = d.channels.find(c => c.type === 'text').cid;
  await bob.a.post(S('/join'));
  const r = await alice.a.post('/api/v1/bots', { name: 'Starry', description: 'stars' });
  bot = r.body.bot; token = r.body.token;
  await alice.a.post('/api/v1/bots/by-name/starry/add', { sid });
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/bot/gateway');
  const frames = [];
  ws.on('message', d2 => frames.push(JSON.parse(d2)));
  await new Promise(res => ws.on('open', res));
  ws.send(JSON.stringify({ op: 2, d: { token } }));
  await until(frames, f => f.t === 'READY');
  gw = { ws, frames };
  clients.push({ close: () => ws.close() });
});

test('welcome migration: type -> text, welcome on, messages and icon kept, every channel converted', async () => {
  const db = require('../src/db'), C = require('../src/communities');
  const a = (await alice.a.post(S('/channels'), { name: 'hello', type: 'text' })).body.channel;
  const b = (await alice.a.post(S('/channels'), { name: 'hello-two', type: 'text', icon: 'heart' })).body.channel;
  const c3 = (await alice.a.post(S('/channels'), { name: 'hello-chat', type: 'text' })).body.channel;
  assert.equal((await alice.a.post(`/api/v1/channels/${a.cid}/messages`, { message: 'before' })).status, 200);
  const old = { allow_chat: false, join: ['{user} landed', 'Hi {user}'], leave: ['{user} left us'] };
  db.run("UPDATE channels SET type = 'welcome', config = ? WHERE cid = ?", JSON.stringify(old), a.cid);
  db.run("UPDATE channels SET type = 'welcome', config = ? WHERE cid = ?", JSON.stringify({ allow_chat: false, join: [], leave: [] }), b.cid);
  db.run("UPDATE channels SET type = 'welcome', config = ? WHERE cid = ?", JSON.stringify({ allow_chat: true, join: ['Yo {user}'] }), c3.cid);
  assert.deepEqual(C.convertLegacyTypes(), { welcome: 3, starboard: 0 });
  const x = await chan(a.cid);
  assert.equal(x.type, 'text'); assert.equal(x.locked, true); assert.equal(x.icon, 'door-open');
  assert.deepEqual(x.config.welcome, { enabled: true, join_message: '{user} landed\nHi {user}', leave_message: '{user} left us' });
  assert.deepEqual(await texts(a.cid), ['before']);
  const y = await chan(b.cid);
  assert.equal(y.icon, 'heart'); assert.equal(y.config.welcome.enabled, true); assert.equal(y.config.welcome.join_message, '');
  const z = await chan(c3.cid);
  assert.equal(z.locked, false); assert.equal(z.config.welcome.join_message, 'Yo {user}');
  assert.deepEqual(C.convertLegacyTypes(), { welcome: 0, starboard: 0 }); // (again: nothing left)
  for (const ch of [a, b, c3]) await alice.a.del(`/api/v1/channels/${ch.cid}`); // out of the way for the next tests
});

test('the welcome setting: a toggle on a text channel, templates, limits, old clients', async () => {
  const w = (await alice.a.post(S('/channels'), { name: 'arrivals', type: 'text' })).body.channel;
  assert.equal(w.config.welcome, undefined); // (off and empty: not there)
  assert.equal((await alice.a.patch(`/api/v1/channels/${w.cid}`, { config: { welcome: { enabled: true, join_message: 'x'.repeat(501) } } })).body.error, 'welcome_message_too_long');
  const p = await alice.a.patch(`/api/v1/channels/${w.cid}`, { config: { welcome: { enabled: true, join_message: 'Hello {user}, welcome to {server} (#{count})', leave_message: 'Bye {user}' } } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.channel.config.welcome, { enabled: true, join_message: 'Hello {user}, welcome to {server} (#{count})', leave_message: 'Bye {user}' });
  // a save from a client that doesn't know the setting leaves it alone
  assert.equal((await alice.a.patch(`/api/v1/channels/${w.cid}`, { topic: 'door', config: {} })).body.channel.config.welcome.enabled, true);
  const eve = await reg('eve');
  await eve.a.post(S('/join'));
  assert.deepEqual(await texts(w.cid), ['Hello @eve, welcome to Camp (#4)']);
  await eve.a.post(S('/leave'));
  assert.deepEqual(await texts(w.cid), ['Hello @eve, welcome to Camp (#4)', 'Bye @eve']);
  // empty = the default texts; turned off = silence
  await alice.a.patch(`/api/v1/channels/${w.cid}`, { config: { welcome: { enabled: true, join_message: '', leave_message: '' } } });
  const eve2 = await reg('eve2');
  await eve2.a.post(S('/join'));
  assert.equal((await texts(w.cid)).length, 3);
  assert.match((await texts(w.cid))[2], /@eve2/);
  await alice.a.patch(`/api/v1/channels/${w.cid}`, { config: { welcome: { enabled: false } } });
  await eve2.a.post(S('/leave'));
  assert.equal((await texts(w.cid)).length, 3);
  // the general channel never said anything
  assert.deepEqual(await texts(general), []);
  // removed by a moderator (kicked or banned) says goodbye the same way as leaving
  await alice.a.patch(`/api/v1/channels/${w.cid}`, { config: { welcome: { enabled: true, join_message: 'Hi {user}', leave_message: 'Bye {user}' } } });
  for (const [name, q] of [['kim', ''], ['bea', '?ban=1']]) {
    const p = await reg(name);
    await p.a.post(S('/join'));
    assert.equal((await alice.a.del(S(`/members/${p.user.id}${q}`))).status, 200);
    assert.deepEqual((await texts(w.cid)).slice(-2), [`Hi @${name}`, `Bye @${name}`]);
  }
  await alice.a.patch(`/api/v1/channels/${w.cid}`, { config: { welcome: { enabled: false } } });
  // an old client still asking for type "welcome" gets a text channel with the setting on
  const old = (await alice.a.post(S('/channels'), { name: 'old-welcome', type: 'welcome', config: { allow_chat: false, join: ['Hey {user}'], leave: [] } })).body.channel;
  assert.equal(old.type, 'text'); assert.equal(old.locked, true); assert.equal(old.icon, 'door-open');
  assert.deepEqual(old.config.welcome, { enabled: true, join_message: 'Hey {user}', leave_message: '' });
  const old2 = (await alice.a.patch(`/api/v1/channels/${w.cid}`, { type: 'welcome', config: { join: ['Back {user}'] } })).body.channel;
  assert.equal(old2.type, 'text'); assert.equal(old2.config.welcome.join_message, 'Back {user}');
});

test('starboard migration: a plain locked text channel, messages stay, the type is gone', async () => {
  const db = require('../src/db'), C = require('../src/communities');
  const s = (await alice.a.post(S('/channels'), { name: 'best-of', type: 'text' })).body.channel;
  await alice.a.post(`/api/v1/channels/${s.cid}/messages`, { message: 'a starred one' });
  db.run("UPDATE channels SET type = 'starboard', locked = 0, config = ? WHERE cid = ?", JSON.stringify({ watch: [general], min: 3 }), s.cid);
  assert.deepEqual(C.convertLegacyTypes(), { welcome: 0, starboard: 1 });
  const x = await chan(s.cid);
  assert.equal(x.type, 'text'); assert.equal(x.locked, true); assert.equal(x.config.welcome, undefined);
  assert.deepEqual(await texts(s.cid), ['a starred one']);
  assert.equal(rowOf(s.cid).config, '{}');
  assert.equal((await bob.a.post(`/api/v1/channels/${s.cid}/messages`, { message: 'nope' })).status, 403);
  assert.equal(C.CHANNEL_TYPES.includes('starboard'), false);
  assert.equal((await alice.a.post(S('/channels'), { name: 'old-board', type: 'starboard', config: { min: 2 } })).body.channel.type, 'text'); // an old client
  assert.equal((await alice.a.get(`/api/v1/channels/${s.cid}/starboard`)).status, 404);
  // a star is only a reaction now: no board, no event
  const m = (await alice.a.post(`/api/v1/channels/${general}/messages`, { message: 'shiny' })).body.message;
  assert.equal((await bob.a.put(`/api/v1/messages/${m.id}/reactions/${encodeURIComponent('⭐')}`)).status, 200);
});

let dyn, dynRow;
test('a bot makes a text channel, and a dynamic one of its own', async () => {
  const t = await botCall('POST', `/guilds/${(await botCall('GET', '/users/@me/guilds')).body[0].id}/channels`, { name: 'Bot Text', type: 0, topic: 'hi' });
  assert.equal(t.status, 403); // no Manage channels yet
  const role = (await alice.a.post(S('/roles'), { name: 'Bots', permissions: require('../src/perms').P.MANAGE_CHANNELS })).body.role;
  assert.equal((await alice.a.put(S(`/members/${bot.id}/roles/${role.rid}`))).status, 200);
  const gid = (await botCall('GET', '/users/@me/guilds')).body[0].id;
  const text = await botCall('POST', `/guilds/${gid}/channels`, { name: 'Bot Text', type: 0, topic: 'hi' });
  assert.equal(text.status, 201, JSON.stringify(text.body));
  assert.equal(text.body.name, 'bot-text'); assert.equal(text.body.type, 0);
  assert.equal((await chan(text.body.cid)).type, 'text');
  assert.equal((await botCall('POST', `/guilds/${gid}/channels`, { name: 'v', type: 2 })).status, 400);
  const d = await botCall('POST', `/guilds/${gid}/channels`, { name: 'starboard', type: 'dynamic', topic: 'the best messages', parent_id: text.body.id });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  dyn = d.body; dynRow = rowOf(dyn.cid);
  const seen = await chan(dyn.cid);
  assert.equal(seen.type, 'dynamic');
  assert.equal(seen.config.plugin, bot.id); assert.equal(seen.config.bot, bot.id); assert.equal(seen.config.access, 'everyone'); assert.equal(seen.config.plugin_name, 'Starry');
  assert.equal(seen.category, (await chan(text.body.cid)).category);
  // people can't plug a plugin into it or take it over
  assert.equal((await alice.a.patch(`/api/v1/channels/${dyn.cid}`, { config: { plugin: null } })).body.channel.config.plugin, bot.id);
  // before it draws anything
  const open = (await bob.a.get(`/api/v1/dynamic/channels/${dyn.cid}`)).body;
  assert.equal(open.rev, 0); assert.equal(open.online, true); assert.equal(open.plugin.name, 'Starry');
  assert.match(JSON.stringify(open.view), /Waiting for/);
});

test('the bot draws the channel, people see it, a personal view comes back from an action', async () => {
  const view = { mode: 'ui', title: 'Starboard', body: [
    { type: 'heading', text: 'Top stars', level: 2 },
    { type: 'list', id: 'top', items: [{ value: 'm1', title: 'a message', text: '5 stars' }] },
    { type: 'button', id: 'refresh', label: 'Refresh', icon: 'refresh-cw' },
  ] };
  assert.equal((await botCall('PUT', `/channels/${dyn.id}/view`, { view: 'nope' })).status, 400);
  const bad = await botCall('PUT', `/channels/${dyn.id}/view`, { view: { mode: 'ui', body: [{ type: 'button', label: 'no id or url' }] } });
  assert.equal(bad.status, 400); assert.match(bad.body.message, /body/);
  const put = await botCall('PUT', `/channels/${dyn.id}/view`, { view });
  assert.equal(put.status, 200, JSON.stringify(put.body)); assert.equal(put.body.rev, 1);
  assert.equal((await botCall('PUT', `/channels/${dyn.id}/view`, { view })).body.rev, 1); // (the same view costs nothing)
  const got = (await bob.a.get(`/api/v1/dynamic/channels/${dyn.cid}`)).body;
  assert.equal(got.rev, 1); assert.equal(got.view.body[0].text, 'Top stars');
  assert.equal((await botCall('GET', `/channels/${dyn.id}/view`)).body.rev, 1);
  assert.equal((await botCall('PUT', `/channels/${dyn.id}/state`, { state: { since: 1 } })).status, 200);
  assert.deepEqual((await botCall('GET', `/channels/${dyn.id}/view`)).body.state, { since: 1 });
  // somebody else's channel isn't its to draw
  assert.equal((await botCall('PUT', `/channels/${general_id()}/view`, { view })).status, 403);

  // bob presses a button: the bot gets an interaction (type 3, data.ui), answers 7 with a toast and a personal view
  const sent = bob.a.post(`/api/v1/dynamic/channels/${dyn.cid}/action`, { id: 'refresh' });
  const ev = (await until(gw.frames, f => f.t === 'INTERACTION_CREATE' && f.d.data?.ui?.id === 'refresh')).d;
  assert.equal(ev.type, 3); assert.equal(ev.data.custom_id, 'refresh'); assert.equal(ev.data.component_type, 2);
  assert.equal(ev.data.ui.value, null); assert.deepEqual(ev.data.ui.values, {});
  assert.equal(ev.channel_id, dyn.id); assert.equal(ev.guild_id, dyn.guild_id); assert.equal(ev.member.user.username, 'bob'); assert.equal(ev.message, undefined);
  const cb = await fetch(`${base}/bot/v1/interactions/${ev.id}/${ev.token}/callback`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 7, data: { toast: 'Refreshed', view: { mode: 'ui', body: [{ type: 'text', text: 'just for you' }] } } }) });
  assert.equal(cb.status, 204);
  const r = await sent;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.ok, r.body.toast.text], [true, 'Refreshed']);
  const mine = (await bob.a.get(`/api/v1/dynamic/channels/${dyn.cid}`)).body;
  assert.equal(mine.personal.view.body[0].text, 'just for you');
  assert.equal((await alice.a.get(`/api/v1/dynamic/channels/${dyn.cid}`)).body.personal, null);
  // an answer with errors, and one that never comes
  const s2 = bob.a.post(`/api/v1/dynamic/channels/${dyn.cid}/action`, { id: 'refresh' });
  const ev2 = (await until(gw.frames, f => f.t === 'INTERACTION_CREATE' && f.d.id !== ev.id && f.d.data?.ui?.id === 'refresh')).d;
  await fetch(`${base}/bot/v1/interactions/${ev2.id}/${ev2.token}/callback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 6, data: { ok: false, toast: { text: 'nope', tone: 'danger' }, view: null } }) });
  const r2 = await s2;
  assert.deepEqual([r2.body.ok, r2.body.toast.text], [false, 'nope']);
  assert.equal((await bob.a.get(`/api/v1/dynamic/channels/${dyn.cid}`)).body.personal, null);
  // the bot can also draw one person's view itself
  const bobId = (await botCall('GET', `/guilds/${dyn.guild_id}/members`)).body.find(m => m.user.username === 'bob').user.id;
  assert.equal((await botCall('PUT', `/channels/${dyn.id}/view`, { user: bobId, view: { mode: 'ui', body: [{ type: 'text', text: 'hi bob' }] } })).status, 200);
  assert.equal((await bob.a.get(`/api/v1/dynamic/channels/${dyn.cid}`)).body.personal.view.body[0].text, 'hi bob');
});
const general_id = () => require('../src/db').get('SELECT id FROM channels WHERE cid = ?', general).id;

test('a chat view: the bot posts in its own channel with the normal message route', async () => {
  assert.equal((await botCall('PUT', `/channels/${dyn.id}/view`, { view: { mode: 'chat', readonly: true, notice: { tone: 'neutral', text: 'new stars' } } })).status, 200);
  const m = await botCall('POST', `/channels/${dyn.id}/messages`, { content: 'a new star' });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.deepEqual(await texts(dyn.cid), ['a new star']);
  assert.equal((await bob.a.post(`/api/v1/channels/${dyn.cid}/messages`, { message: 'me too' })).status, 403); // readonly: only the bot writes
});

test('reactions: the message carries them (with me) and the bot can list who reacted', async () => {
  const m = (await alice.a.post(`/api/v1/channels/${general}/messages`, { message: 'shiny' })).body.message;
  const gch = general_id();
  for (const u of [bob, alice]) assert.equal((await u.a.put(`/api/v1/messages/${m.id}/reactions/${encodeURIComponent('⭐')}`)).status, 200);
  assert.equal((await bob.a.put(`/api/v1/messages/${m.id}/reactions/${encodeURIComponent('🔥')}`)).status, 200);
  assert.equal((await botCall('PUT', `/channels/${gch}/messages/${m.id}/reactions/${encodeURIComponent('🔥')}/@me`)).status, 204);
  const got = await botCall('GET', `/channels/${gch}/messages/${m.id}`);
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.reactions.map(r => [r.emoji.name, r.emoji.id, r.count, r.me]), [['⭐', null, 2, false], ['🔥', null, 2, true]]);
  const who = await botCall('GET', `/channels/${gch}/messages/${m.id}/reactions/${encodeURIComponent('⭐')}`);
  assert.equal(who.status, 200);
  assert.deepEqual(who.body.map(u => u.username), ['bob', 'alice']);
  assert.deepEqual((await botCall('GET', `/channels/${gch}/messages/${m.id}/reactions/${encodeURIComponent('⭐')}?limit=1`)).body.map(u => u.username), ['bob']);
  assert.deepEqual((await botCall('GET', `/channels/${gch}/messages/${m.id}/reactions/${encodeURIComponent('😀')}`)).body, []);
  assert.equal((await botCall('GET', `/channels/${gch}/messages/99999999/reactions/${encodeURIComponent('⭐')}`)).status, 404);
  // the list endpoint says it too
  const list = await botCall('GET', `/channels/${gch}/messages?limit=5`);
  assert.equal(list.body.find(x => x.id === String(m.id)).reactions.length, 2);
});

test('the bot deletes its channel', async () => {
  assert.equal((await botCall('DELETE', `/channels/${dyn.id}`)).status, 204);
  assert.equal(await chan(dyn.cid), undefined);
  assert.equal((await botCall('PUT', `/channels/${dyn.id}/view`, { view: { mode: 'ui', body: [] } })).status, 404);
});
