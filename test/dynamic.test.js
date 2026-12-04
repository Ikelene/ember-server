'use strict';
// Plugins and dynamic channels (PROTOCOL §18): a plugin connects, gets linked from the channel's own page, draws it, hears what people
// press there (checked first), and turns it into a chat for everyone who has it open, without anyone reloading.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { startServer } = require('../src/index');
const { tmpDir, api, wsClient } = require('./helpers');
const { EmberPlugin } = require('../scripts/example-plugin');
const U = require('../src/plugins/ui');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, sid, wa, wb, ch, p;
const clients = [], plugins = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout'); await sleep(25); } }
const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); assert.equal(r.status, 200); return { ...r.body, a: api(base, r.body.session) }; };
const plugin = o => { const x = new EmberPlugin({ url: base, app: { id: 'demo', name: 'Demo', icon: 'puzzle', version: '1.0' }, name: 'Demo plugin', about: 'A test', reconnect: false, ...o }); x.on('problem', () => {}); plugins.push(x); return x; };
const next = (x, ev) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('no ' + ev)), 4000); x.once(ev, d => { clearTimeout(t); res(d); }); });
const S = q => `/api/v1/servers/${sid}${q}`;
const D = q => `/api/v1/dynamic/channels/${ch.cid}${q}`;

test.before(async () => {
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  require('../src/plugins/gateway')._test.set({ listMinAge: 0 });
  alice = await reg('alice'); bob = await reg('bob');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  sid = (await alice.a.post('/api/v1/servers', { name: 'Place', join_policy: 'open' })).body.server.sid;
  await bob.a.post(S('/join'));
  wa = await wsClient(base).login(alice.session); wb = await wsClient(base).login(bob.session); clients.push(wa, wb);
});
test.after(async () => { plugins.forEach(x => x.close()); clients.forEach(c => c.close()); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a channel without a plugin shows a page to link one, to managers only', async () => {
  assert.equal((await api(base).get('/.well-known/ember')).body.features.dynamic_ui, 1);
  ch = (await alice.a.post(S('/channels'), { name: 'plugin', type: 'dynamic' })).body.channel;
  assert.equal(ch.type, 'dynamic');
  assert.equal(ch.config.plugin, null);
  assert.ok(!(await bob.a.get(S(''))).body.channels.some(c => c.cid === ch.cid));
  assert.equal((await bob.a.get(D(''))).status, 404);
  const r = (await alice.a.get(D(''))).body;
  assert.equal(r.view.mode, 'ui');
  assert.ok(U.find(r.view.body, '$pair'));
  assert.match(JSON.stringify(r.view), /ember server http:/);
  // a plugin connects: the page hears about it
  p = plugin();
  const ready = await p.connect();
  assert.equal(ready.v, 2); assert.deepEqual(ready.channels, []); assert.equal(ready.linked, null);
  await wa.waitFor(f => f.type === 'dynamic_refresh' && f.channel === ch.cid);
  const item = await until(async () => U.find((await alice.a.get(D(''))).body.view.body, '$pair').node.items.find(x => x.value === p.iid));
  assert.equal(item.title, 'Demo plugin');
  assert.equal(item.badges[0].text, p.tag);
  // picking it links it and gives it the channel
  const attached = next(p, 'channel');
  const done = await alice.a.post(D('/action'), { id: '$pair', value: p.iid });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await attached).cid, ch.cid);
  assert.equal(p.linked.server_name, 'Place');
  assert.match((await alice.a.get(D(''))).body.view.body[0].title, /Waiting for Demo plugin/);
});

test('it draws the channel; people see it live and only what is theirs', async () => {
  await assert.rejects(p.show(ch.cid, { mode: 'ui', body: [{ type: 'html', html: '<b>' }] }), e => e.code === 'bad_view' && e.path === 'view.body[0].type');
  await assert.rejects(p.show('c0000000000', { mode: 'ui', body: [] }), e => e.code === 'unknown_channel');
  await p.show(ch.cid, { mode: 'ui', body: [
    { type: 'form', id: 'f', children: [{ type: 'input', id: 'name', required: true, max_length: 5 }, { type: 'number', id: 'n', min: 1, max: 3 }, { type: 'select', id: 's', options: ['a', 'b'] }, { type: 'toggle', id: 't' }, { type: 'button', id: 'go', label: 'Go' }] },
    { type: 'button', id: 'off', label: 'Off', disabled: true }, { type: 'card', only: 'managers', title: 'Secret', children: [{ type: 'button', id: 'stop', label: 'Stop' }, { type: 'log', id: 'con' }] },
  ] });
  // bob can see the channel now, without a reload
  await wb.waitFor(f => f.type === 'chat_channels_update' && f.channels.some(c => c.cid === ch.cid && c.config.mode === 'ui'));
  const theirs = await wb.waitFor(f => f.type === 'dynamic_view' && f.channel === ch.cid);
  assert.equal(JSON.stringify(theirs.view).includes('Secret'), false);
  assert.ok(JSON.stringify((await wa.waitFor(f => f.type === 'dynamic_view' && f.channel === ch.cid)).view).includes('Secret'));
  assert.equal(JSON.stringify((await bob.a.get(D(''))).body).includes('Secret'), false);
  assert.equal((await bob.a.get(D(''))).body.plugin.name, 'Demo plugin');
  assert.equal((await bob.a.post(`/api/v1/channels/${ch.cid}/messages`, { message: 'hi' })).status, 403); // not a chat
});

test('what people press is checked before the plugin hears it', async () => {
  const heard = [];
  p.onAction = a => { heard.push(a); return a.id === 'go' && a.values.name === 'no' ? { errors: { name: 'Taken.' } } : { toast: 'Done', reset: true }; };
  const go = values => bob.a.post(D('/action'), { id: 'go', values });
  assert.deepEqual((await go({})).body, { error: 'invalid_values', errors: { name: 'This is needed.' } });
  assert.deepEqual(Object.keys((await go({ name: 'toolong', n: 9, s: 'c' })).body.errors), ['name', 'n', 's']);
  assert.equal((await bob.a.post(D('/action'), { id: 'stop' })).status, 404);  // it's for managers
  assert.equal((await bob.a.post(D('/action'), { id: 'off' })).body.error, 'action_disabled');
  assert.equal((await bob.a.post(D('/action'), { id: '$settings' })).status, 403);
  assert.equal(heard.length, 0);
  const r = await go({ name: 'bob', n: '2', s: 'b', extra: 'x' });
  assert.deepEqual(r.body, { ok: true, toast: { text: 'Done', tone: 'success' }, reset: true });
  assert.deepEqual(heard[0].values, { name: 'bob', n: 2, s: 'b', t: false });
  assert.equal(heard[0].user.username, 'bob'); assert.equal(heard[0].user.manager, false);
  assert.deepEqual((await go({ name: 'no' })).body, { ok: false, errors: { name: 'Taken.' } });
  // what managers press goes in the plugin log
  assert.equal((await alice.a.post(D('/action'), { id: 'stop' })).status, 200);
  const log = (await alice.a.get(`/api/v1/plugins/servers/${sid}/audit`)).body.entries;
  assert.equal(log[0].command, 'Stop'); assert.equal(log[0].status, 'ok'); assert.equal(log[0].user.username, 'alice');
  assert.equal((await bob.a.get(`/api/v1/plugins/servers/${sid}/audit`)).status, 403);
});

test('logs: lines stream to who sees the log, a key changes a line', async () => {
  p.log('con', [{ text: 'one' }, { key: 'k', text: 'running', label: 'CMD' }]);
  const f = await wa.waitFor(x => x.type === 'dynamic_log' && x.channel === ch.cid);
  assert.deepEqual(f.lines.map(l => l.text), ['one', 'running']);
  p.log('con', [{ key: 'k', text: 'done' }]);
  await wa.waitFor(x => x.type === 'dynamic_log' && x.lines[0].text === 'done' && x.lines[0].seq === f.lines[1].seq);
  assert.deepEqual((await alice.a.get(D(''))).body.logs.con.lines.map(l => l.text), ['one', 'done']);
  assert.equal((await alice.a.get(D('/logs/con?before=2'))).body.lines.length, 1);
  assert.equal((await bob.a.get(D('/logs/con'))).status, 404);
  assert.ok(!wb.frames.some(x => x.type === 'dynamic_log'));
});

test('a personal view covers the channel for one person', async () => {
  p.onAction = a => (a.id === 'mine' ? { view: null } : { view: { mode: 'ui', body: [{ type: 'button', id: 'mine', label: 'Back' }] } });
  await bob.a.post(D('/action'), { id: 'go', values: { name: 'x' } });
  const f = await wb.waitFor(x => x.type === 'dynamic_view' && x.personal);
  assert.equal(f.view.body[0].id, 'mine');
  assert.equal((await bob.a.get(D(''))).body.personal.view.body[0].id, 'mine');
  assert.equal((await alice.a.get(D(''))).body.personal, null);
  assert.equal((await bob.a.post(D('/action'), { id: 'mine' })).status, 200);
  await wb.waitFor(x => x.type === 'dynamic_view' && x.personal && x.view === null);
  assert.equal((await alice.a.post(D('/action'), { id: 'mine' })).status, 404);
});

test('the same channel turns into a chat for everyone at once', async () => {
  await p.remember(ch.cid, { kind: 'chat' });
  await p.show(ch.cid, { mode: 'chat', settings: true, placeholder: 'Talk', notice: 'Hello', header: [{ type: 'badge', text: 'Up' }] });
  const id = await p.say(ch.cid, { author: { name: 'Steve @everyone', color: '#FFAA00', avatar: 'https://example.net/a.png', badges: [{ text: 'VIP', color: '#ffaa00' }, 'survival'] }, text: 'hi @everyone', ui: [{ type: 'button', id: 'like', label: 'Like' }] });
  await wb.waitFor(f => f.type === 'chat_channels_update' && f.channels.some(c => c.cid === ch.cid && c.config.mode === 'chat' && c.can_post));
  await wb.waitFor(f => f.type === 'dynamic_view' && !f.personal && f.view?.mode === 'chat');
  const m = (await wb.waitFor(f => f.type === 'chat_message' && f.message.id === id.id)).message;
  assert.equal(m.body, 'hi @​everyone');
  assert.equal(m.author.bridge, 'demo'); assert.equal(m.author.pfp, 'https://example.net/a.png');
  assert.deepEqual(m.app.badges, [{ text: 'VIP', color: '#ffaa00' }, { text: 'survival' }]);
  assert.equal(m.app.color, '#ffaa00');
  const esc = await p.say(ch.cid, { author: { name: 'x' }, text: '**a\\_b\\\\**' });
  assert.equal((await wb.waitFor(f => f.type === 'chat_message' && f.message.id === esc.id)).message.body, '**a\u200b_\u200bb\\**');
  // a button on it
  p.onAction = async a => { await p.editMessage(a.message, { ui: [{ type: 'badge', text: 'Liked' }] }); return {}; };
  assert.equal((await bob.a.post(`/api/v1/dynamic/messages/${m.id}/action`, { id: 'like' })).status, 200);
  const e = await wb.waitFor(f => f.type === 'chat_message_update' && f.message.id === m.id);
  assert.equal(e.message.app.ui[0].text, 'Liked'); assert.equal(e.message.edited_at, null); assert.equal(e.message.body, m.body);
  // what people write goes to the plugin, its own messages don't come back
  const got = next(p, 'message');
  const sent = (await bob.a.post(`/api/v1/channels/${ch.cid}/messages`, { message: '**hey** you' })).body.message;
  const g = await got;
  assert.equal(g.author.username, 'bob'); assert.equal(g.text, '**hey** you'); assert.deepEqual(g.segments, [{ text: 'hey', b: true }, { text: ' you' }]);
  const edited = next(p, 'messageEdit'), gone = next(p, 'messageDelete');
  await bob.a.patch(`/api/v1/messages/${sent.id}`, { message: 'changed' });
  assert.equal((await edited).text, 'changed');
  await bob.a.del(`/api/v1/messages/${sent.id}`);
  assert.equal((await gone).id, sent.id);
  // only its own
  await assert.rejects(p.editMessage(sent.id, { text: 'x' }), x => x.code === 'message_not_found');
  await p.deleteMessage(m.id);
  await wb.waitFor(f => f.type === 'chat_message_delete' && f.id === m.id);
  // read only
  await p.show(ch.cid, { mode: 'chat', readonly: true });
  await until(async () => (await bob.a.post(`/api/v1/channels/${ch.cid}/messages`, { message: 'hi' })).status === 403);
  await p.show(ch.cid, { mode: 'ui', body: [] });
  await until(async () => (await bob.a.get(D(''))).body.view.mode === 'ui');
  await assert.rejects(p.say(ch.cid, { text: 'x' }), x => x.code === 'not_a_chat');
});

test('the newest of many views wins, and it is kept while the plugin is away', async () => {
  const n = wb.frames.length;
  await Promise.all(Array.from({ length: 30 }, (_, i) => p.show(ch.cid, { mode: 'ui', body: [{ type: 'text', text: `v${i}` }] })));
  await wb.waitFor(f => f.type === 'dynamic_view' && f.view?.body?.[0]?.text === 'v29');
  assert.ok(wb.frames.slice(n).filter(f => f.type === 'dynamic_view').length <= 3);
  p.close();
  await wb.waitFor(f => f.type === 'dynamic_status' && f.channel === ch.cid && f.online === false);
  const r = (await bob.a.get(D(''))).body;
  assert.equal(r.online, false); assert.equal(r.view.body[0].text, 'v29');
  // it comes back with the same key: the channel and its state are there
  const again = plugin(); again.key = p.key; again.iid = p.iid; again.tag = p.tag;
  const ready = await again.connect();
  assert.equal(ready.linked.server_name, 'Place');
  assert.deepEqual(ready.channels.map(c => [c.cid, c.state, c.drawn]), [[ch.cid, { kind: 'chat' }, true]]);
  p = again;
});

test('channel settings only pick the plugin; unlinking takes the channel away from everyone else', async () => {
  const c1 = (await alice.a.patch(`/api/v1/channels/${ch.cid}`, { config: { access: 'managers', mode: 'chat', state: { hacked: 1 } } })).body.channel;
  assert.equal(c1.config.mode, 'ui'); assert.equal(c1.config.access, 'everyone'); assert.equal(c1.config.state, undefined);
  assert.equal((await alice.a.patch(`/api/v1/channels/${ch.cid}`, { config: { plugin: 'g0123456789abcdef' } })).body.error, 'plugin_not_linked');
  const gone = next(p, 'detached');
  assert.equal((await alice.a.patch(`/api/v1/channels/${ch.cid}`, { config: { plugin: null } })).body.channel.config.plugin, null);
  assert.equal(await gone, ch.cid);
  assert.equal((await bob.a.get(D(''))).status, 404);
  // the list of the ones already here gives it back, with what it remembered
  const back = next(p, 'channel');
  assert.equal((await alice.a.post(D('/action'), { id: '$use', value: p.iid })).status, 200);
  assert.deepEqual((await back).state, { kind: 'chat' });
  const list = (await alice.a.get(`/api/v1/plugins/servers/${sid}`)).body.plugins;
  assert.deepEqual(list.map(x => [x.iid, x.app.id, x.online, x.linked_by]), [[p.iid, 'demo', true, 'alice']]);
  const un = next(p, 'unlinked');
  assert.equal((await bob.a.del(`/api/v1/plugins/servers/${sid}/${p.iid}`)).status, 403);
  assert.equal((await alice.a.del(`/api/v1/plugins/servers/${sid}/${p.iid}`)).status, 200);
  assert.equal((await un).username, 'alice');
  // a code links it again, into this channel
  const r = (await alice.a.post(D('/action'), { id: '$code' })).body;
  assert.equal(r.ok, true);
  const code = /ember link ([0-9A-Z-]{9})/.exec(JSON.stringify((await alice.a.get(D(''))).body.view))[1];
  const at = next(p, 'channel');
  assert.equal((await p.link('NOPE-NOPE')).error, 'invalid_code');
  assert.equal((await p.link(code)).ok, true);
  assert.equal((await at).cid, ch.cid);
});

test('a plugin can\'t say it is a part of Ember', async () => {
  await assert.rejects(plugin({ app: { id: 'discord', name: 'Discord' } }).connect(), e => e.code === 4009);
});

test('views: bad ones are refused with where (unit)', () => {
  const bad = (view, path) => assert.throws(() => U.cleanView(view), e => e.code === 'bad_view' && e.extra.path === path, path);
  bad({ mode: 'x' }, 'view.mode');
  bad({ mode: 'ui' }, 'view.body');
  bad({ mode: 'ui', body: [{ type: 'button', label: 'x' }] }, 'view.body[0]');
  bad({ mode: 'ui', body: [{ type: 'button', label: 'x', url: 'javascript:alert(1)' }] }, 'view.body[0].url');
  bad({ mode: 'ui', body: [{ type: 'input', id: 'a' }, { type: 'input', id: 'a' }] }, 'view.body[1].id');
  bad({ mode: 'ui', body: [{ type: 'button', id: '$x', label: 'x' }] }, 'view.body[0].id');
  bad({ mode: 'ui', body: [{ type: 'constructor' }] }, 'view.body[0].type');
  let deep = { type: 'text', text: 'x' }; for (let i = 0; i < 12; i++) deep = { type: 'column', children: [deep] };
  assert.throws(() => U.cleanView({ mode: 'ui', body: [deep] }), e => /nested deeper/.test(e.extra.message));
  assert.throws(() => U.cleanView({ mode: 'ui', body: Array.from({ length: 400 }, () => ({ type: 'divider' })) }), e => /at most 300/.test(e.extra.message));
  assert.deepEqual(U.cleanView({ mode: 'ui', body: [{ type: 'text', text: [{ text: 'a', b: true, color: '#FF0000', onclick: 'x' }], style: 'x' }] }).body, [{ type: 'text', text: [{ text: 'a', color: '#ff0000', b: true }] }]);
  const own = icon => U.cleanView({ mode: 'ui', body: [{ type: 'card', image: 'plugin:icon' }] }, icon).body[0].image; // the plugin's own icon
  assert.equal(own('https://x.example/i.png'), 'https://x.example/i.png'); assert.equal(own(null), undefined);
  assert.throws(() => U.cleanMessageExtras({ ui: [{ type: 'badge', text: 'x', only: 'managers' }] }), e => e.extra.path === 'message.ui[0].only');
});
