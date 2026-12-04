'use strict';
// Polls (PROTOCOL §6.9), and the parts a bot puts under its messages (§14.3).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const WebSocket = require('ws');
const { startServer } = require('../src/index');
const { tmpDir, api, wsClient } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const dir = tmpDir();
let inst, base, alice, bob, eve, sid, cid, wa, wb, token, gw, chan;
const clients = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reg = async n => { const r = await api(base).post('/api/v1/auth/register', { username: n, password: 'correct horse battery' }); return { ...r.body, a: api(base, r.body.session) }; };
const S = q => `/api/v1/servers/${sid}${q}`, MSG = `/messages`;
const ask = (who, message, poll) => { require('../src/messages')._sendLimit.reset(); return who.a.post(`/api/v1/channels/${cid}${MSG}`, { message, poll }); };
const vote = (who, id, answers) => who.a.put(`/api/v1/messages/${id}/poll/vote`, { answers });
const botCall = async (method, p, body) => {
  require('../src/messages')._sendLimit.reset(); require('../src/routes/botapi')._hits.reset();
  const r = await fetch(base + '/bot/v1' + p, { method, headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};
const until = async (pred, from = 0) => { for (let i = 0; i < 75; i++) { const f = gw.slice(from).find(pred); if (f) return f.d; await sleep(40); } throw new Error('no frame: ' + gw.slice(from).map(f => f.t).join(',')); };

test.before(async () => {
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  base = inst.url;
  alice = await reg('alice'); bob = await reg('bob'); eve = await reg('eve');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Place', join_policy: 'open' })).body;
  sid = d.server.sid; cid = d.channels.find(c => c.type === 'text').cid;
  await bob.a.post(S('/join')); await eve.a.post(S('/join'));
  wa = await wsClient(base).login(alice.session); wb = await wsClient(base).login(bob.session); clients.push(wa, wb);
  token = (await alice.a.post('/api/v1/bots', { name: 'Helper' })).body.token;
  await alice.a.post('/api/v1/bots/by-name/helper/add', { sid });
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/bot/gateway');
  gw = []; ws.on('message', m => gw.push(JSON.parse(m))); clients.push(ws);
  await new Promise(r => ws.on('open', r));
  ws.send(JSON.stringify({ op: 2, d: { token } }));
  await until(f => f.t === 'READY');
  const g = (await botCall('GET', '/users/@me/guilds')).body[0].id;
  chan = (await botCall('GET', `/guilds/${g}/channels`)).body.find(c => c.type === 0).id;
});
test.after(async () => { clients.forEach(c => c.close()); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

let poll;
test('making one: the message is the question', async () => {
  const bad = async (m, p) => (await ask(bob, m, p)).body.error;
  assert.equal(await bad('', { answers: ['a', 'b'] }), 'invalid_poll');
  assert.equal(await bad('x', { answers: ['a'] }), 'invalid_poll');
  assert.equal(await bad('x', { answers: ['a', 'A'] }), 'invalid_poll');
  assert.equal(await bad('x', { answers: ['a', ' '] }), 'invalid_poll');
  assert.equal(await bad('x', { answers: ['a', 'b'], duration: 1 }), 'invalid_poll');
  assert.equal(await bad('x', { answers: Array.from({ length: 11 }, (_, i) => `a${i}`) }), 'invalid_poll');
  const r = await ask(bob, 'What do we eat?', { answers: ['Pizza', { text: ' Soup\n' }, 'Toast'], duration: 60 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  poll = r.body.message;
  assert.equal(poll.body, 'What do we eat?');
  assert.deepEqual(poll.poll.answers, [{ id: 1, text: 'Pizza', votes: 0 }, { id: 2, text: 'Soup', votes: 0 }, { id: 3, text: 'Toast', votes: 0 }]);
  assert.equal(poll.poll.voters, 0); assert.equal(poll.poll.multiple, false); assert.ok(poll.poll.ends_at > Date.now() + 59 * 60000);
  await wa.waitFor(f => f.type === 'chat_message' && f.message.poll);
});

test('voting: one answer, changing it, taking it back, everyone sees the numbers', async () => {
  assert.equal((await vote(alice, poll.id, [1, 2])).body.error, 'one_answer');
  assert.equal((await vote(alice, poll.id, [9])).body.error, 'unknown_answer');
  assert.deepEqual((await vote(alice, poll.id, [1])).body.poll.mine, [1]);
  const ev = await wb.waitFor(f => f.type === 'chat_poll');
  assert.equal(ev.poll.answers[0].votes, 1); assert.equal(ev.username, 'alice'); assert.deepEqual(ev.added, [1]); assert.equal(ev.poll.mine, undefined);
  assert.deepEqual((await wa.waitFor(f => f.type === 'chat_poll' && f.poll.mine)).poll.mine, [1]);
  await vote(alice, poll.id, [2]);
  const l = (await alice.a.get(`/api/v1/channels/${cid}${MSG}`)).body.messages.find(m => m.id === poll.id);
  assert.deepEqual(l.poll.mine, [2]); assert.deepEqual(l.poll.answers.map(a => a.votes), [0, 1, 0]); assert.equal(l.poll.voters, 1);
  await vote(eve, poll.id, [2]); await vote(bob, poll.id, [3]);
  const v = (await eve.a.get(`/api/v1/messages/${poll.id}/poll/voters`)).body.answers;
  assert.deepEqual(v[1].users.map(u => u.username), ['alice', 'eve']); assert.equal(v[2].count, 1);
  await vote(bob, poll.id, []);
  assert.deepEqual((await bob.a.get(`/api/v1/channels/${cid}${MSG}`)).body.messages.find(m => m.id === poll.id).poll.mine, []);
  assert.equal((await bob.a.patch(`/api/v1/messages/${poll.id}`, { message: 'Who pays?' })).body.error, 'poll_has_votes');
  await until(f => f.t === 'MESSAGE_POLL_VOTE_ADD' && f.d.answer_id === 2); await until(f => f.t === 'MESSAGE_POLL_VOTE_REMOVE' && f.d.answer_id === 3);
});

test('ending it: its author or a moderator, or by itself', async () => {
  assert.equal((await eve.a.post(`/api/v1/messages/${poll.id}/poll/end`)).status, 403);
  assert.ok((await bob.a.post(`/api/v1/messages/${poll.id}/poll/end`)).body.poll.closed_at);
  const said = (await wa.waitFor(f => f.type === 'chat_message' && f.message.sys_kind === 'poll')).message;
  assert.equal(said.body, 'The poll ended: Soup won with 2 of 2 votes.'); assert.equal(said.reply_to, poll.id);
  assert.equal((await vote(eve, poll.id, [1])).body.error, 'poll_closed');
  const two = (await ask(bob, 'Colours?', { answers: ['Red', 'Blue'], multiple: true, anonymous: true, duration: 5 })).body.message;
  assert.deepEqual((await vote(eve, two.id, [1, 2])).body.poll.mine, [1, 2]);
  const ev = await wa.waitFor(f => f.type === 'chat_poll' && f.id === two.id);
  assert.equal(ev.user_id, undefined); assert.equal(ev.poll.voters, 1);
  assert.equal((await bob.a.get(`/api/v1/messages/${two.id}/poll/voters`)).body.error, 'poll_anonymous');
  const db = require('../src/db');
  db.run('UPDATE messages SET poll_ends = 1 WHERE id = ?', Number(two.id));
  require('../src/polls').sweep();
  assert.ok((await wa.waitFor(f => f.type === 'chat_poll' && f.id === two.id && f.ended)).poll.closed_at);
  assert.equal((await wa.waitFor(f => f.type === 'chat_message' && f.message.reply_to === two.id)).message.body, 'The poll ended in a tie: Red, Blue (1 of 1 vote each).');
  require('../src/polls').sweep();
});

test('bots: Discord\'s poll, both ways', async () => {
  const r = await botCall('POST', `/channels/${chan}/messages`, { poll: { question: { text: 'Ready?' }, answers: [{ poll_media: { text: 'Yes', emoji: { name: '✅' } } }, { poll_media: { text: 'No' } }], duration: 2, allow_multiselect: false } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.poll.question.text, 'Ready?'); assert.deepEqual(r.body.poll.answers.map(a => [a.answer_id, a.poll_media.text]), [[1, '✅ Yes'], [2, 'No']]);
  assert.equal((await vote(bob, r.body.id, [1])).status, 200);
  assert.deepEqual((await botCall('GET', `/channels/${chan}/polls/${r.body.id}/answers/1`)).body.users.map(u => u.username), ['bob']);
  const done = await botCall('POST', `/channels/${chan}/polls/${r.body.id}/expire`);
  assert.equal(done.body.poll.results.is_finalized, true); assert.equal(done.body.poll.results.answer_counts[0].count, 1);
});

test('a bot\'s parts under a message: what is pressed reaches it like a button', async () => {
  const ui = [{ type: 'heading', text: 'Order' }, { type: 'radio', id: 'size', label: 'Size', required: true, options: [{ value: 's', label: 'Small' }, { value: 'l', label: 'Large' }] }, { type: 'button', id: 'go', label: 'Order', style: 'primary' }];
  assert.equal((await botCall('POST', `/channels/${chan}/messages`, { ui: [{ type: 'nope' }] })).status, 400);
  const m = (await botCall('POST', `/channels/${chan}/messages`, { ui })).body;
  assert.equal(m.ui[2].id, 'go');
  const seen = (await wb.waitFor(f => f.type === 'chat_message' && f.message.id === m.id)).message;
  assert.equal(seen.app.bot, true); assert.equal(seen.app.ui.length, 3);
  const press = (who, id, b) => who.a.post(`/api/v1/dynamic/messages/${id}/action`, b);
  assert.deepEqual((await press(bob, m.id, { id: 'go' })).body.errors, { size: 'Pick one.' });
  assert.equal((await press(bob, m.id, { id: 'other' })).status, 404);
  // answered with a new version of the message and a toast
  let n = gw.length, p = press(bob, m.id, { id: 'go', values: { size: 'l' } });
  let it = await until(f => f.t === 'INTERACTION_CREATE', n);
  assert.deepEqual([it.type, it.data.custom_id, it.data.component_type, it.data.ui.values, it.member.user.username, it.message.id], [3, 'go', 2, { size: 'l' }, 'bob', m.id]);
  assert.equal((await botCall('POST', `/interactions/${it.id}/${it.token}/callback`, { type: 7, data: { ui: [{ type: 'notice', tone: 'success', text: 'Ordered' }], toast: 'Thanks!' } })).status, 204);
  assert.deepEqual((await p).body, { ok: true, toast: { text: 'Thanks!', tone: 'success' } });
  assert.equal((await wb.waitFor(f => f.type === 'chat_message_update' && f.message.id === m.id)).message.app.ui[0].text, 'Ordered');
  // errors on the inputs, and an answer only they see with parts of its own
  await botCall('PATCH', `/channels/${chan}/messages/${m.id}`, { ui });
  n = gw.length; p = press(bob, m.id, { id: 'go', values: { size: 's' } });
  it = await until(f => f.t === 'INTERACTION_CREATE', n);
  await botCall('POST', `/interactions/${it.id}/${it.token}/callback`, { type: 6, data: { ok: false, errors: { size: 'Sold out.' } } });
  assert.deepEqual((await p).body, { ok: false, errors: { size: 'Sold out.' } });
  n = gw.length; p = press(bob, m.id, { id: 'go', values: { size: 's' } });
  it = await until(f => f.t === 'INTERACTION_CREATE', n);
  await botCall('POST', `/interactions/${it.id}/${it.token}/callback`, { type: 4, data: { flags: 64, ui: [{ type: 'button', id: 'sure', label: 'Sure' }] } });
  assert.equal((await p).body.ok, true);
  const eph = (await wb.waitFor(f => f.type === 'chat_interaction_message' && f.message.app)).message;
  assert.equal((await press(eve, eph.id, { id: 'sure' })).status, 404);
  n = gw.length; p = press(bob, eph.id, { id: 'sure' });
  it = await until(f => f.t === 'INTERACTION_CREATE', n);
  assert.equal(it.data.custom_id, 'sure');
  await botCall('POST', `/interactions/${it.id}/${it.token}/callback`, { type: 7, data: { content: 'Done', ui: null } });
  assert.equal((await p).body.ok, true);
  assert.equal((await wb.waitFor(f => f.type === 'chat_interaction_message' && f.op === 'update')).message.app, undefined);
  // nothing answers: they hear it, and no message appears
  n = wb.frames.length;
  assert.equal((await press(bob, m.id, { id: 'go', values: { size: 's' } })).body.error, 'bot_timeout');
  assert.ok(!wb.frames.slice(n).some(f => f.type === 'chat_interaction_message'));
  // without its parts and text there is nothing left
  assert.equal((await botCall('PATCH', `/channels/${chan}/messages/${m.id}`, { ui: [] })).status, 400);
});

test('both travel in an export', async () => {
  const zip = (await alice.a.get(S('/export'))).body;
  const f = new FormData(); f.append('file', new Blob([zip]), 'x.zip');
  await alice.a.del(S(''));
  const r = await alice.a.raw('POST', '/api/v1/import', f);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ch = (await alice.a.get(`/api/v1/servers/${r.body.sid}`)).body.channels.find(c => c.type === 'text');
  const list = (await alice.a.get(`/api/v1/channels/${ch.cid}${MSG}`)).body.messages, p = list.find(m => m.body === 'What do we eat?');
  assert.deepEqual(p.poll.answers.map(a => a.votes), [0, 2, 0]); assert.ok(p.poll.closed_at); assert.deepEqual(p.poll.mine, [2]);
  assert.ok(list.some(m => m.app?.ui?.some(n => n.id === 'go')));
});
