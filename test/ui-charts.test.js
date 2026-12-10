'use strict';
// Dynamic UI: charts, sparklines, stat tiles, role/channel/member pickers, duration and datetime inputs (PROTOCOL §18.4)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { startServer } = require('../src/index');
const { tmpDir, api } = require('./helpers');
const { EmberPlugin } = require('../scripts/example-plugin');
const U = require('../src/plugins/ui');

const clean = nodes => U.cleanMessageExtras({ ui: nodes }).ui;
const view = body => U.cleanView({ mode: 'ui', body });
const bad = (nodes, path) => assert.throws(() => clean(nodes), e => e.code === 'bad_view' && (!path || e.extra.path === path), path);

test('chart: good shapes are cleaned, unknown fields dropped', () => {
  const [c] = clean([{ type: 'chart', kind: 'bar', title: 'Messages', labels: ['Mon', 'Tue'], series: [{ name: 'a', values: [1, 2.5], tone: 'success', junk: 1 }, { name: 'b', values: [3, 4], color: '#AABBCC' }], stacked: true, horizontal: true, height: 'large', y_label: 'msgs', format: 'percent', junk: true }]);
  assert.deepEqual(c, { type: 'chart', kind: 'bar', title: 'Messages', labels: ['Mon', 'Tue'], series: [{ name: 'a', values: [1, 2.5], tone: 'success' }, { name: 'b', values: [3, 4], color: '#aabbcc' }], stacked: true, horizontal: true, height: 'large', y_label: 'msgs', format: 'percent' });
  // horizontal is bar only, stacked is bar / area only
  const [l] = clean([{ type: 'chart', kind: 'line', labels: ['a'], series: [{ name: 's', values: [1] }], horizontal: true, stacked: true }]);
  assert.equal(l.horizontal, undefined); assert.equal(l.stacked, undefined);
  assert.equal(clean([{ type: 'chart', kind: 'area', labels: ['a'], series: [{ name: 's', values: [1] }], stacked: true }])[0].stacked, true);
  assert.equal(clean([{ type: 'chart', kind: 'pie', labels: ['a', 'b'], series: [{ values: [1, 2] }], y_label: 'x' }])[0].y_label, undefined);
  assert.equal(clean([{ type: 'chart', kind: 'pie', labels: ['a'], series: [{ values: [1] }] }])[0].series[0].name, 'Series 1');
});
test('chart: bad shapes are refused with the path', () => {
  const ok = { type: 'chart', kind: 'bar', labels: ['a', 'b'], series: [{ name: 's', values: [1, 2] }] };
  bad([{ ...ok, kind: undefined }], 'message.ui[0].kind');
  bad([{ ...ok, kind: 'donut' }], 'message.ui[0].kind');
  bad([{ ...ok, labels: [] }], 'message.ui[0].labels');
  bad([{ ...ok, labels: Array.from({ length: 201 }, (_, i) => String(i)) }], 'message.ui[0].labels');
  bad([{ ...ok, series: [] }], 'message.ui[0].series');
  bad([{ ...ok, series: Array.from({ length: 7 }, () => ({ name: 'x', values: [1, 2] })) }], 'message.ui[0].series');
  bad([{ ...ok, series: [{ name: 's', values: [1] }] }], 'message.ui[0].series[0].values');   // not one per label
  bad([{ ...ok, series: [{ name: 's', values: [1, NaN] }] }], 'message.ui[0].series[0].values[1]');
  bad([{ ...ok, series: [{ name: 's', values: [1, Infinity] }] }], 'message.ui[0].series[0].values[1]');
  bad([{ ...ok, series: [{ name: 's', values: [1, '2'] }] }], 'message.ui[0].series[0].values[1]');
  bad([{ ...ok, series: [{ name: 's', values: [1, null] }] }], 'message.ui[0].series[0].values[1]');
  bad([{ ...ok, series: [{ name: 's', values: [1, 2], tone: 'pink' }] }], 'message.ui[0].series[0].tone');
  bad([{ ...ok, height: 'huge' }], 'message.ui[0].height');
  bad([{ ...ok, format: 'hex' }], 'message.ui[0].format');
  bad([{ ...ok, kind: 'pie', series: [{ values: [1, 2] }, { values: [1, 2] }] }], 'message.ui[0].series');
  bad([{ ...ok, kind: 'pie', labels: Array.from({ length: 13 }, (_, i) => String(i)), series: [{ values: Array(13).fill(1) }] }], 'message.ui[0].labels');
  bad([{ ...ok, kind: 'pie', series: [{ values: [1, -2] }] }], 'message.ui[0].series[0].values[1]');
  // long labels / names are cut, not refused
  const [c] = clean([{ ...ok, labels: ['x'.repeat(100), 'y'], series: [{ name: 'n'.repeat(100), values: [1, 2] }] }]);
  assert.equal(c.labels[0].length, 40); assert.equal(c.series[0].name.length, 40);
});
test('sparkline and stat', () => {
  assert.deepEqual(clean([{ type: 'sparkline', values: [1, 2, 3], tone: 'accent', label: 'Week', value_text: '+12%', x: 1 }])[0], { type: 'sparkline', values: [1, 2, 3], tone: 'accent', label: 'Week', value_text: '+12%' });
  bad([{ type: 'sparkline', values: [1] }], 'message.ui[0].values');
  bad([{ type: 'sparkline', values: Array(201).fill(1) }], 'message.ui[0].values');
  bad([{ type: 'sparkline', values: [1, NaN] }], 'message.ui[0].values[1]');
  bad([{ type: 'sparkline' }], 'message.ui[0].values');
  const [s] = clean([{ type: 'stat', label: 'Messages', value: '1,204', delta: '+12%', tone: 'success', icon: 'message-circle', values: [1, 2, 3, 4] }]);
  assert.deepEqual(s, { type: 'stat', label: 'Messages', value: '1,204', delta: '+12%', tone: 'success', icon: 'message-circle', values: [1, 2, 3, 4] });
  assert.equal(clean([{ type: 'stat', label: 'x', value: 'y'.repeat(99) }])[0].value.length, 40);
  bad([{ type: 'stat', value: '1' }], 'message.ui[0].label');
  bad([{ type: 'stat', label: 'x' }], 'message.ui[0].value');
  bad([{ type: 'stat', label: 'x', value: '1', values: [1, Infinity] }], 'message.ui[0].values[1]');
  bad([{ type: 'stat', label: 'x', value: '1', tone: 'blue' }], 'message.ui[0].tone');
  // inside a grid, like a dashboard
  assert.equal(clean([{ type: 'grid', columns: 3, children: [{ type: 'stat', label: 'a', value: '1' }, { type: 'stat', label: 'b', value: '2' }] }])[0].children.length, 2);
});

test('pickers: source instead of options, multiple, min / max', () => {
  const [s, m, cb] = view([
    { type: 'select', id: 'r', source: 'roles', include_everyone: true, value: 'r1' },
    { type: 'select', id: 'ch', source: 'channels', multiple: true, min: 1, max: 3, value: ['a', 'b'] },
    { type: 'checkboxes', id: 'v', source: 'voice_channels', options: ['ignored'] },
  ]).body;
  assert.equal(s.source, 'roles'); assert.equal(s.include_everyone, true); assert.deepEqual(s.options, []); assert.equal(s.value, 'r1');
  assert.equal(m.multiple, true); assert.deepEqual(m.value, ['a', 'b']); assert.equal(m.min, 1); assert.equal(m.max, 3);
  assert.equal(cb.source, 'voice_channels'); assert.deepEqual(cb.options, []);
  assert.throws(() => view([{ type: 'select', id: 'x', source: 'emoji' }]), e => e.extra.path === 'view.body[0].source');
  assert.throws(() => view([{ type: 'select', id: 'x' }]), e => e.extra.path === 'view.body[0].options');
  assert.throws(() => view([{ type: 'radio', id: 'x', source: 'roles' }]), e => e.extra.path === 'view.body[0].options');   // only select and checkboxes
  // a plain multi-select works on its own options
  const [p] = view([{ type: 'select', id: 'p', multiple: true, options: ['a', 'b', 'c'], value: ['a', 'z'], max: 2 }]).body;
  assert.deepEqual(p.value, ['a']);
});
test('pickers: filled for a person, checked when sent back', () => {
  const body = [{ type: 'form', id: 'f', children: [
    { type: 'select', id: 'r', source: 'roles', required: true, value: 'gone' }, { type: 'select', id: 'm', source: 'channels', multiple: true, min: 1, max: 2, value: ['c1', 'cz'] }, { type: 'button', id: 'go', label: 'Go' },
  ] }];
  const nodes = view(body).body;
  const prov = source => (source === 'roles' ? [{ value: 'r1', label: 'Mods', color: '#ff0000' }, { value: 'r2', label: 'Vips' }] : [{ value: 'c1', label: 'general', group: 'Text' }, { value: 'c2', label: 'chat', group: 'Text' }, { value: 'c3', label: 'news' }]);
  const filled = U.fillView({ mode: 'ui', body: nodes }, prov).body[0].children;
  assert.deepEqual(filled[0].options[0], { value: 'r1', label: 'Mods', color: '#ff0000' });
  assert.equal(filled[0].value, undefined);                 // a value that no longer exists is dropped
  assert.deepEqual(filled[1].value, ['c1']);
  assert.equal(nodes[0].children[0].options.length, 0);     // (the stored view is not touched)
  const go = values => U.resolve(nodes, 'go', null, values, prov);
  assert.deepEqual(go({ r: 'r2', m: ['c1', 'c2'] }).values, { r: 'r2', m: ['c1', 'c2'] });
  const errs = values => { try { go(values); } catch (e) { return e.extra.errors; } };
  assert.deepEqual(errs({ m: [] }), { r: 'Pick one.', m: 'Pick at least one.' });
  assert.equal(errs({ r: 'nope', m: ['c1'] }).r, 'Pick one of the options.');
  assert.ok(errs({ r: 'r1', m: ['c1', 'ghost'] }).m);        // a channel that is gone
  assert.equal(errs({ r: 'r1', m: ['c1', 'c2', 'c3'] }).m, 'Pick at most 2.');
});

test('duration input', () => {
  const [d] = view([{ type: 'duration', id: 'd', label: 'Every', value: 90000.4, min: 3600, max: 604800, units: ['weeks', 'hours', 'hours'] }]).body;
  assert.deepEqual([d.min, d.max, d.value, d.units], [3600, 604800, 90000, ['hours', 'weeks']]);
  assert.deepEqual(view([{ type: 'duration', id: 'd' }]).body[0].units, ['hours', 'days', 'weeks']);
  assert.throws(() => view([{ type: 'duration', id: 'd', units: ['years'] }]), e => e.extra.path === 'view.body[0].units[0]');
  assert.throws(() => view([{ type: 'duration', id: 'd', units: [] }]), e => e.extra.path === 'view.body[0].units');
  assert.throws(() => view([{ type: 'duration', id: 'd', min: 'x' }]), e => e.extra.path === 'view.body[0].min');
  const nodes = [{ ...d, type: 'duration' }, { type: 'button', id: 'go', label: 'Go' }];
  const go = v => U.resolve(nodes, 'go', null, { d: v }).values.d;
  assert.equal(go(7200), 7200); assert.equal(go('7200'), 7200); assert.equal(go(7200.6), 7201);
  for (const v of [60, 604801, 'abc', Infinity, true]) assert.throws(() => go(v), e => e.code === 'invalid_values' && !!e.extra.errors.d, String(v));
  assert.match((() => { try { go(60); } catch (e) { return e.extra.errors.d; } })(), /At least 1 hours/);
});
test('duration input: missing', () => {
  const opt = [{ type: 'duration', id: 'd' }, { type: 'button', id: 'go', label: 'Go' }].map(n => view([n]).body[0]);
  assert.equal(U.resolve(opt, 'go', null, {}).values.d, null);
  const need = [{ type: 'duration', id: 'd', required: true }, { type: 'button', id: 'go', label: 'Go' }].map(n => view([n]).body[0]);
  assert.throws(() => U.resolve(need, 'go', null, {}), e => e.code === 'invalid_values');
});
test('datetime input', () => {
  const [d, t] = view([{ type: 'datetime', id: 'd', value: 1.7e12, min: 1.6e12, max: 1.8e12, mode: 'date' }, { type: 'datetime', id: 't', mode: 'time', value: 3600, min: 0, max: 86399 }]).body;
  assert.equal(d.mode, 'date'); assert.equal(view([{ type: 'datetime', id: 'x' }]).body[0].mode, 'datetime');
  assert.throws(() => view([{ type: 'datetime', id: 'x', mode: 'week' }]), e => e.extra.path === 'view.body[0].mode');
  assert.throws(() => view([{ type: 'datetime', id: 'x', value: 'soon' }]), e => e.extra.path === 'view.body[0].value');
  assert.equal(view([{ type: 'datetime', id: 'x', mode: 'time', value: 999999 }]).body[0].value, 86399);   // clamped
  const nodes = [d, t, { type: 'button', id: 'go', label: 'Go' }];
  assert.deepEqual(U.resolve(nodes, 'go', null, { d: 1.75e12, t: 7200 }).values, { d: 1.75e12, t: 7200 });
  for (const values of [{ d: 1.5e12, t: 1 }, { d: 1.9e12, t: 1 }, { d: 'x', t: 1 }, { d: 1.7e12, t: -5 }, { d: 1.7e12, t: 86400 }]) assert.throws(() => U.resolve(nodes, 'go', null, values), e => e.code === 'invalid_values', JSON.stringify(values));
});

// ---- on a real server: the homeserver lists roles / channels / members, and checks them again
test('a plugin channel lists the server\'s roles, channels and members for each person', async () => {
  process.env.EMBER_ACCOUNTS_MODE = 'local'; delete process.env.EMBER_OWNER;
  const dir = tmpDir(), inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} }), base = inst.url;
  require('../src/plugins/gateway')._test.set({ listMinAge: 0 });
  const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); assert.equal(r.status, 200); return { ...r.body, a: api(base, r.body.session) }; };
  const p = new EmberPlugin({ url: base, app: { id: 'stats', name: 'Stats', icon: 'puzzle', version: '1.0' }, name: 'Stats', about: 'x', reconnect: false });
  p.on('problem', () => {});
  try {
    const alice = await reg('alice'), bob = await reg('bob');
    await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
    const sid = (await alice.a.post('/api/v1/servers', { name: 'Place', join_policy: 'open' })).body.server.sid, S = q => `/api/v1/servers/${sid}${q}`;
    await bob.a.post(S('/join'));
    const mods = (await alice.a.post(S('/roles'), { name: 'Mods', color: '#ff0000' })).body.role.rid;
    await alice.a.post(S('/roles'), { name: 'Hidden' });
    const text = (await alice.a.post(S('/channels'), { name: 'news', category: 'Info' })).body.channel;
    const voice = (await alice.a.post(S('/channels'), { name: 'Lounge', type: 'voice', category: 'Voice channels' })).body.channel;
    const ch = (await alice.a.post(S('/channels'), { name: 'plugin', type: 'dynamic' })).body.channel, D = q => `/api/v1/dynamic/channels/${ch.cid}${q}`;
    // staff-only channel bob can't see
    const secret = (await alice.a.post(S('/channels'), { name: 'staff', category: 'Info' })).body.channel;
    const everyone = (await alice.a.get(S(''))).body.roles.find(r => r.is_default).rid;
    assert.equal((await alice.a.put(`/api/v1/channels/${secret.cid}/perms`, { overwrites: [{ rid: everyone, allow: 0, deny: require('../src/perms').P.VIEW }] })).status, 200);
    await p.connect();
    await alice.a.post(D('/action'), { id: '$pair', value: p.iid });
    await p.show(ch.cid, { mode: 'ui', access: 'everyone', body: [{ type: 'form', id: 'f', children: [
      { type: 'select', id: 'role', source: 'roles', label: 'Role' }, { type: 'select', id: 'roles', source: 'roles', include_everyone: true, multiple: true },
      { type: 'select', id: 'text', source: 'channels' }, { type: 'select', id: 'voice', source: 'voice_channels' }, { type: 'checkboxes', id: 'people', source: 'members' },
      { type: 'duration', id: 'every', value: 3600 }, { type: 'datetime', id: 'at' }, { type: 'button', id: 'go', label: 'Save' },
    ] }] });
    const nodes = async who => Object.fromEntries((await who.a.get(D(''))).body.view.body[0].children.map(n => [n.id, n]));
    const a = await nodes(alice), b = await nodes(bob);
    assert.deepEqual(a.role.options.map(o => o.label).sort(), ['Hidden', 'Mods']);          // no @everyone
    assert.equal(a.role.options.find(o => o.label === 'Mods').color, '#ff0000');
    assert.ok(a.roles.options.some(o => o.label === '@everyone'));
    assert.ok(a.text.options.some(o => o.value === secret.cid) && !b.text.options.some(o => o.value === secret.cid));   // only what they can see
    const news = a.text.options.find(o => o.value === text.cid);
    assert.deepEqual([news.label, news.group], ['news', 'Info']);
    assert.ok(a.voice.options.some(o => o.value === voice.cid) && !a.voice.options.some(o => o.value === text.cid));
    assert.deepEqual(a.people.options.map(o => o.label).sort(), ['alice', 'bob']);
    const sent = values => bob.a.post(D('/action'), { id: 'go', values });
    const heard = new Promise(res => { p.onAction = x => { res(x); return { ok: true }; }; });
    const r = await sent({ role: mods, roles: [mods, everyone], text: text.cid, voice: voice.cid, people: [bob.user?.principal ?? a.people.options[0].value], every: 7200, at: 1.7e12 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const h = await heard;
    assert.equal(h.values.role, mods); assert.deepEqual([...h.values.roles].sort(), [mods, everyone].sort()); assert.equal(h.values.every, 7200); assert.equal(h.values.at, 1.7e12);
    // gone / wrong kind of thing is refused with a message under the input
    const e = (await sent({ role: 'r-nope', text: voice.cid, voice: text.cid, every: 'x' })).body.errors;
    assert.deepEqual(Object.keys(e).sort(), ['every', 'role', 'text', 'voice']);
    assert.equal((await sent({ people: ['u:nobody'] })).body.errors.people.length > 0, true);
  } finally { p.close(); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
test('time: size (a big countdown)', () => {
  const [t] = clean([{ type: 'time', at: 1.8e12, style: 'countdown', size: 'large', label: 'draws in' }]);
  assert.deepEqual(t, { type: 'time', at: 1.8e12, style: 'countdown', size: 'large', label: 'draws in' });
  assert.equal(clean([{ type: 'time', at: 1 }])[0].size, undefined);
  bad([{ type: 'time', at: 1, size: 'huge' }], 'message.ui[0].size');
});
