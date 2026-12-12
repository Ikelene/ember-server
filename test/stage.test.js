'use strict';
// Stage channels (PROTOCOL §6.12): audience / speakers, hands, invites, topic, custom wait music.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { tmpDir, api, wsClient } = require('./helpers');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_OWNER;
const { startServer } = require('../src/index');
const voice = require('../src/voice');

const dir = tmpDir();
let inst, n = 0;
const SDP = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n' + 'a=x\r\n'.repeat(8);
const stub = async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : {};
  let out = {};
  if (/sessions\/new$/.test(url)) out = { sessionId: 'sess' + ++n };
  else if (/generate-ice-servers$/.test(url)) out = { iceServers: [{ urls: ['stun:stun.example:3478'] }] };
  else if (/tracks\/new$/.test(url)) out = { sessionDescription: { type: 'answer', sdp: SDP }, tracks: body.tracks.map((t, i) => ({ trackName: t.trackName, mid: String(i), sessionId: t.sessionId })) };
  else out = { tracks: [] };
  return { ok: true, status: 200, json: async () => out };
};
const wav = seconds => { const rate = 8000, len = Math.round(rate * seconds), b = Buffer.alloc(44 + len, 128);
  b.write('RIFF', 0); b.writeUInt32LE(36 + len, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(len, 40); return b; };
const file = (buf, name) => { const f = new FormData(); f.append('file', new Blob([buf]), name); return f; };

test.before(async () => { inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1' }); voice.setFetch(stub); });
test.after(async () => { voice.setFetch(null); await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('stage: audience can not talk, hands, invites, moving down, topic, wait music', async () => {
  const reg = async u => { const r = await api(inst.url).post('/api/v1/auth/register', { username: u, password: 'password123' }); return { ...r.body, a: api(inst.url, r.body.session) }; };
  const alice = await reg('alice'), bob = await reg('bob');
  await alice.a.post('/api/v1/instance/claim', { code: inst.setup.current() });
  await alice.a.patch('/api/v1/instance/settings', { voice: { cf_app_id: 'app', cf_app_secret: 'sec', cf_turn_key_id: 'key', cf_turn_token: 'tok' } });
  const d = (await alice.a.post('/api/v1/servers', { name: 'Stage', join_policy: 'open' })).body;
  const sid = d.server.sid, vc = d.channels.find(c => c.type === 'voice').cid, room = 'bf_' + vc;
  await bob.a.post(`/api/v1/servers/${sid}/join`);
  // bob can't make it a stage; alice can
  assert.equal((await bob.a.patch(`/api/v1/channels/${vc}`, { config: { stage: true } })).status, 403);
  const made = await alice.a.patch(`/api/v1/channels/${vc}`, { config: { stage: true, user_limit: 0 } });
  assert.equal(made.body.channel.config.stage, true);
  assert.equal(made.body.channel.config.stage_music, null);

  const wa = await wsClient(inst.url).login(alice.session), wb = await wsClient(inst.url).login(bob.session);
  const enter = async (w, tag) => {
    w.send({ type: 'chat_rtc_join', nonce: 'j' + tag, room }); await w.waitFor(f => f.type === 'chat_rtc_joined' && f.nonce === 'j' + tag);
    w.send({ type: 'chat_rtc_connected', room });
  };
  const pub = (w, nonce) => { w.send({ type: 'chat_rtc_publish', nonce, room, sessionDescription: { type: 'offer', sdp: SDP }, tracks: [{ mid: '0', trackName: 'audio' }] }); return w.waitFor(f => f.nonce === nonce); };
  const stateWhere = (w, fn) => w.waitFor(f => f.type === 'chat_voice_state' && f.channel === vc && fn(f));
  const user = (f, name) => f.users.find(u => u.username === name);

  await enter(wb, 'b');
  const s1 = await stateWhere(wa, f => user(f, 'bob'));
  assert.equal(user(s1, 'bob').speaker, false);
  assert.equal(s1.stage.speakers, 0);
  // the audience can't send a microphone
  assert.equal((await pub(wb, 'pb1')).error, 'not_a_speaker');
  // a hand, then alice (a moderator: Manage channel) joins and puts herself up
  wb.send({ type: 'chat_voice_hand', room, raised: true });
  assert.ok(user(await stateWhere(wa, f => user(f, 'bob')?.hand), 'bob').hand > 0);
  await enter(wa, 'a');
  await stateWhere(wb, f => user(f, 'alice'));
  wa.send({ type: 'chat_voice_speaker', room, speaker: true });
  const s2 = await stateWhere(wb, f => user(f, 'alice')?.speaker);
  assert.equal(s2.stage.speakers, 1);
  assert.ok(s2.stage.started > 0);
  assert.equal((await pub(wa, 'pa1')).type, 'chat_rtc_published');
  // bob can't put himself up uninvited, nor move alice
  wb.send({ type: 'chat_voice_speaker', room, speaker: true, nonce: 'x1' });
  assert.equal((await wb.waitFor(f => f.nonce === 'x1')).error, 'not_allowed');
  wb.send({ type: 'chat_voice_speaker', room, user: alice.user.id, speaker: false, nonce: 'x2' });
  assert.equal((await wb.waitFor(f => f.nonce === 'x2')).error, 'not_allowed');
  // alice invites bob, he says yes, and can talk
  wa.send({ type: 'chat_voice_speaker', room, user: bob.user.id, speaker: true });
  const s3 = await stateWhere(wb, f => user(f, 'bob')?.invited);
  assert.equal(user(s3, 'bob').hand, null);
  wb.send({ type: 'chat_voice_speaker', room, speaker: true });
  await stateWhere(wa, f => user(f, 'bob')?.speaker);
  assert.equal((await pub(wb, 'pb2')).type, 'chat_rtc_published');
  // moved back down: his tracks close
  wa.send({ type: 'chat_voice_speaker', room, user: bob.user.id, speaker: false });
  const closed = await wb.waitFor(f => f.type === 'chat_rtc_tracks_closed');
  assert.equal(closed.reason, 'audience');
  assert.deepEqual(closed.tracks, ['audio']);
  // topic: moderators only, shown in the state and in the server view
  wb.send({ type: 'chat_voice_topic', room, topic: 'nope', nonce: 't0' });
  assert.equal((await wb.waitFor(f => f.nonce === 't0')).error, 'not_allowed');
  wa.send({ type: 'chat_voice_topic', room, topic: '  Storytime  ' });
  assert.equal((await stateWhere(wb, f => f.stage.topic)).stage.topic, 'Storytime');
  assert.equal((await bob.a.get(`/api/v1/servers/${sid}`)).body.stages[vc].topic, 'Storytime');

  // wait music: moderators only, audio only, then back to the default
  const M = `/api/v1/channels/${vc}/stage-music`;
  assert.equal((await bob.a.post(M, file(wav(1), 'm.wav'))).status, 403);
  assert.equal((await alice.a.post(M, file(Buffer.from('not audio'), 'm.wav'))).body.error, 'not_audio');
  const up = await alice.a.post(M, file(wav(1), 'm.wav'));
  assert.match(up.body.stage_music, /\/uploads\/stage\/c[0-9a-f]+-[0-9a-f]+\.wav$/);
  const ch = (await bob.a.get(`/api/v1/servers/${sid}`)).body.channels.find(c => c.cid === vc);
  assert.equal(ch.config.stage_music, up.body.stage_music);
  // saving the channel's other settings keeps the music
  await alice.a.patch(`/api/v1/channels/${vc}`, { config: { stage: true, user_limit: 5 } });
  assert.equal((await bob.a.get(`/api/v1/servers/${sid}`)).body.channels.find(c => c.cid === vc).config.stage_music, up.body.stage_music);
  assert.equal((await alice.a.del(M)).body.stage_music, null);

  // no longer a stage: no stage fields, and the empty room forgets its state
  await alice.a.patch(`/api/v1/channels/${vc}`, { config: { stage: false } });
  const plain = await stateWhere(wb, () => true).catch(() => null);
  wa.send({ type: 'chat_rtc_leave', room }); wb.send({ type: 'chat_rtc_leave', room });
  assert.equal((await alice.a.get(`/api/v1/servers/${sid}`)).body.channels.find(c => c.cid === vc).config.stage, undefined);
  void plain;
  wa.close?.(); wb.close?.();
});
