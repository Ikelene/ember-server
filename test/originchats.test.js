'use strict';
// originChats' app talking to an Ember server (src/originchats, PROTOCOL §21) against a stand-in for Rotur: the addresses, signing in
// and every way of joining, reading and writing, what each side sees of the other, moderation, and who is kept out.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');
const { tmpDir, api, wsClient } = require('./helpers');

process.env.EMBER_DEV = '1'; // the stand-in is http on this machine
for (const k of ['ACCOUNTS_MODE', 'OWNER', 'MANAGED', 'PUBLIC_URL', 'NOOKARA_URL', 'ORIGINCHATS_HOST', 'TRUST_PROXY']) delete process.env['EMBER_' + k];

const config = require('../src/config');
const rotur = require('../src/rotur');
const X = require('../src/originchats');
const { startServer } = require('../src/index');

const dir = tmpDir(), MIST = '7ebdf483-5b9f-4b70-9edc-a1f2827391f9', JAKE = '11111111-5b9f-4b70-9edc-a1f2827391f9', SAM = '22222222-5b9f-4b70-9edc-a1f2827391f9';
const USERS = { [MIST]: { id: MIST, username: 'Mist', display_name: 'Mist' }, [JAKE]: { id: JAKE, username: 'jake', display_name: 'jake' }, [SAM]: { id: SAM, username: 'sam', display_name: 'sam' } };
let sticker, inst, base, owner, ember, rt, cove, general, host, api1;
const open = [];
test.beforeEach(() => { X.signins.reset(); require('../src/messages')._sendLimit.reset(); }); // (one person at one address does all of this)
test.after(async () => { for (const c of open) c.ws.terminate(); ember?.close(); await inst?.close(); rt?.close(); rt?.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); });

const made = new Map(); // validator -> the key it is for
const mint = (id, key) => { const v = `${id},${crypto.randomBytes(32).toString('hex')}`; made.set(v, key); return v; };
function standIn() {
  return new Promise(done => {
    rt = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x'), json = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/v3/validators/verify') {
        const v = u.searchParams.get('v'), id = v.split(',')[0];
        return json(made.get(v) === u.searchParams.get('key') ? { valid: true, id, username: USERS[id].username, minor: false } : { valid: false, code: 'invalid_validator' });
      }
      return json(USERS[u.pathname.slice(10)] || {});
    });
    rt.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${rt.address().port}`));
  });
}

// their app: one socket, every packet kept
async function connect(address = `${host}/oc/${cove.slug}`, opts = {}) {
  const ws = new WebSocket(`ws://${address}`, opts), got = [], waiting = new Set();
  const c = {
    ws, got, closed: new Promise(r => ws.on('close', code => r(code))),
    send: o => ws.send(JSON.stringify(o)),
    // the next packet like that, from `from` on
    wait: (is, from = 0, ms = 4000) => new Promise((ok, no) => {
      const f = typeof is === 'string' ? p => p.cmd === is : is, hit = got.slice(from).find(f);
      if (hit) return ok(hit);
      const w = { f, ok: p => { clearTimeout(t); waiting.delete(w); ok(p); } }, t = setTimeout(() => { waiting.delete(w); no(new Error(`nothing like ${is}; got ${got.slice(from).map(p => p.cmd + (p.val && p.cmd.includes('error') ? `(${p.val})` : '')).join(', ')}`)); }, ms);
      waiting.add(w);
    }),
    n: 0,
    async ask(o) { const listener = `l${++c.n}`; c.send({ ...o, listener }); return c.wait(p => p.listener === listener); },
    async auth(id, more = {}) {
      const at = got.length;
      c.send({ cmd: 'auth', client: 'originChats', device: 'computer', validator: mint(id, c.key), ...more });
      return c.wait(p => p.cmd === 'ready' || p.cmd === 'auth_error', at);
    },
  };
  ws.on('message', raw => { const p = JSON.parse(raw); got.push(p); for (const w of [...waiting]) if (w.f(p)) w.ok(p); });
  await new Promise((ok, no) => { ws.on('open', ok); ws.on('error', no); ws.on('unexpected-response', (q, r) => no(new Error(String(r.statusCode)))); });
  open.push(c);
  c.hello = (await c.wait('handshake')).val;
  c.key = c.hello.validator_key;
  return c;
}
const join = async (id, more, address) => { const c = await connect(address), r = await c.auth(id, more); assert.equal(r.cmd, 'ready', JSON.stringify(r)); c.ready = r.val; return c; };
const gone = c => { c.ws.close(); return c.closed; };
const settle = ms => new Promise(r => setTimeout(r, ms));
const fails = p => p.then(() => null, e => e.message);

test('off until an admin turns it on; then every server that lets others in has an address', async () => {
  const at = await standIn();
  rotur._test.urls(at, `${at}/v3`);
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1' });
  base = config.publicUrl(); host = new URL(base).host;
  const reg = await api(base).post('/api/v1/auth/register', { username: 'olive', password: 'correct horse battery' });
  owner = api(base, reg.body.session);
  assert.equal((await owner.post('/api/v1/instance/claim', { code: inst.setup.current() })).status, 200);
  const made1 = (await owner.post('/api/v1/servers', { name: 'Test Cove', join_policy: 'open' })).body;
  cove = made1.server; general = made1.channels[0];
  api1 = p => `/api/v1/servers/${cove.sid}${p}`;
  ember = await wsClient(base).login(reg.body.session);
  assert.equal(await fails(connect()), '404');
  assert.equal(made1.server.originchats, undefined);
  assert.throws(() => config.update({ originchats: { enabled: 'yes' } }), /invalid_originchats/);
  assert.throws(() => config.update({ originchats: { host: 'example.com' } }), /invalid_originchats_host/);
  config.update({ originchats: { enabled: true } });
  assert.deepEqual((await owner.get(api1(''))).body.server.originchats, { address: `${host}/oc/${cove.sid}` });
  assert.equal((await api(base).get(`/oc/${cove.sid}/info`)).body.server.name, 'Test Cove'); // (the slug works as well: below)
  const info = await api(base).get(`/oc/${cove.slug}/info`);
  assert.equal(info.status, 200);
  assert.equal(info.body.server.name, 'Test Cove');
  assert.equal(info.body.stats.total_users, 1);
  assert.equal((await api(base).get('/oc/nothing-here/info')).status, 404);
});

test('signing in: the key is for this address and this connection only', async () => {
  const a = await connect(), b = await connect();
  assert.match(a.key, new RegExp(`^originChats-http://${host}/oc/${cove.slug}-[A-Za-z0-9_-]{32}$`));
  assert.notEqual(a.key, b.key);
  assert.equal(a.hello.auth_mode, 'rotur');
  assert.deepEqual(a.hello.access_control, { mode: 'open', has_password: false });
  assert.equal(a.hello.server.owner.name, `olive~${config.domain()}`);
  a.send({ cmd: 'messages_get', channel: general.name });
  assert.equal((await a.wait('error')).val, 'Sign in first.');
  a.send({ cmd: 'auth', validator: mint(MIST, b.key) }); // made for another connection
  assert.match((await a.wait('auth_error')).val, /Rotur didn't confirm/);
  a.send({ cmd: 'auth', validator: 'nonsense' });
  while (a.got.filter(p => p.cmd === 'auth_error').length < 2) await settle(10);
  const n = a.got.length;
  const r = await a.auth(MIST);
  assert.equal(r.cmd, 'ready', JSON.stringify(r));
  const first = a.got.slice(n).map(p => p.cmd).filter(c => c !== 'auth_error');
  assert.deepEqual(first.slice(0, 2), ['auth_success', 'ready']); // (in this order, or their app never asks for the roles)
  assert.equal(r.val.user.username, 'Mist'); assert.equal(r.val.user.id, MIST); assert.deepEqual(r.val.user.roles, ['user']);
  assert.ok(r.val.channels.some(c => c.name === general.name && c.permissions.send.includes('user')));
  assert.equal(typeof r.val.unreads[general.name].total_messages, 'number');
  const list = (await owner.get(api1('/members'))).body.members;
  assert.ok(list.some(m => m.handle === 'mist@rotur.dev' || m.username === 'mist@rotur.dev'), JSON.stringify(list.map(m => m.username)));
  // the session brings them back without Rotur, and a made-up one doesn't
  await gone(a);
  b.send({ cmd: 'auth', session: 'x'.repeat(43) });
  assert.equal((await b.wait('auth_error')).val.reason, 'session_expired');
  const at = b.got.length;
  b.send({ cmd: 'auth', session: r.val.session_token });
  assert.equal((await b.wait('ready', at)).val.user.username, 'Mist');
  await gone(b);
});

test('messages both ways: the answer is the event, and ids, names and replies make sense to both', async () => {
  const mist = await join(MIST), jake = await join(JAKE);
  const sent = await mist.ask({ cmd: 'message_new', channel: general.name, content: `hi <@1~${config.domain()}> and <@${JAKE}>`, request_id: 'r1' });
  assert.equal(sent.cmd, 'message_new'); assert.equal(sent.val.user, 'Mist'); assert.equal(sent.val.author_id, MIST);
  const seen = await jake.wait(p => p.cmd === 'message_new' && p.val.id === sent.val.id);
  assert.equal(seen.listener, undefined); assert.equal(seen.val.pings.you, true); assert.equal(sent.val.pings.you, false);
  const f = await ember.waitFor(m => m.type === 'chat_message' && m.message.id === sent.val.id);
  assert.equal(f.message.body, `hi <@l:1> and <@${JAKE}@rotur.dev>`);
  // sent again because the answer was late: the same message, not a second one
  const again = await mist.ask({ cmd: 'message_new', channel: general.name, content: 'hi again', request_id: 'r1' });
  assert.equal(again.val.id, sent.val.id);
  // from Ember, a reply
  const back = (await owner.post(`/api/v1/channels/${general.cid}/messages`, { message: 'hello there', reply_to: sent.val.id })).body.message;
  const got = await mist.wait(p => p.cmd === 'message_new' && p.val.id === back.id);
  assert.equal(got.val.user, `olive~${config.domain()}`); assert.equal(got.val.reply_to.id, sent.val.id); assert.equal(got.val.pings.you, true);
  assert.equal(got.val.reply_to.preview, sent.val.content.slice(0, 40));
  // and from their app, a reply to that: they ask for message_replies first, or their app won't reply
  assert.ok(mist.hello.capabilities.includes('message_replies'));
  const answer = await mist.ask({ cmd: 'message_new', channel: general.name, content: 'hi back', reply_to: back.id, request_id: 'r2' });
  assert.equal(answer.val.reply_to.id, back.id);
  assert.equal((await ember.waitFor(m => m.type === 'chat_message' && m.message.id === answer.val.id)).message.reply_to, back.id);
  const replies = await mist.ask({ cmd: 'message_replies', channel: general.name, id: back.id });
  assert.equal(replies.channel, general.name); assert.deepEqual(replies.val.map(m => m.id), [answer.val.id]);
  // reactions, edits, pins, deletes
  const re = await jake.ask({ cmd: 'reaction_add', channel: general.name, id: sent.val.id, emoji: '🔥' });
  assert.equal(re.cmd, 'reaction_add'); assert.equal(re.val.user.username, 'jake');
  assert.equal((await mist.wait('reaction_new')).val.total, 1); // (their app said nothing about names: the current one)
  assert.equal((await jake.ask({ cmd: 'reaction_add', channel: general.name, id: sent.val.id, emoji: '🔥' })).val.user.username, 'jake'); // (nothing changed: still an answer)
  const ed = await mist.ask({ cmd: 'message_edit', channel: general.name, id: sent.val.id, content: 'edited' });
  assert.equal(ed.cmd, 'message_edit'); assert.equal(ed.val.edited, true); assert.equal(ed.val.content, 'edited'); assert.equal(ed.val.reactions, undefined);
  assert.equal((await jake.ask({ cmd: 'message_edit', channel: general.name, id: sent.val.id, content: 'not mine' })).val, "You don't have permission to do that.");
  await owner.put(`/api/v1/messages/${sent.val.id}/pin`);
  assert.equal((await mist.wait(p => p.cmd === 'message_edit' && p.val.content === undefined)).val.pinned, true);
  assert.deepEqual((await mist.ask({ cmd: 'messages_pinned', channel: general.name })).val.map(m => m.id), [sent.val.id]);
  assert.match((await mist.ask({ cmd: 'message_pin', channel: general.name, id: back.id })).val, /permission/);
  const extra = await mist.ask({ cmd: 'message_new', channel: general.name, content: 'away with it' });
  assert.equal((await mist.ask({ cmd: 'message_delete', channel: general.name, id: extra.val.id })).cmd, 'message_delete');
  assert.ok(await jake.wait(p => p.cmd === 'message_delete' && p.val === extra.val.id));
  await gone(mist); await gone(jake);
});

test('reading: history both ways from a message, one message, search, pings, unread', async () => {
  const mist = await join(MIST), ids = [];
  for (let i = 0; i < 6; i++) ids.push((await owner.post(`/api/v1/channels/${general.cid}/messages`, { message: `line ${i}` })).body.message.id);
  const h = await mist.ask({ cmd: 'messages_get', channel: general.name, start: 0, limit: 3 });
  assert.deepEqual(h.val.messages.map(m => m.content), ['line 3', 'line 4', 'line 5']); assert.equal(h.val.at_end, true); assert.equal(h.val.at_start, false);
  assert.deepEqual((await mist.ask({ cmd: 'messages_get', channel: general.name, start: ids[3], limit: 2 })).val.messages.map(m => m.content), ['line 1', 'line 2']);
  assert.deepEqual((await mist.ask({ cmd: 'messages_get', channel: general.name, start: 3, limit: 2 })).val.messages.map(m => m.content), ['line 1', 'line 2']);
  const around = await mist.ask({ cmd: 'messages_around', channel: general.name, around: ids[2], bounds: { above: 1, below: 1 } });
  assert.deepEqual(around.val.messages.map(m => m.content), ['line 1', 'line 2', 'line 3']);
  const part = async bounds => (await mist.ask({ cmd: 'messages_around', channel: general.name, around: ids[2], bounds })).val.messages.map(m => m.content);
  assert.deepEqual(await part({ above: 2, below: 0 }), ['line 2', 'line 3', 'line 4']); // (above = newer)
  assert.deepEqual(await part({ above: 0, below: 2 }), ['line 0', 'line 1', 'line 2']); // (below = older)
  assert.equal((await mist.ask({ cmd: 'message_get', channel: general.name, id: ids[0] })).val.content, 'line 0');
  assert.equal((await mist.ask({ cmd: 'message_get', channel: general.name, id: '999999' })).val, 'Message not found');
  assert.deepEqual((await mist.ask({ cmd: 'messages_batch', channel: general.name, ids: [ids[0], '999999', ids[1]] })).val.length, 2);
  const s = await mist.ask({ cmd: 'messages_search', channel: general.name, query: 'line', filters: { from: [`olive~${config.domain()}`] }, offset: 0 });
  assert.equal(s.val.total, 6); assert.equal(s.val.results[0].content, 'line 5'); assert.equal(s.val.query, 'line');
  assert.equal((await mist.ask({ cmd: 'messages_search', channel: general.name, query: 'line', filters: { from: ['nobody-here'] } })).val.total, 0);
  assert.ok((await mist.ask({ cmd: 'pings_get' })).val.messages.some(m => m.content === 'hello there' && m.channel === general.name));
  assert.ok((await mist.ask({ cmd: 'unreads_get' })).val[general.name].unread_count >= 6);
  await mist.ask({ cmd: 'unreads_ack', channel: general.name, message_id: ids[5] });
  assert.equal((await mist.ask({ cmd: 'unreads_get' })).val[general.name].unread_count, 0);
  assert.match((await mist.ask({ cmd: 'thread_create', channel: general.name })).val, /^Unknown command/);
  assert.equal((await mist.ask({ cmd: 'constructor' })).val, 'Unknown command: constructor');
  const ping = await mist.ask({ cmd: 'ping', sent_at: 5 });
  assert.equal(ping.sent_at, 5); assert.ok(Math.abs(ping.server_sent_at - Date.now() / 1000) < 5);
  await gone(mist);
});

test('a server their app lets sleep: GET /unreads with the session token says what was missed, mentions included', async () => {
  const jake = await join(JAKE), token = jake.ready.session_token, at = `/oc/${cove.slug}/unreads`;
  const poll = (t = token, headers = {}) => api(base).raw('GET', at, undefined, { ...(t ? { Authorization: `Bearer ${t}` } : {}), ...headers });
  const latest = (await owner.get(`/api/v1/channels/${general.cid}/messages?limit=1`)).body.messages[0].id;
  await jake.ask({ cmd: 'unreads_ack', channel: general.name, message_id: latest });
  await gone(jake); // (asleep: no socket, only the token)
  const quiet = await poll();
  assert.equal(quiet.status, 200, JSON.stringify(quiet.body));
  assert.equal(quiet.body.unreads[general.name].unread_count, 0);
  assert.equal(quiet.headers.get('cache-control'), 'private, no-cache');
  const plain = (await owner.post(`/api/v1/channels/${general.cid}/messages`, { message: 'while you were away' })).body.message;
  const ping = (await owner.post(`/api/v1/channels/${general.cid}/messages`, { message: `wake up <@${JAKE}@rotur.dev>` })).body.message;
  const r = await poll();
  assert.equal(r.status, 200);
  const u = r.body.unreads[general.name];
  assert.equal(u.unread_count, 2); assert.equal(u.ping_count, 1); assert.ok(u.total_messages > quiet.body.unreads[general.name].total_messages);
  const p = r.body.pings.find(m => m.id === ping.id);
  assert.ok(p, JSON.stringify(r.body.pings.map(m => m.content)));
  assert.equal(p.channel, general.name); assert.equal(p.user, `olive~${config.domain()}`); assert.equal(p.pings.you, true);
  assert.ok(Math.abs(p.timestamp - Date.now() / 1000) < 60); // (seconds, as their app compares them)
  assert.ok(!r.body.pings.some(m => m.id === plain.id));
  // nothing new: their app's If-None-Match gets an empty 304
  const tag = r.headers.get('etag');
  assert.match(tag, /^"[\w-]{27}"$/);
  const same = await poll(token, { 'If-None-Match': tag });
  assert.equal(same.status, 304); assert.equal(same.body.length, 0);
  // their app asks from another origin with a token: the browser asks first
  const pre = await fetch(base + at, { method: 'OPTIONS', headers: { Origin: 'https://originchats.com', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(pre.status, 204); assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/i);
  assert.ok(['*', 'https://originchats.com'].includes(r.headers.get('access-control-allow-origin')));
  // no token, a made-up one, or one that isn't from their app (an Ember sign-in): 401, and their app signs in again
  const emberSession = require('../src/auth').createSession(require('../src/db').get("SELECT id FROM users WHERE username = 'olive'").id, ['chat', 'media']);
  for (const t of [null, 'x'.repeat(43), emberSession]) assert.equal((await poll(t)).status, 401, String(t));
  // the token is for this server only
  const other = (await owner.post('/api/v1/servers', { name: 'Other Cove', join_policy: 'open' })).body.server;
  assert.equal((await api(base).raw('GET', `/oc/${other.slug}/unreads`, undefined, { Authorization: `Bearer ${token}` })).status, 404);
  // kicked while asleep: 404, which their app leaves alone; opening the server connects with the token and that says why
  assert.equal((await owner.del(api1(`/members/${encodeURIComponent(`${JAKE}@rotur.dev`)}`))).status, 200);
  assert.equal((await poll()).status, 404);
  const back = await connect();
  back.send({ cmd: 'auth', session: token });
  assert.equal((await back.wait('auth_error')).val.reason, 'kicked');
  await gone(back);
  await join(JAKE).then(gone); // (open server: back in for the tests after this one)
  require('../src/federation/limits').reset(); // (that was one more join from rotur.dev than the tests after this one count on)
  // every 20 s is fine, a flood isn't
  const K = require('../src/originchats/catchup');
  const flood = (await join(JAKE)).ready.session_token;
  let last = 0;
  for (let i = 0; i < 31 && last !== 429; i++) last = (await poll(flood)).status;
  assert.equal(last, 429);
  K._test.polls.reset();
});

test('profile looks for Nookara accounts: the accent and the Pro video ride in `account`, the way their app reads a server account', async () => {
  const looks = require('../src/originchats/looks'), db = require('../src/db');
  const asked = [];
  looks._test.reset();
  looks._test.source(async ids => {
    asked.push(ids);
    return { 4242: { accent: '#AA33FF', video: 'https://cdn.nookara.cc/uploads/profile-video/4242.mp4' }, 4343: { accent: 'red; x', video: 'javascript:alert(1)' } };
  });
  const olive = db.get("SELECT * FROM users WHERE username = 'olive'");
  db.run('UPDATE users SET nookara_id = ? WHERE id = ?', '4242', olive.id);
  try {
    const mist = await join(MIST);
    const list = (await mist.ask({ cmd: 'users_list' })).val, me = list.find(v => v.username === `olive~${config.domain()}`);
    assert.deepEqual(me.account, { profile_video: 'https://cdn.nookara.cc/uploads/profile-video/4242.mp4', theme: { accent: '#aa33ff' } });
    assert.equal(me.cracked, true); // (their app reads `account` for server accounts only)
    assert.ok(list.filter(v => v.username !== me.username).every(v => v.account === undefined));
    assert.deepEqual(asked, [['4242']]); // (once: known for a while after)
    await mist.ask({ cmd: 'users_list' });
    assert.equal(asked.length, 1);
    // nothing that isn't a colour or an https address gets through
    assert.equal(looks.clean({ accent: 'red; x', video: 'javascript:alert(1)' }), null);
    assert.deepEqual(looks.clean({ accent: '#000000', video: 'http://x.example/a.mp4' }), { theme: { accent: '#000000' } });
    // Nookara not answering: no looks, and the list isn't held up for long
    looks._test.reset();
    looks._test.source(() => new Promise(() => {}));
    const t = Date.now(), slow = (await mist.ask({ cmd: 'users_list' })).val.find(v => v.username === me.username);
    assert.equal(slow.account, undefined); assert.ok(Date.now() - t < 3000);
    looks._test.source(async () => { throw new Error('down'); });
    looks._test.reset();
    assert.equal((await mist.ask({ cmd: 'users_list' })).val.find(v => v.username === me.username).account, undefined);
    await gone(mist);
  } finally {
    db.run('UPDATE users SET nookara_id = ? WHERE id = ?', olive.nookara_id ?? null, olive.id);
    looks._test.reset();
  }
});

test('channels nobody may see stay unseen, in lists, history, events and by id', async () => {
  const secret = (await owner.post(api1('/channels'), { name: 'staff-room' })).body.channel;
  const every = (await owner.get(api1(''))).body.roles.find(r => r.is_default);
  const put = await owner.put(`/api/v1/channels/${secret.cid}/perms`, { overwrites: [{ rid: every.rid, allow: 0, deny: require('../src/perms').P.VIEW }] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const mist = await join(MIST);
  assert.ok(!mist.ready.channels.some(c => c.name === 'staff-room'));
  const m = (await owner.post(`/api/v1/channels/${secret.cid}/messages`, { message: 'psst' })).body.message;
  const after = (await owner.post(`/api/v1/channels/${general.cid}/messages`, { message: 'in the open' })).body.message;

  await mist.wait(p => p.cmd === 'message_new' && p.val.id === after.id);
  assert.ok(!mist.got.some(p => JSON.stringify(p).includes('psst')));
  assert.equal((await mist.ask({ cmd: 'messages_get', channel: 'staff-room' })).val, 'Channel not found');
  assert.equal((await mist.ask({ cmd: 'message_get', channel: general.name, id: m.id })).val, 'Message not found');
  for (const cmd of ['reaction_add', 'message_delete', 'message_edit', 'message_pin']) assert.equal((await mist.ask({ cmd, channel: general.name, id: m.id, emoji: '🔥', content: 'x' })).val, 'Message not found');
  assert.equal((await mist.ask({ cmd: 'messages_search', query: 'psst' })).val.total, 0);
  // and nothing of another server by its ids
  const other = (await owner.post('/api/v1/servers', { name: 'Elsewhere', join_policy: 'open' })).body, far = (await owner.post(`/api/v1/channels/${other.channels[0].cid}/messages`, { message: 'far away' })).body.message;
  const there = await join(MIST, {}, `${host}/oc/${other.server.slug}`);
  assert.equal((await mist.ask({ cmd: 'message_delete', channel: general.name, id: far.id })).val, 'Message not found');
  const n = mist.got.length;
  const far2 = (await owner.post(`/api/v1/channels/${other.channels[0].cid}/messages`, { message: 'only there' })).body.message;
  await there.wait(p => p.cmd === 'message_new' && p.val.id === far2.id);
  assert.ok(!mist.got.slice(n).some(p => p.cmd === 'message_new'));
  await gone(mist); await gone(there);
});

test('people: the list, statuses, invisible, typing, roles, nicknames, a new name', async () => {
  const mist = await join(MIST), jake = await join(JAKE), name = 'olive~' + config.domain();
  const users = (await mist.ask({ cmd: 'users_list' })).val, by = n => users.find(u => u.username === n);
  assert.deepEqual([by('Mist').status.status, by('jake').status.status, by(name).status.status], ['online', 'online', 'online']);
  assert.deepEqual(by(name).roles, ['owner', 'user']);
  await settle(2200); // (who is here is told after two seconds)
  await jake.ask({ cmd: 'status_set', status: 'dnd', text: 'busy' });
  const st = await mist.wait('status_get');
  assert.deepEqual([st.val.user.username, st.val.status], ['jake', { status: 'dnd', text: 'busy' }]);
  await jake.ask({ cmd: 'status_set', status: 'invisible' });
  assert.equal((await mist.wait('user_disconnect')).val.username, 'jake');
  assert.ok(await ember.waitFor(f => f.type === 'chat_presence' && f.user_id === `${JAKE}@rotur.dev` && f.presence === 'offline'));
  assert.equal((await mist.ask({ cmd: 'status_get', user: 'jake' })).val.status.status, 'offline');
  await jake.ask({ cmd: 'status_set', status: 'online' });
  assert.equal((await mist.wait(p => p.cmd === 'user_connect' && p.val.username === 'jake')).val.status.status, 'online');
  const t = await jake.ask({ cmd: 'typing', channel: general.name, sent_at: 1 });
  assert.equal(t.val.user.username, 'jake'); assert.equal(t.val.sent_at, 1);
  assert.equal((await mist.wait('typing')).val.user.username, 'jake');
  assert.ok(await ember.waitFor(f => f.type === 'chat_typing' && f.user_id === `${JAKE}@rotur.dev`));
  ember.send({ type: 'chat_typing', channel: general.cid });
  assert.equal((await mist.wait(p => p.cmd === 'typing' && p.val.user.username === name)).val.duration, 6000);
  const role = (await owner.post(api1('/roles'), { name: 'Regulars', color: '#ff8800' })).body.role;
  await owner.put(api1(`/members/${encodeURIComponent(`${JAKE}@rotur.dev`)}/roles/${role.rid}`));
  assert.deepEqual((await mist.wait(p => p.cmd === 'user_update' && p.val.roles?.includes('Regulars'))).val.user.username, 'jake');
  assert.equal((await mist.wait(p => p.cmd === 'role_create' && p.val.name === 'Regulars')).val.color, '#ff8800');
  const nick = await jake.ask({ cmd: 'user_update', user: 'jake', updates: { nickname: 'Jakey' } });
  assert.equal(nick.val.nickname, 'Jakey', JSON.stringify(nick));
  assert.ok(await mist.wait(p => p.cmd === 'user_update' && p.val.nickname === 'Jakey'));
  assert.match((await mist.ask({ cmd: 'user_update', user: 'jake', updates: { nickname: 'x' } })).val, /permission/);
  USERS[JAKE].username = 'jakob';
  const second = await join(JAKE);
  assert.equal(second.ready.user.username, 'jakob');
  assert.ok(await mist.wait(p => p.cmd === 'user_join' && p.val.username === 'jakob'));
  USERS[JAKE].username = 'jake';
  await gone(mist); await gone(jake); await gone(second);
});

test('files: uploaded with the connection, and only by somebody in the server', async () => {
  const mist = await join(MIST);
  const up = async (token, name, text) => { const fd = new FormData(); if (token) fd.append('local_upload_token', token); fd.append('channel', general.name); fd.append('file', new Blob([text], { type: 'text/plain' }), name); return api(base).raw('POST', `/oc/${cove.slug}/attachments/upload`, fd); };
  assert.equal((await up('wrong', 'a.txt', 'hi')).status, 401);
  const r = await up(mist.ready.local_upload_token, 'a.txt', 'hi there');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.attachment.name, 'a.txt'); assert.equal(r.body.attachment.mime_type, 'text/plain');
  const m = await mist.ask({ cmd: 'message_new', channel: general.name, content: '', attachments: [{ id: r.body.attachment.id }] });
  assert.equal(m.cmd, 'message_new', JSON.stringify(m)); assert.equal(m.val.attachments[0].url, r.body.attachment.url);
  assert.equal(await (await fetch(r.body.attachment.url)).text(), 'hi there');
  await gone(mist);
});

test('joining: password, invite, request and list, with the reasons their app knows', async () => {
  const policy = async (join_policy, more = {}) => { const r = await owner.patch(api1(''), { join_policy, ...more }); if (r.status !== 200) assert.fail(JSON.stringify(r.body)); };
  const st = await owner.patch(api1('/settings'), { join_password: 'open sesame' });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  await policy('password');
  const c = await connect();
  assert.deepEqual(c.hello.access_control, { mode: 'password', has_password: true });
  assert.equal((await c.auth(SAM)).val.reason, 'password_required');
  assert.equal((await c.auth(SAM, { server_password: 'no' })).val.reason, 'password_incorrect');
  assert.equal((await c.auth(SAM, { server_password: 'open sesame' })).cmd, 'ready');
  assert.equal((await c.ask({ cmd: 'user_leave' })).val.user.username, 'sam');
  await c.closed;
  // left: the old session doesn't bring them back in
  const d = await connect();
  assert.ok(!(await owner.get(api1('/members'))).body.members.some(m => /^sam@/.test(m.username)));
  await policy('invite');
  assert.equal((await d.auth(SAM)).val.reason, 'invite_required');
  assert.equal((await d.auth(SAM, { invite_code: 'NOPE1234' })).val.reason, 'invite_invalid');
  const inv = (await owner.post(api1('/invites'), {})).body, code = (inv.invite || inv).code;
  assert.equal((await api(base).get(`/oc/${cove.slug}/invite/${code}/check`)).body.valid, true);
  assert.equal((await api(base).get(`/oc/${cove.slug}/invite/zzzzzzzz/check`)).body.valid, false);
  assert.equal((await d.auth(SAM, { invite_code: code.toUpperCase() })).cmd, 'ready'); // (their app writes codes in capitals)
  await d.ask({ cmd: 'user_leave' }); await d.closed;
  await policy('allowlist');
  const e = await connect();
  assert.equal((await e.auth(SAM)).val.reason, 'not_whitelisted');
  await policy('request');
  assert.equal((await e.auth(SAM)).val.reason, 'application_required');
  const ap = await e.ask({ cmd: 'application_submit', message: 'let me in' });
  assert.equal(ap.val.status, 'pending', JSON.stringify(ap));
  assert.equal((await e.auth(SAM)).val.reason, 'application_pending');
  const n = e.got.length;
  assert.equal((await owner.get(api1('/requests'))).body.requests[0].message, 'let me in');
  assert.equal((await owner.post(api1(`/requests/${encodeURIComponent(`${SAM}@rotur.dev`)}/accept`))).status, 200);
  assert.equal((await e.wait('ready', n)).val.user.username, 'sam');
  await gone(e);
  await policy('open');
});

test('moderation from both sides: timeouts, kicks, bans, reports', async () => {
  const role = (await owner.post(api1('/roles'), { name: 'Mods', permissions: require('../src/perms').P.KICK | require('../src/perms').P.BAN })).body.role;
  await owner.put(api1(`/members/${encodeURIComponent(`${MIST}@rotur.dev`)}/roles/${role.rid}`));
  const mist = await join(MIST), sam = await join(SAM);
  assert.ok((await mist.ask({ cmd: 'roles_list' })).val.roles.Mods.permissions.includes('manage_users'));
  assert.equal((await mist.ask({ cmd: 'user_timeout', user: 'sam', timeout: 60 })).val.duration, 60);
  assert.ok((await sam.wait('rate_limit')).val.length > 50000);
  assert.match((await sam.ask({ cmd: 'message_new', channel: general.name, content: 'hm' })).val, /^You are timed out/);
  await mist.ask({ cmd: 'user_timeout', user: 'sam', timeout: 0 });
  assert.equal((await sam.wait(p => p.cmd === 'rate_limit' && p.val.length === 0)).val.length, 0);
  assert.match((await sam.ask({ cmd: 'user_kick', user: 'Mist' })).val, /permission/);
  const bad = await mist.ask({ cmd: 'message_new', channel: general.name, content: 'report me' });
  assert.equal((await sam.ask({ cmd: 'report_create', target_type: 'message', target_id: bad.val.id, reason: 'why not', destination: 'owner' })).val.status, 'open');
  assert.equal((await owner.get(api1('/reports'))).body.reports[0].reason, 'why not');
  assert.equal((await mist.ask({ cmd: 'user_kick', user: 'sam' })).val.kicked, true);
  assert.equal((await sam.wait('auth_error')).val.reason, 'kicked');
  await sam.closed;
  // their app reconnects with the session it has: that isn't a way back in
  const back = await connect();
  back.send({ cmd: 'auth', session: sam.ready.session_token });
  assert.equal((await back.wait('auth_error')).val.reason, 'session_expired');
  const sam2 = await join(SAM);
  assert.equal((await mist.ask({ cmd: 'user_ban', user: 'sam' })).val.banned, true);
  assert.equal((await sam2.wait('auth_error')).val.reason, 'banned');
  assert.deepEqual((await mist.ask({ cmd: 'users_banned' })).val.map(u => u.username), ['sam']);
  assert.equal((await back.auth(SAM)).val.reason, 'banned');
  assert.equal((await mist.ask({ cmd: 'user_unban', user: 'sam' })).val.unbanned, true);
  assert.equal((await back.auth(SAM)).cmd, 'ready');
  await gone(back); await gone(mist);
});

test('emojis, channels and the name change over there while they look', async () => {
  const mist = await join(MIST);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const fd = new FormData(); fd.append('name', 'wave'); fd.append('file', new Blob([png], { type: 'image/png' }), 'wave.png');
  const e = await owner.raw('POST', api1('/emojis'), fd);
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const id = Object.keys((await mist.wait(p => p.cmd === 'assets_get' && p.val.type === 'emoji')).val.emojis)[0], eid = e.body.emoji.eid;
  assert.equal(id, String(parseInt(eid.slice(1), 16))); // (their app only shows ids that are numbers)
  const pic = await fetch(`${base}/emojis/oc/${cove.slug}/${id}`);
  assert.equal(pic.status, 200); assert.match(pic.headers.get('content-type'), /^image\//);
  const address = `${host}/oc/${cove.slug}`, m = await mist.ask({ cmd: 'message_new', channel: general.name, content: `<emoji:${address}/${id}> hi` });
  assert.equal(m.val.content, `<emoji:${host}/${id}> hi`); // (and only a bare host)
  assert.equal((await fetch(`${base}/emojis/${id}`)).status, 200);
  assert.equal((await ember.waitFor(f => f.type === 'chat_message' && f.message.id === m.val.id)).message.body, `<:wave:${eid}> hi`);
  assert.equal((await mist.ask({ cmd: 'reaction_add', channel: general.name, id: m.val.id, emoji: `<emoji:${host}/${id}>` })).val.emoji, `<emoji:${host}/${id}>`);
  const sd = new FormData(); sd.append('name', 'hug'); sd.append('file', new Blob([png], { type: 'image/png' }), 'hug.png');
  sticker = (await owner.raw('POST', api1('/stickers'), sd)).body.sticker.tid;
  const n = mist.got.length;
  await owner.post(api1('/channels'), { name: 'brand-new' });
  assert.ok((await mist.wait('channels_get', n)).val.some(c => c.name === 'brand-new'));
  await owner.patch(api1(''), { name: 'Testing Cove' });
  assert.equal((await mist.wait('server_update')).val.name, 'Testing Cove');
  await gone(mist);
});

test('a name of its own for every server, and no other name counts', async () => {
  config.update({ originchats: { host: 'oc-{slug}.example.test' } });
  assert.equal((await owner.get(api1(''))).body.server.originchats.address, `oc-${cove.sid}.example.test`);
  // by its id, also when another server's slug looks like that id
  const fake = (await owner.post('/api/v1/servers', { name: 'Fake', slug: cove.sid })).body.server;
  assert.equal(fake.slug, cove.sid);
  const byId = await connect(host, { headers: { Host: `oc-${cove.sid}.example.test` } });
  assert.ok(byId.key.startsWith(`originChats-http://oc-${cove.sid}.example.test-`));
  assert.equal((await byId.auth(MIST)).cmd, 'ready');
  const bySlug = `<sticker:oc-${cove.slug}.example.test/${Object.keys((await byId.ask({ cmd: 'sticker_list' })).val.stickers)[0]}>`; // (copied from someone who has it by the other name)
  assert.match((await byId.ask({ cmd: 'message_new', channel: general.name, content: bySlug })).val.content, new RegExp(`^<sticker:oc-${cove.sid}\\.`));
  await gone(byId);
  const c = await connect(host, { headers: { Host: `oc-${cove.slug}.example.test` } });
  assert.ok(c.key.startsWith(`originChats-http://oc-${cove.slug}.example.test-`));
  const r2 = await c.auth(MIST);
  assert.equal(r2.cmd, 'ready');
  c.ready = r2.val;
  const sid = Object.keys((await c.ask({ cmd: 'sticker_list' })).val.stickers)[0], m = await c.ask({ cmd: 'message_new', channel: general.name, content: `<sticker:oc-${cove.slug}.example.test/${sid}>` });
  assert.equal(m.val.content, `<sticker:oc-${cove.slug}.example.test/${sid}>`);
  assert.equal((await ember.waitFor(f => f.type === 'chat_message' && f.message.id === m.val.id)).message.sticker.tid, sticker);
  // pictures go out with the server's own address (their app can't load the others) and are what they were in here
  const at = `http://oc-${cove.slug}.example.test`, pub = new URL(config.publicUrl()).origin;
  const said = `${pub}/uploads/a/b.png and https://cdn.nookara.cc/uploads/x/y.gif?v=2 and https://cdn.nookara.cc/uploads/x/y.zip and https://nookara.cc/u/olive`;
  const pic = (await owner.post(`/api/v1/channels/${general.cid}/messages`, { message: said })).body.message;
  const there = (await c.wait(p => p.cmd === 'message_new' && p.val.id === pic.id)).val;
  assert.equal(there.content, `${at}/uploads/a/b.png and ${at}/picture/cdn.nookara.cc/uploads/x/y.gif?v=2 and https://cdn.nookara.cc/uploads/x/y.zip and https://nookara.cc/u/olive`);
  const back = await c.ask({ cmd: 'message_new', channel: general.name, content: there.content });
  assert.equal((await ember.waitFor(f => f.type === 'chat_message' && f.message.id === back.val.id)).message.body, said);
  const get = path => new Promise((ok, no) => http.get(`http://${host}${path}`, { headers: { Host: `oc-${cove.slug}.example.test` } }, r => { r.resume(); ok([r.statusCode, r.headers.location]); }).on('error', no));
  assert.deepEqual(await get('/picture/cdn.nookara.cc/uploads/x/y.gif'), [302, 'https://cdn.nookara.cc/uploads/x/y.gif']);
  for (const p of ['/picture/evil.test/uploads/x.gif', '/picture/cdn.nookara.cc.evil.test/uploads/x.gif', '/picture/s-me.nookara.cc/uploads/x.gif', '/picture/nookara.cc/login']) assert.equal((await get(p))[0], 404, p);
  // people from elsewhere are called their plain name in its lists
  const olive = (await c.ask({ cmd: 'users_list' })).val.find(u => /^olive~/.test(u.username));
  assert.equal(olive.nickname, 'olive');
  // ... and have a profile their app may read: it asks Rotur for everybody who isn't `cracked`
  assert.equal(olive.cracked, true);
  assert.ok(olive.profile.startsWith(`${at}/profile/`), olive.profile);
  await owner.patch('/api/v1/me/profile', { bio: 'I grow **trees**', pronouns: 'she/her' });
  const card = await new Promise((ok, no) => http.get(`http://${host}${olive.profile.slice(at.length)}`, { headers: { Host: `oc-${cove.slug}.example.test` } }, r => { let b = ''; r.on('data', d => { b += d; }).on('end', () => ok(JSON.parse(b))); }).on('error', no));
  assert.deepEqual([card.username, card.display_name, card.bio, card.pronouns], [olive.username, 'olive', 'I grow **trees**', 'she/her']);
  assert.equal((await get(`${olive.profile.slice(at.length, -1)}${olive.profile.endsWith('A') ? 'B' : 'A'}`))[0], 404);
  assert.deepEqual([c.ready.user.cracked, c.ready.user.profile], [false, undefined]);
  await gone(c);
  // a server of somebody else that passes connections on to here gets no key for its own address
  assert.equal(await fails(connect(host, { headers: { Host: `oc-${cove.slug}.evil.test` } })) !== null, true);
  assert.equal(await fails(connect(`${host}/oc/${cove.slug}`, { headers: { Host: 'evil.test' } })) !== null, true);
  config.update({ originchats: { host: '' } });
});

test('self-hosting: certificates only for its servers addresses, and the check says what is missing', async () => {
  const ask = d => api(base).get(`/api/v1/originchats/cert-check?domain=${encodeURIComponent(d)}`).then(r => r.status);
  assert.equal(await ask(`oc-${cove.sid}.example.test`), 404); // (no host set)
  assert.equal((await owner.post('/api/v1/instance/originchats/check', {})).body.code, 'no_host');
  config.update({ originchats: { host: 'oc-{slug}.example.test' } });
  assert.equal(await ask(`oc-${cove.sid}.example.test`), 200);
  assert.equal(await ask(`OC-${cove.slug}.example.test.`), 200);
  for (const d of ['oc-nothing.example.test', `oc-${cove.sid}.evil.test`, `x.oc-${cove.sid}.example.test`, host, '', 'example.test']) assert.equal(await ask(d), 404, d);
  const r = (await owner.post('/api/v1/instance/originchats/check', {})).body;
  assert.equal(r.address, `oc-${cove.sid}.example.test`);
  assert.equal(r.ok, false);
  assert.ok(['dns', 'connect', 'tls', 'proxy'].includes(r.code), r.code); // (.test names don't resolve)
  await owner.patch(api1('/settings'), { join: { remote_accounts: { mode: 'none', list: [] } } });
  assert.equal(await ask(`oc-${cove.sid}.example.test`), 404);
  assert.notEqual((await owner.post('/api/v1/instance/originchats/check', {})).body.address, `oc-${cove.sid}.example.test`); // (another server that takes them)
  await owner.patch(api1('/settings'), { join: { remote_accounts: { mode: 'inherit', list: [] } } });
  const nobody = api(base, (await api(base).post('/api/v1/auth/register', { username: 'checker', password: 'correct horse battery' })).body.session);
  assert.equal((await nobody.post('/api/v1/instance/originchats/check', {})).status, 403);
  config.update({ originchats: { host: '' } });
});

test('slash commands: Ember bots\' commands in their app, run as them, and the answer says who ran what', async () => {
  const made = (await owner.post('/api/v1/bots', { name: 'Quoter', description: 'quotes' })).body, token = made.token;
  assert.equal((await owner.post('/api/v1/bots/by-name/quoter/add', { sid: cove.sid })).status, 200);
  const botCall = async (method, p, body, auth = true) => {
    require('../src/routes/botapi')._hits.reset();
    const r = await fetch(base + '/bot/v1' + p, { method, headers: { ...(auth ? { Authorization: 'Bot ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  };
  const gw = new WebSocket(base.replace(/^http/, 'ws') + '/bot/gateway'), frames = [];
  gw.on('message', d => frames.push(JSON.parse(d)));
  await new Promise(r => gw.on('open', r));
  gw.send(JSON.stringify({ op: 2, d: { token } }));
  const frame = async f => { for (let i = 0; i < 100; i++) { const hit = frames.find(f); if (hit) return hit; await settle(40); } throw new Error('no frame'); };
  await frame(f => f.t === 'READY');
  open.push({ ws: gw });
  const cmd = b => botCall('POST', '/applications/@me/commands', b);
  assert.equal((await cmd({ name: 'quote', description: 'Make a quote', options: [
    { type: 6, name: 'user', description: 'Who said it', required: true },
    { type: 3, name: 'text', description: 'What they said', required: true },
    { type: 4, name: 'size', description: 'Size' },
    { type: 3, name: 'style', description: 'Style', choices: [{ name: 'Dark', value: 'dark' }, { name: 'Light', value: 'light' }] },
    { type: 8, name: 'role', description: 'A role (no box for it over there)' },
  ] })).status, 201);
  await cmd({ name: 'tools', description: 'Tools', options: [{ type: 1, name: 'ping', description: 'Ping it' }, { type: 2, name: 'more', description: 'More', options: [{ type: 1, name: 'roll', description: 'Roll', options: [{ type: 10, name: 'max', description: 'Up to', required: true }] }] }] });
  await cmd({ name: 'grant', description: 'Needs a role', options: [{ type: 8, name: 'role', description: 'Which', required: true }] });
  await cmd({ name: 'Save quote', type: 3 });

  const mist = await join(MIST);
  const listed = await mist.ask({ cmd: 'slash_list' });
  const by = n => listed.val.find(c => c.name === n);
  assert.deepEqual(listed.val.map(c => c.name).sort(), ['quote', 'tools-more-roll', 'tools-ping']); // (grant needs a role, Save quote runs on a message)
  assert.equal(by('quote').registeredBy, `Quoter~${config.domain()}`);
  assert.deepEqual(by('quote').options.map(o => [o.name, o.type, o.required]), [['user', 'user', true], ['text', 'str', true], ['size', 'int', false], ['style', 'enum', false]]);
  assert.deepEqual(by('quote').options[3].choices, ['Dark', 'Light']);
  assert.deepEqual(by('tools-more-roll').options.map(o => o.type), ['float']);
  assert.ok(mist.hello.capabilities.includes('slash_call') && mist.hello.capabilities.includes('slash_use'));

  // a call: the bot gets it as from Ember's own / menu, values turned back into Ember's
  const call = await mist.ask({ cmd: 'slash_call', channel: general.name, command: 'quote', username: `Quoter~${config.domain()}`, args: { user: `olive~${config.domain()}`, text: 'hi', style: 'Dark', size: 3 } });
  assert.equal(typeof call.val, 'string'); // (the call's id)
  const ev = (await frame(f => f.t === 'INTERACTION_CREATE' && f.d.id === call.val)).d;
  const opt = Object.fromEntries(ev.data.options.map(o => [o.name, o.value]));
  assert.deepEqual([ev.data.name, opt.text, opt.style, opt.size], ['quote', 'hi', 'dark', 3]);
  assert.equal(ev.data.resolved.users[opt.user].username, 'olive');
  assert.equal((await botCall('POST', `/interactions/${ev.id}/${ev.token}/callback`, { type: 4, data: { content: 'a quote' } }, false)).status, 204);
  const answer = (await mist.wait(p => p.cmd === 'message_new' && p.val.content === 'a quote')).val;
  assert.deepEqual(answer.interaction, { command: 'quote', username: 'Mist', user_id: MIST });
  assert.equal(answer.user, `Quoter~${config.domain()}`);
  // and the same answer as history shows it
  assert.deepEqual((await mist.ask({ cmd: 'message_get', channel: general.name, id: answer.id })).val.interaction, answer.interaction);

  // a private answer reaches only them, marked so
  const sub = await mist.ask({ cmd: 'slash_call', channel: general.name, command: 'tools-ping' });
  const ev2 = (await frame(f => f.t === 'INTERACTION_CREATE' && f.d.id === sub.val)).d;
  assert.deepEqual(ev2.data.options.map(o => o.name), ['ping']);
  await botCall('POST', `/interactions/${ev2.id}/${ev2.token}/callback`, { type: 4, data: { content: 'pong', flags: 64 } }, false);
  const eph = (await mist.wait(p => p.cmd === 'message_new' && p.val.content === 'pong')).val;
  assert.equal(eph.ephemeral, true); assert.equal(eph.interaction.command, 'tools-ping');

  // what can't be run says so, in words their app shows
  assert.equal((await mist.ask({ cmd: 'slash_call', channel: general.name, command: 'nope' })).val, 'Unknown command');
  assert.equal((await mist.ask({ cmd: 'slash_call', channel: general.name, command: 'grant' })).val, 'Unknown command');
  assert.equal((await mist.ask({ cmd: 'slash_call', channel: general.name, command: 'quote', args: { user: 'nobody~nowhere.example', text: 'x' } })).val, 'User not found');
  assert.match((await mist.ask({ cmd: 'slash_call', channel: general.name, command: 'tools-more-roll', args: { max: 'lots' } })).val, /^Invalid value for argument 'max'/);

  // a new command: the list again, by itself
  const at = mist.got.length;
  await cmd({ name: 'hello', description: 'Say hello' });
  assert.ok((await mist.wait('slash_add', at)).val.some(c => c.name === 'hello'));
  gw.close(); await gone(mist);
});

test("their app of 2026-12-17: the new names, everything in val, people as references", async () => {
  const mist = await join(MIST), jake = await join(JAKE);
  assert.equal(mist.ready.user.username, 'Mist'); assert.equal(typeof mist.ready.session_token, 'string');
  for (const c of ['users_get', 'user_get', 'roles_get', 'assets_get', 'slashes_get', 'slash_use', 'reaction_new', 'reaction_delete', 'status_edit', 'user_edit', 'report_new', 'message_pinning', 'message_search', 'asset_types']) assert.ok(mist.hello.capabilities.includes(c), c);
  // capabilities is told, not asked: no answer, and the reaction events then come by the names it took
  jake.send({ cmd: 'capabilities', val: ['message_react_add'] });
  const all = (await mist.ask({ cmd: 'users_get' })).val;
  assert.ok(all.some(u => u.username === 'jake')); assert.deepEqual(all.map(u => u.username), [...all.map(u => u.username)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  assert.equal((await mist.ask({ cmd: 'user_get', user: 'jake' })).val.id, JAKE);
  const roles = (await mist.ask({ cmd: 'roles_get' })).val;
  assert.ok(roles.roles.owner && roles.roles.user && 'payee' in roles);
  assert.equal((await mist.ask({ cmd: 'assets_get', type: 'sticker' })).val.type, 'sticker');
  assert.ok((await mist.ask({ cmd: 'assets_get', type: 'emoji' })).val.emojis);
  // messages: one command for a page, a window, by ids, the pins and a search
  const a = await mist.ask({ cmd: 'message_new', channel: general.name, content: 'new world one' }), b = await mist.ask({ cmd: 'message_new', channel: general.name, content: 'new world two' });
  assert.deepEqual((await mist.ask({ cmd: 'messages_get', channel: general.name, limit: 2 })).val.messages.map(m => m.content), ['new world one', 'new world two']);
  const w = (await mist.ask({ cmd: 'messages_get', channel: general.name, around: a.val.id, bounds: { above: 1, below: 0 } })).val;
  assert.deepEqual([w.messages.map(m => m.content), w.at_end], [['new world one', 'new world two'], false]);
  assert.deepEqual((await mist.ask({ cmd: 'messages_get', channel: general.name, ids: [b.val.id, a.val.id, b.val.id] })).val.map(m => m.content), ['new world two', 'new world one']);
  const found = (await mist.ask({ cmd: 'messages_get', channel: general.name, query: 'new world', filters: { from: 'Mist' } })).val;
  assert.equal(found.total, 2); assert.equal(found.query, 'new world');
  // reactions: jake asked for the older names, so gets those; the one reacting hears back by the name it used
  const r = await mist.ask({ cmd: 'reaction_new', channel: general.name, id: a.val.id, emoji: '🌱' });
  assert.deepEqual([r.cmd, r.val.user.username, r.val.total], ['reaction_new', 'Mist', 1]);
  const theirs = await jake.wait(p => /react/.test(p.cmd) && p.val?.emoji === '🌱');
  assert.equal(theirs.cmd, 'message_react_add'); assert.equal(theirs.val.user.id, MIST);
  assert.equal((await mist.ask({ cmd: 'reaction_delete', channel: general.name, id: a.val.id, emoji: '🌱' })).val.total, 0);
  // an edit and a delete
  const e = await mist.ask({ cmd: 'message_edit', channel: general.name, id: b.val.id, content: 'new world 2' });
  assert.deepEqual([e.cmd, e.val.content, e.val.edited], ['message_edit', 'new world 2', true]);
  assert.equal((await jake.wait(p => p.cmd === 'message_edit' && p.val.id === b.val.id && p.val.content === 'new world 2')).channel, general.name);
  const d = await mist.ask({ cmd: 'message_delete', channel: general.name, id: b.val.id });
  assert.equal(d.val, b.val.id); assert.ok(await jake.wait(p => p.cmd === 'message_delete' && p.val === b.val.id));
  // status, a nickname, typing
  assert.deepEqual((await jake.ask({ cmd: 'status_edit', status: 'idle', text: 'tea' })).val, { status: 'idle', text: 'tea' });
  const seen = await mist.wait(p => p.cmd === 'status_get' && p.val.user.id === JAKE && p.val.status.status === 'idle');
  assert.equal(seen.val.status.text, 'tea');
  const nick = await jake.ask({ cmd: 'user_edit', user: 'jake', updates: { nickname: 'J' } });
  assert.deepEqual([nick.cmd, nick.val.user.username, nick.val.nickname], ['user_edit', 'jake', 'J']);
  assert.match((await jake.ask({ cmd: 'user_edit', user: 'jake', updates: { roles: ['owner'] } })).val, /permission/);
  await jake.ask({ cmd: 'user_edit', user: 'jake', updates: { nickname: null } });
  const t = await jake.ask({ cmd: 'typing', channel: general.name });
  assert.deepEqual([t.val.user.id, t.val.duration], [JAKE, 6000]);
  assert.equal((await mist.wait(p => p.cmd === 'typing' && p.val.user.id === JAKE)).val.duration, 6000);
  // a report, the unreads and the pings
  assert.equal((await jake.ask({ cmd: 'report_new', target_type: 'message', target_id: a.val.id, reason: 'testing', destination: 'owner' })).val.status, 'open');
  const ack = await mist.ask({ cmd: 'unreads_ack', channel: general.name });
  assert.equal(ack.channel, general.name); assert.equal(typeof ack.val, 'number');
  assert.equal((await mist.ask({ cmd: 'unreads_get' })).val[general.name].unread_count, 0);
  assert.ok(Array.isArray((await mist.ask({ cmd: 'pings_get' })).val.messages));
  await gone(mist); await gone(jake);
  require('../src/federation/limits').reset(); // (two more joins from rotur.dev than the test after this one counts on)
});

test('whoever may not be here any more is out', async () => {
  const mist = await join(MIST), other = await connect();
  await owner.patch(api1('/settings'), { join: { remote_accounts: { mode: 'none', list: [] } } });
  mist.send({ cmd: 'users_list' });
  assert.equal((await mist.wait('auth_error')).val.reason, 'session_expired');
  await mist.closed;
  assert.ok(!(await other.auth(MIST)).val.channels);
  assert.equal(await fails(connect()), '404');
  await owner.patch(api1('/settings'), { join: { remote_accounts: { mode: 'inherit', list: [] } } });
  const back = await join(MIST);
  config.update({ originchats: { enabled: false } });
  assert.equal(await back.closed, 1008);
  assert.equal(await fails(connect()), '404');
  await settle(20);
  assert.equal(X.conns.size, 0);
});
