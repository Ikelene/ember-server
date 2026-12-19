'use strict';
// Discord voice channel <-> Ember voice channel (PROTOCOL §16.4), the signalling half. The media half is voice-worker.js.
//
// A voice link is a bridge_channels row like a text link, between one of this server's voice channels and a Discord voice
// channel, on the instance's own Discord bot (Instance settings > Bridges).
//   - Everyone in the Discord channel shows up in the Ember channel as themselves: their Discord name + picture, platform
//     'discord' (clients put the Discord mark on them), their own audio track, so their own speaking ring. They have no
//     account here: they are voice-room entries the server makes (principal d:<discord id>), never members.
//   - On Discord only the bot joins: while at least one person with an account here is in the Ember channel, it sits in the
//     Discord channel and plays everyone from here, mixed. When the Ember channel empties it leaves (after LINGER_MS).
// Needs the optional dependencies @discordjs/voice, werift and opusscript; without them voice links simply never connect.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Worker } = require('worker_threads');
const db = require('../db');
const { log } = require('../util');

const V = () => require('../voice');
const B = () => require('./bridge');
const PL = () => require('./platform');

const LINGER_MS = 15000;
const VOICE_TYPES = [2, 13]; // Discord voice, stage
const principalOf = id => `d:${id}`;
const usernameOf = id => `discord:${id}`; // never a real username (no account name has a colon), so no client mixes them up

let available = null;
function canRun() {
  if (available == null) {
    try { require.resolve('@discordjs/voice'); require.resolve('werift'); require.resolve('opusscript'); available = true; } catch { available = false; log('[vbridge] voice links are off: @discordjs/voice / werift / opusscript are not installed'); }
  }
  return available;
}

// ---------------------------------------------------------------- what Discord tells us
const states = new Map();  // guild id -> Map(user id -> { channel_id, user, member, mute, deaf })
const members = new Map(); // `${guild}:${user}` -> member (from GUILD_CREATE / VOICE_STATE_UPDATE / REST), for names + pictures
const botId = () => String(B().clients.get('discord')?.user?.id || '');

const voiceLinks = () => {
  try {
    require('./store').ensure();
    return db.all(`SELECT bc.*, bg.platform, bg.guild_id, bg.community_id, bg.enabled, ch.cid FROM bridge_channels bc
      JOIN bridge_guilds bg ON bg.id = bc.bridge_id JOIN channels ch ON ch.id = bc.channel_id WHERE bg.platform = 'discord' AND ch.type = 'voice'`);
  } catch { return []; }
};
const keyOf = l => `${l.channel_id}`;
const roomOf = l => `bf_${l.cid}`;

function onDispatch(t, d) {
  if (!d) return;
  if (t === 'GUILD_CREATE') {
    const g = String(d.id), m = new Map();
    for (const mem of d.members || []) if (mem?.user?.id) members.set(`${g}:${mem.user.id}`, mem);
    for (const vs of d.voice_states || []) if (vs.channel_id) m.set(String(vs.user_id), { channel_id: String(vs.channel_id), mute: !!(vs.mute || vs.self_mute), deaf: !!(vs.deaf || vs.self_deaf) });
    states.set(g, m);
    refreshGuild(g);
  } else if (t === 'GUILD_DELETE') {
    states.delete(String(d.id));
    refreshGuild(String(d.id));
  } else if (t === 'VOICE_STATE_UPDATE') {
    const g = String(d.guild_id || ''), u = String(d.user_id || '');
    if (!g || !u) return;
    if (u === botId()) { worker?.postMessage({ t: 'vsu', d }); return; } // ours: only the voice connection cares
    if (d.member?.user) members.set(`${g}:${u}`, d.member);
    if (!states.has(g)) states.set(g, new Map());
    if (d.channel_id) states.get(g).set(u, { channel_id: String(d.channel_id), mute: !!(d.mute || d.self_mute), deaf: !!(d.deaf || d.self_deaf) });
    else states.get(g).delete(u);
    refreshGuild(g);
  } else if (t === 'VOICE_SERVER_UPDATE') {
    worker?.postMessage({ t: 'vsrv', d });
  }
}

// name + picture of someone over there (the picture is re-hosted here, like a bridged message's)
const shown = new Map(); // `${guild}:${user}` -> { name, avatar, at }
async function personOf(g, u) {
  const k = `${g}:${u}`;
  const hit = shown.get(k);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit;
  let mem = members.get(k);
  if (!mem) { try { mem = await PL().rest('discord', 'GET', `/guilds/${g}/members/${u}`); members.set(k, mem); } catch { mem = null; } }
  const user = mem?.user || { id: u };
  const avatar = await B().hostAvatar('discord', user).catch(() => null);
  const out = { name: String(mem?.nick || user.global_name || user.username || 'Discord user').slice(0, 80), avatar, bot: !!user.bot, at: Date.now() };
  shown.set(k, out);
  if (shown.size > 2000) shown.delete(shown.keys().next().value);
  return out;
}

// ---------------------------------------------------------------- the Ember side: who's shown, when the bot goes over
const presentIn = new Map(); // room -> Map(principal -> entry) of the Discord people we show there
const refreshing = new Map(); // link key -> promise (one refresh at a time per link, the last one wins)
function refreshGuild(g) { for (const l of voiceLinks()) if (String(l.guild_id) === g) refreshLink(l); }
function refreshLink(l) {
  const k = keyOf(l);
  const run = () => doRefresh(l).catch(e => log(`[vbridge] refresh ${k}: ${e.message}`));
  const prev = refreshing.get(k);
  const p = prev ? prev.then(run) : run();
  refreshing.set(k, p);
  p.finally(() => { if (refreshing.get(k) === p) refreshing.delete(k); });
}
async function doRefresh(l) {
  const room = roomOf(l), g = String(l.guild_id);
  const on = !!l.enabled && !!PL().tokenOf('discord');
  const list = [];
  if (on) {
    for (const [u, s] of states.get(g) || []) {
      if (s.channel_id !== String(l.ext_channel_id) || u === botId()) continue;
      const who = await personOf(g, u);
      list.push({ id: u, principal: principalOf(u), username: usernameOf(u), platform: 'discord', name: who.name, avatar: who.avatar, muted: s.mute, deafened: s.deaf });
    }
  }
  const before = presentIn.get(room) || new Map(), now = new Map(list.map(x => [x.principal, x]));
  for (const [pr] of before) if (!now.has(pr)) V().setVirtualPresence(room, null, pr);
  for (const x of list) V().setVirtualPresence(room, x);
  if (now.size) presentIn.set(room, now); else presentIn.delete(room);
  const a = active.get(keyOf(l));
  if (a) worker?.postMessage({ t: 'people', key: a.key, list });
  evaluate(l);
}

const active = new Map(); // link key -> { key, link, stopTimer }
function evaluate(l) {
  const k = keyOf(l), a = active.get(k);
  const wanted = !!l.enabled && !!PL().tokenOf('discord') && canRun() && V().realPeopleIn(roomOf(l)).length > 0 && !!botId();
  if (wanted) {
    if (a) { clearTimeout(a.stopTimer); a.stopTimer = null; return; }
    start(l);
  } else if (a && !a.stopTimer) {
    a.stopTimer = setTimeout(() => stop(k), l.enabled ? LINGER_MS : 0);
    a.stopTimer.unref?.();
  }
}
function onRoom(room) {
  for (const l of voiceLinks()) if (roomOf(l) === room) evaluate(l);
}

function start(l) {
  const w = ensureWorker();
  if (!w) return;
  const k = keyOf(l);
  active.set(k, { key: k, link: l, stopTimer: null });
  w.postMessage({ t: 'start', link: { key: k, guildId: String(l.guild_id), channelId: String(l.ext_channel_id), room: roomOf(l), botId: botId() } });
  w.postMessage({ t: 'people', key: k, list: [...(presentIn.get(roomOf(l))?.values() || [])] });
}
function stop(k) {
  const a = active.get(k);
  if (!a) return;
  clearTimeout(a.stopTimer);
  active.delete(k);
  worker?.postMessage({ t: 'stop', key: k });
  if (!active.size) idleWorker();
}

// ---------------------------------------------------------------- soundboard
// A sound played in an Ember voice room is also played to the linked Discord channel (the bot mixes it in with everyone).
// Only this server's own sounds (never the external ones: this instance fetches nothing). Decoded to mono 48 kHz PCM with
// the built-in WAV reader or the optional WebAssembly decoders (mp3, ogg Opus / Vorbis, flac), then ffmpeg when it is installed
// (EMBER_FFMPEG / PATH, like video compression) for anything left (m4a); a sound none of them can read only plays on the Ember side.
const sfxCache = new Map(); // file -> Promise<Int16Array|null>
const SFX_MAX_SAMPLES = 48000 * 6;
function wavPcm(b) {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  for (let i = 12; i + 8 <= b.length;) {
    const id = b.toString('latin1', i, i + 4), n = b.readUInt32LE(i + 4);
    if (id === 'fmt ' && i + 24 <= b.length) fmt = { tag: b.readUInt16LE(i + 8), ch: b.readUInt16LE(i + 10), rate: b.readUInt32LE(i + 12), bits: b.readUInt16LE(i + 22) };
    if (id === 'data') {
      if (!fmt || (fmt.tag !== 1 && fmt.tag !== 0xfffe) || fmt.bits !== 16 || !fmt.ch || !fmt.rate) return null;
      const end = Math.min(b.length, i + 8 + n), frames = Math.floor((end - i - 8) / (2 * fmt.ch)), outLen = Math.min(SFX_MAX_SAMPLES, Math.floor(frames * 48000 / fmt.rate));
      const out = new Int16Array(outLen), at = f => { let v = 0; for (let c = 0; c < fmt.ch; c++) v += b.readInt16LE(i + 8 + (f * fmt.ch + c) * 2); return v / fmt.ch; };
      for (let o = 0; o < outLen; o++) { const p = o * fmt.rate / 48000, f = Math.floor(p), t = p - f; out[o] = Math.round(at(f) * (1 - t) + at(Math.min(frames - 1, f + 1)) * t); } // linear resample
      return out;
    }
    i += 8 + n + (n & 1);
  }
  return null;
}
// mp3 / ogg (Opus, Vorbis) / flac with the optional WebAssembly decoders (no native tools needed); null when they're not installed
const WASM = { mp3: ['mpg123-decoder', 'MPEGDecoder'], opus: ['ogg-opus-decoder', 'OggOpusDecoder'], vorbis: ['@wasm-audio-decoders/ogg-vorbis', 'OggVorbisDecoder'], flac: ['@wasm-audio-decoders/flac', 'FLACDecoder'] };
async function wasmPcm(buf, ext) {
  const kind = ext === 'ogg' ? (buf.includes('OpusHead') ? 'opus' : 'vorbis') : ext;
  const spec = WASM[kind];
  if (!spec) return null;
  let d;
  try {
    d = new (await import(spec[0]))[spec[1]]();
    await d.ready;
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
    const r = kind === 'mp3' ? d.decode(u8) : await d.decodeFile(u8);
    const ch = r?.channelData || [], rate = r?.sampleRate, frames = ch[0]?.length || 0;
    if (!frames || !rate) return null;
    const outLen = Math.min(SFX_MAX_SAMPLES, Math.floor(frames * 48000 / rate)), out = new Int16Array(outLen);
    const at = f => { let v = 0; for (const c of ch) v += c[f]; return v / ch.length; };
    for (let o = 0; o < outLen; o++) { const p = o * rate / 48000, f = Math.floor(p), t = p - f; const v = (at(f) * (1 - t) + at(Math.min(frames - 1, f + 1)) * t) * 32767; out[o] = v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v); }
    return out;
  } catch { return null; } finally { try { d?.free(); } catch { /* fine */ } }
}
function ffmpegPcm(abs) {
  const V = require('../video');
  if (!V.available()) return Promise.resolve(null);
  return new Promise(res => {
    let child; const chunks = []; let size = 0;
    try { child = spawn(process.env.EMBER_FFMPEG || 'ffmpeg', ['-v', 'error', '-nostdin', '-i', abs, '-t', '5.5', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return res(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 15000);
    child.stdout.on('data', d => { size += d.length; if (size <= SFX_MAX_SAMPLES * 2) chunks.push(d); });
    child.on('error', () => { clearTimeout(timer); res(null); });
    child.on('close', code => { clearTimeout(timer); const b = Buffer.concat(chunks); res(code === 0 && b.length >= 2 ? new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length - (b.length % 2))) : null); });
  });
}
function soundPcm(file) {
  let p = sfxCache.get(file);
  if (!p) {
    const abs = path.join(require('../uploads').root(), file);
    p = (async () => { try { const buf = fs.readFileSync(abs), ext = path.extname(file).slice(1).toLowerCase(); return (ext === 'wav' && wavPcm(buf)) || await wasmPcm(buf, ext) || await ffmpegPcm(abs); } catch { return null; } })();
    sfxCache.set(file, p);
    if (sfxCache.size > 24) sfxCache.delete(sfxCache.keys().next().value);
    p.then(r => { if (!r && sfxCache.get(file) === p) sfxCache.delete(file); }); // (failed: try again next time)
  }
  return p;
}
// called by the gateway after a voice_sound went to the Ember room
async function playSound(room, sound) {
  if (!sound?.id || sound.external || !worker) return;
  const a = [...active.values()].find(x => roomOf(x.link) === room);
  if (!a) return;
  const row = db.get('SELECT file FROM sounds WHERE sid = ?', String(sound.id));
  if (!row?.file || row.file.includes('..')) return;
  const pcm = await soundPcm(row.file);
  if (pcm && worker && active.get(a.key) === a) worker.postMessage({ t: 'sfx', key: a.key, pcm, gain: (Number(sound.volume) || 100) / 100 });
}

// ---------------------------------------------------------------- the worker + its pseudo sockets
let worker = null, restarts = 0, idleTimer = null;
const socks = new Map(); // worker sock id -> pseudo socket (what voice.js sends frames to)
function sockFor(id) {
  let s = socks.get(id);
  if (!s) {
    s = { readyState: 1, bridgeSock: id, send: raw => { try { worker?.postMessage({ t: 'frame', sock: id, frame: JSON.parse(raw) }); } catch { /* gone */ } } };
    socks.set(id, s);
  }
  return s;
}
function closeSock(id) {
  const s = socks.get(id);
  if (!s) return;
  socks.delete(id);
  try { V().leave(s); } catch { /* gone */ }
  s.readyState = 3;
}
const fail = (s, msg, e) => s.send(JSON.stringify({ type: 'chat_error', nonce: msg.nonce, request: msg.type, error: e.code || 'server_error' }));

async function onWorker(m) {
  if (m.t === 'log') return log(m.msg);
  if (m.t === 'op4') { B().clientFor('discord', m.d?.guild_id)?.sendOp(4, m.d); return; }
  if (m.t === 'leave') return closeSock(m.sock);
  const s = sockFor(m.sock);
  if (m.t === 'join') {
    try {
      const r = await V().virtualJoin(s, m.person, m.room);
      s.send(JSON.stringify({ type: 'chat_rtc_joined', nonce: m.nonce, room: r.room, iceServers: r.iceServers, people: r.people }));
    } catch (e) { fail(s, { type: 'chat_rtc_join', nonce: m.nonce }, e); }
  } else if (m.t === 'rtc') {
    const msg = m.msg || {};
    if (!/^chat_rtc_(publish|connected|subscribe|answer|ice|close)$/.test(String(msg.type))) return;
    try { await V().handle(s, { id: 0, principal: '', username: '' }, msg, f => s.send(JSON.stringify(f))); } catch (e) { fail(s, msg, e); }
  }
}

function ensureWorker() {
  clearTimeout(idleTimer); idleTimer = null;
  if (worker) return worker;
  if (!canRun()) return null;
  const w = worker = new Worker(path.join(__dirname, 'voice-worker.js'));
  w.on('message', m => { onWorker(m).catch(e => log(`[vbridge] ${m?.t}: ${e.message}`)); });
  w.on('error', e => log(`[vbridge] worker crashed: ${e.stack || e.message}`));
  w.on('exit', code => {
    if (worker !== w) return;
    worker = null;
    for (const id of [...socks.keys()]) closeSock(id);
    if (!active.size) return;
    // it died with links up: start them again (backing off if it keeps dying)
    const again = [...active.values()].map(a => a.link);
    active.clear();
    const wait = Math.min(60000, 2000 * 2 ** Math.min(restarts++, 5));
    log(`[vbridge] worker exited (${code}) - restarting in ${wait / 1000}s`);
    setTimeout(() => { for (const l of again) evaluate(l); }, wait).unref?.();
  });
  return w;
}
// nothing bridged for a minute: let the worker go (its memory, the Discord voice libraries)
function idleWorker() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!active.size && worker) { const w = worker; worker = null; for (const id of [...socks.keys()]) closeSock(id); w.terminate().catch(() => {}); restarts = 0; } }, 60000);
  idleTimer.unref?.();
}

// ---------------------------------------------------------------- lifecycle
let unwatch = null;
function init() {
  unwatch?.();
  unwatch = V().watchRooms(onRoom);
}
// links changed (linked / unlinked / switched off): show the right people and start / stop
function linksChanged() {
  const live = new Set(voiceLinks().map(keyOf));
  for (const k of [...active.keys()]) if (!live.has(k)) stop(k);
  const rooms = new Set(voiceLinks().map(roomOf));
  for (const [room, m] of [...presentIn]) if (!rooms.has(room)) { for (const pr of m.keys()) V().setVirtualPresence(room, null, pr); presentIn.delete(room); }
  for (const l of voiceLinks()) refreshLink(l);
}
function shutdown() {
  unwatch?.(); unwatch = null;
  for (const k of [...active.keys()]) stop(k);
  for (const [room, m] of [...presentIn]) for (const pr of m.keys()) V().setVirtualPresence(room, null, pr);
  presentIn.clear(); states.clear();
  const w = worker; worker = null;
  for (const id of [...socks.keys()]) closeSock(id);
  if (w) setTimeout(() => w.terminate().catch(() => {}), 500).unref?.();
}
const status = () => ({ available: canRun(), active: [...active.keys()], worker: !!worker });

module.exports = { init, shutdown, onDispatch, linksChanged, status, playSound, VOICE_TYPES, canRun, _test: { soundPcm, wasmPcm, wavPcm, states, presentIn, active, socks, onWorker, sockFor } };
