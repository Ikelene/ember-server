'use strict';
// Voice over Cloudflare Realtime (PROTOCOL §10): ported from Nookara's cf-realtime.js + the chat_rtc_* handlers in chat.js.
// The client never sees the SFU app secret, only expiring ICE credentials and SDP. Rooms are named bf_<cid>.
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const C = require('./communities');
const { P } = require('./perms');
const { err, clean } = require('./util');

const gw = () => require('./gateway');
const BASE = 'https://rtc.live.cloudflare.com/v1';

// ---------- Cloudflare Realtime boundary ----------
let httpFetch = (...a) => fetch(...a); // injectable for tests
const setFetch = fn => { httpFetch = fn || ((...a) => fetch(...a)); iceCache = null; };
const cf = () => config.get().voice;
const configured = () => config.voiceConfigured();
async function request(url, token, method = 'POST', body) {
  const res = await httpFetch(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errorCode || json.errors?.length) throw Object.assign(new Error(json.errorCode || json.errors?.[0]?.message || `realtime_${res.status}`), { code: 'realtime_upstream', status: res.status });
  return json;
}
const app = (p, method, body) => request(`${BASE}/apps/${cf().cf_app_id}${p}`, cf().cf_app_secret, method, body);
const R = {
  createSession: async () => (await app('/sessions/new')).sessionId,
  publish: (id, sessionDescription, tracks) => app(`/sessions/${encodeURIComponent(id)}/tracks/new`, 'POST', { sessionDescription, tracks }),
  subscribe: (id, tracks) => app(`/sessions/${encodeURIComponent(id)}/tracks/new`, 'POST', { tracks }),
  renegotiate: (id, sessionDescription) => app(`/sessions/${encodeURIComponent(id)}/renegotiate`, 'PUT', { sessionDescription }),
  closeTracks: (id, mids) => app(`/sessions/${encodeURIComponent(id)}/tracks/close`, 'PUT', { tracks: mids.map(mid => ({ mid })), force: true }),
  // the Connection API has no session DELETE: force-close every media flow; Cloudflare reclaims idle sessions itself
  async closeSession(id) {
    if (!id || !configured()) return;
    const info = await app(`/sessions/${encodeURIComponent(id)}`, 'GET');
    const mids = (info.tracks || []).filter(t => t?.mid != null && t.status !== 'inactive').map(t => String(t.mid));
    if (mids.length) return R.closeTracks(id, mids);
  },
};
let iceCache = null;
R.iceServers = () => iceServers();
async function iceServers(ttl = 14400) { // credentials live 4h; hand out one set for 30 min
  if (iceCache && Date.now() - iceCache.at < 30 * 60 * 1000) return iceCache.servers;
  const v = cf();
  const out = await request(`${BASE}/turn/keys/${encodeURIComponent(v.cf_turn_key_id)}/credentials/generate-ice-servers`, v.cf_turn_token, 'POST', { ttl: Math.max(600, Math.min(86400, ttl)) });
  if (!Array.isArray(out.iceServers)) throw Object.assign(new Error('turn_upstream'), { code: 'turn_upstream' });
  iceCache = { at: Date.now(), servers: out.iceServers };
  return iceCache.servers;
}

// ---------- backend: own Cloudflare keys, else Nookara's voice broker (PROTOCOL §12.7), else none ----------
const broker = () => require('./relay/broker');
// cid: the server the call is in. A server whose limits leave out custom_voice_keys (PROTOCOL §19) never uses the homeserver's own keys
const backendName = (cid = null) => (configured() && require('./limits').allows('custom_voice_keys', cid) ? 'direct' : broker().usable() ? 'broker' : null);
const backendOf = p => (p?.backend === 'broker' ? broker().R : R);
// discovery features.voice
const available = () => configured() || broker().available();

// ---------- rooms ----------
const voiceIn = new Map();   // room -> Map(userId -> { id, username, muted, deafened, camera, streaming, since })
const rtcRooms = new Map();  // room -> Map(socket -> participant); socket identity keeps one tab from removing another
const rtcBySocket = new WeakMap();
const rtcOf = room => { if (!rtcRooms.has(room)) rtcRooms.set(room, new Map()); return rtcRooms.get(room); };
// people bridged in from another platform (src/bridge/voice-bridge.js): the server itself carries their audio, so they have
// no account here. They come with platform + a display name + a picture; clients show those instead of a member card.
const extOf = x => (x?.platform ? { platform: x.platform, name: x.name, avatar: x.avatar || null } : {});
const rtcPublic = room => {
  const live = [...(rtcRooms.get(room) || new Map()).values()].filter(p => p.connected);
  return live.map(p => {
    const seen = new Map(); // everyone subscribed to this person's screen track (one entry per account)
    for (const q of live) if (q !== p && q.userId !== p.userId && (q.subscriptions || []).some(x => x.sessionId === p.publish && x.trackName === 'screen')) seen.set(q.userId, { userId: q.principal, username: q.username });
    return { userId: p.principal, username: p.username, call: p.call, ...extOf(p), tracks: p.tracks, watchers: [...seen.values()] };
  });
};
const rtcBroadcast = room => { const payload = { type: 'chat_rtc_room', room, people: rtcPublic(room) }; for (const p of rtcOf(room).values()) gw().send(p.sock, payload); syncVideo(room); };
// camera / streaming = what this account sends right now (from any of its tabs), for the voice channel list
const videoOf = (room, userId) => {
  const names = new Set([...(rtcRooms.get(room)?.values() || [])].filter(p => p.connected && p.userId === userId).flatMap(p => p.tracks.map(t => t.trackName)));
  return { camera: names.has('camera'), streaming: names.has('screen') };
};
function syncVideo(room) {
  let changed = false;
  for (const [userId, v] of voiceIn.get(room) || []) {
    if (![...(rtcRooms.get(room)?.values() || [])].some(p => p.connected && p.userId === userId)) continue; // (leaving: voiceLeft tells everyone, or bridged)
    const now = videoOf(room, userId);
    if (!!v.camera !== now.camera || !!v.streaming !== now.streaming) { Object.assign(v, now); changed = true; }
  }
  if (changed) voiceChanged(room);
}

const VOICE_ROOM = /^bf_(c[0-9a-f]{10})$/;
function voiceChannelOf(room) {
  const m = VOICE_ROOM.exec(String(room || ''));
  const ch = m && db.get("SELECT * FROM channels WHERE cid = ? AND type = 'voice'", m[1]);
  return ch || null;
}
const voiceUsers = room => {
  const st = stageOf(room);
  return [...(voiceIn.get(room) || new Map()).values()].map(v => ({ id: v.id, username: v.username, ...extOf(v), muted: v.muted, deafened: v.deafened, camera: !!v.camera, streaming: !!v.streaming, since: v.since,
    ...(st ? { speaker: v.platform ? true : st.speakers.has(v.key), hand: st.hands.get(v.key) || null, invited: st.invited.has(v.key) } : {}) }));
};
// ---- stage channels (a voice channel with config.stage, PROTOCOL §6.12) ----
// Only speakers may send their microphone / camera / screen; everyone else is the audience. The audience raises a hand, a stage
// moderator (Manage channel there) invites them up or moves a speaker back down. Kept in memory: it ends when the room empties.
const stages = new Map(); // room -> { topic, started, speakers: Set(userId), hands: Map(userId -> ms), invited: Set(userId) }
const isStageCh = ch => !!(ch && ch.type === 'voice' && C.cfgOf(ch).stage);
function stageOf(room) {
  if (!isStageCh(voiceChannelOf(room))) { stages.delete(room); return null; }
  if (!stages.has(room) && voiceIn.has(room)) stages.set(room, { topic: '', started: null, speakers: new Set(), hands: new Map(), invited: new Set() });
  return stages.get(room) || EMPTY_STAGE; // (nobody there: an empty stage, never stored)
}
const EMPTY_STAGE = { topic: '', started: null, speakers: new Set(), hands: new Map(), invited: new Set() };
const stageView = room => { const st = stageOf(room); return st ? { topic: st.topic, started: st.started, speakers: st.speakers.size, hands: st.hands.size } : undefined; };
const stageMod = (ch, userId) => { const snap = C.snapById(ch.community_id); return !!(snap && userId && snap.chCan(ch, userId, P.MANAGE_CHANNELS)); };
const mayPublish = (room, p) => { if (p.virtual || !p.userId) return true; const st = stageOf(room); return !st || st.speakers.has(p.userId); };
const stateOf = channels => Object.fromEntries(channels.filter(c => c.type === 'voice').map(c => [c.cid, voiceUsers(`bf_${c.cid}`)]));
const roomWatchers = new Set(); // fn(room): the bridge follows who is in a room
function voiceChanged(room) {
  for (const fn of roomWatchers) { try { fn(room); } catch (e) { console.error('[voice] watcher', e.message); } }
  const ch = voiceChannelOf(room);
  if (!ch) return;
  const c = db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  gw().emit(c.id, { type: 'chat_voice_state', server: c.sid, channel: ch.cid, users: voiceUsers(room), ...(isStageCh(ch) ? { stage: stageView(room) } : {}) });
}
const voiceJoined = (p, room) => { if (!voiceIn.has(room)) voiceIn.set(room, new Map()); voiceIn.get(room).set(p.userId, { key: p.userId, id: p.principal, username: p.username, muted: false, deafened: false, ...videoOf(room, p.userId), since: Date.now() }); voiceChanged(room); };
const voiceLeft = (p, room) => {
  const m = voiceIn.get(room), v = m?.get(p.userId); if (!m?.delete(p.userId)) return; require('./voice-meter').left(v, room);
  const st = stages.get(room);
  if (st) { st.speakers.delete(p.userId); st.hands.delete(p.userId); st.invited.delete(p.userId); if (!st.speakers.size) st.started = null; }
  if (!m.size) { voiceIn.delete(room); stages.delete(room); }
  voiceChanged(room);
};
// someone goes up to the stage or back down to the audience
async function setSpeaker(room, userId, on) {
  const st = stageOf(room);
  if (!st || st === EMPTY_STAGE) return;
  st.invited.delete(userId); st.hands.delete(userId);
  if (on) { st.speakers.add(userId); if (!st.started) st.started = Date.now(); }
  else {
    st.speakers.delete(userId); if (!st.speakers.size) st.started = null;
    for (const p of rtcRooms.get(room)?.values() || []) { // down in the audience: whatever they were sending stops
      if (p.userId !== userId || p.virtual || !p.tracks?.length) continue;
      const off = p.tracks;
      try { await backendOf(p).closeTracks(p.publish, off.map(t => t.mid)); } catch (e) { console.error('[voice] stage close tracks', e.message); }
      p.tracks = [];
      gw().send(p.sock, { type: 'chat_rtc_tracks_closed', room, tracks: off.map(t => t.trackName), reason: 'audience' });
      if (p.connected) rtcBroadcast(room);
    }
  }
  voiceChanged(room);
}

// may this person join this room? (null = yes, otherwise why not)
function voiceDenied(me, room) {
  const ch = voiceChannelOf(room);
  if (!ch) return 'not_allowed';
  const snap = C.snapById(ch.community_id);
  if (!snap.isMember(me.id)) return 'not_a_member';
  if (!snap.chCan(ch, me.id, P.CONNECT)) return 'not_allowed'; // (Connect in this channel, overwrites included: PROTOCOL §6.5)
  if (require('./moderation').timeoutUntil(snap.c, me.id)) return 'timed_out';
  const limit = Number(C.cfgOf(ch).user_limit) || 0;
  const here = voiceIn.get(room);
  if (limit && here && here.size >= limit && !here.has(me.id) && !snap.can(me.id, P.MANAGE_CHANNELS)) return 'channel_full';
  return null;
}

// A gateway socket that drops (wifi blip, proxy or tunnel hiccup) doesn't end the call at once: the media runs straight
// between the browser and Cloudflare, so the participant is parked for RESUME_GRACE_MS and a new socket of the same
// account can take it over with chat_rtc_resume + the token it got in chat_rtc_joined. Nobody else sees a leave/join.
let RESUME_GRACE_MS = 30 * 1000;
const newResumeToken = () => crypto.randomBytes(18).toString('base64url');
const newCallId = () => crypto.randomBytes(6).toString('base64url'); // one connection to a call: somebody who left and came back has another
function park(sock) {
  const p = rtcBySocket.get(sock);
  if (!p) return;
  if (!p.connected || !p.resume) return leave(sock); // (still negotiating: nothing worth keeping)
  rtcBySocket.delete(sock);
  p.parked = true;
  clearTimeout(p.parkTimer);
  p.parkTimer = setTimeout(() => { if (p.parked) drop(p); }, RESUME_GRACE_MS);
  p.parkTimer.unref?.();
}
// the media of each m= section of an SDP by its mid: Map(mid -> 'audio' | 'video' | ...)
const TRACK_MEDIA = { audio: 'audio', screen_audio: 'audio', camera: 'video', screen: 'video' };
function mediaByMid(sdp) {
  const out = new Map();
  let kind = null;
  for (const line of String(sdp || '').split(/\r?\n/)) {
    if (line.startsWith('m=')) kind = line.slice(2).split(' ')[0];
    else if (line.startsWith('a=mid:') && kind) out.set(line.slice(6).trim(), kind);
  }
  return out;
}
// permissions changed in a community (PROTOCOL §6.5): everyone in its voice channels is checked again. No Connect any more: out
// of the call (chat_rtc_left { room, reason: "not_allowed" }); a track they may no longer send (Speak / Video / Stream) is
// closed (chat_rtc_tracks_closed { room, tracks })
const TRACK_BIT = () => ({ audio: P.SPEAK, camera: P.VIDEO, screen: P.STREAM, screen_audio: P.STREAM });
async function recheck(communityId) {
  const snap = C.snapById(communityId);
  if (!snap) return;
  for (const [room, people] of [...rtcRooms]) {
    const ch = voiceChannelOf(room);
    if (!ch || ch.community_id !== communityId) continue;
    for (const p of [...people.values()]) {
      if (p.virtual || !p.userId) continue;
      if (!snap.chCan(ch, p.userId, P.CONNECT)) { gw().send(p.sock, { type: 'chat_rtc_left', room, reason: 'not_allowed' }); drop(p); continue; }
      const bits = TRACK_BIT(), audience = !mayPublish(room, p), off = (p.tracks || []).filter(t => audience || (bits[t.trackName] && !snap.chCan(ch, p.userId, bits[t.trackName])));
      if (!off.length) continue;
      try { await backendOf(p).closeTracks(p.publish, off.map(t => t.mid)); } catch (e) { console.error('[voice] close tracks', e.message); }
      p.tracks = p.tracks.filter(t => !off.includes(t));
      gw().send(p.sock, { type: 'chat_rtc_tracks_closed', room, tracks: off.map(t => t.trackName), reason: audience ? 'audience' : 'not_allowed' });
      if (p.connected) rtcBroadcast(room);
    }
  }
}
function leave(sock) {
  const p = rtcBySocket.get(sock);
  if (!p) return;
  drop(p);
}
function drop(p) {
  clearTimeout(p.parkTimer); p.parked = false;
  if (rtcBySocket.get(p.sock) === p) rtcBySocket.delete(p.sock);
  const people = rtcRooms.get(p.room);
  if (people?.get(p.sock) !== p) return; // (already gone)
  people.delete(p.sock);
  if (!people.size) rtcRooms.delete(p.room); else rtcBroadcast(p.room);
  // only drop the voice-state entry when no other tab of the same account is still connected in the room
  const stillThere = [...(people?.values() || [])].some(q => q.userId === p.userId && q.connected);
  if (p.connected && !stillThere && !p.virtual) voiceLeft(p, p.room);
  const be = backendOf(p);
  Promise.allSettled([be.closeSession(p.publish), p.receive && be.closeSession(p.receive)]).catch(() => {});
}
function removeMember(userId, communityId, reason = 'membership_removed') {
  for (const [room, people] of [...rtcRooms]) {
    if (voiceChannelOf(room)?.community_id !== communityId) continue;
    for (const p of [...people.values()]) if (p.userId === Number(userId)) {
      gw().send(p.sock, { type: 'chat_rtc_left', room, reason });
      drop(p); // (parked ones too)
    }
  }
}
// every call in one server ends (its voice minutes ran out: voice-meter.js)
function endCalls(communityId, reason) {
  for (const [room, people] of [...rtcRooms]) {
    if (voiceChannelOf(room)?.community_id !== communityId) continue;
    for (const p of [...people.values()]) { if (p.virtual) continue; gw().send(p.sock, { type: 'chat_rtc_left', room, reason }); drop(p); }
  }
}
function allocated(requested, results) {
  const remaining = (results || []).filter(r => r && r.mid != null && !r.errorCode && !r.error);
  return requested.map(t => {
    let i = remaining.findIndex(r => r.trackName === t.trackName && (!t.sessionId || !r.sessionId || r.sessionId === t.sessionId));
    if (i < 0) i = remaining.findIndex(r => r.trackName === t.trackName);
    if (i < 0) return null;
    const result = remaining.splice(i, 1)[0];
    return { ...t, mid: String(result.mid), sessionId: result.sessionId || t.sessionId };
  }).filter(Boolean);
}
const validDescription = d => d && (d.type === 'offer' || d.type === 'answer') && typeof d.sdp === 'string' && d.sdp.length > 20 && d.sdp.length < 200000;

// -> true when the frame was a voice frame (handled; errors are thrown to the gateway, which sends chat_error)
async function handle(sock, me, msg, reply) {
  switch (msg.type) {
    case 'chat_rtc_join': {
      require('./managed').assertWritable();
      const room = String(msg.room || '');
      const denied = voiceDenied(me, room);
      if (denied) throw err(denied, 403);
      require('./voice-meter').assertCanTalk(voiceChannelOf(room).community_id); // the server's voice minutes this month
      const backend = backendName(voiceChannelOf(room)?.community_id ?? null);
      if (!backend) throw err('voice_unavailable', 503);
      leave(sock);
      for (const q of [...(rtcRooms.get(room)?.values() || [])]) if (q.parked && q.userId === me.id) drop(q); // (joining afresh instead of resuming)
      let publish, receive = null, ice;
      if (backend === 'direct') [publish, receive, ice] = await Promise.all([R.createSession(), R.createSession(), iceServers()]);
      else { ice = await broker().R.iceServers(); publish = await broker().R.createSession(); } // the receive session is made on first subscribe (it is metered)
      // Membership can change while the upstream allocates sessions.
      if (sock.readyState !== 1 || voiceDenied(me, room)) {
        const be = backendOf({ backend });
        Promise.allSettled([be.closeSession(publish), receive && be.closeSession(receive)]).catch(() => {});
        throw err('not_a_member', 403);
      }
      // keep negotiating participants private until their browser confirms a real WebRTC connection
      const p = { sock, userId: me.id, principal: me.principal, username: me.username, room, publish, receive, backend, tracks: [], subscriptions: [], connected: false, resume: newResumeToken(), call: newCallId(), at: Date.now() };
      rtcBySocket.set(sock, p); rtcOf(room).set(sock, p);
      reply({ type: 'chat_rtc_joined', nonce: msg.nonce, room, iceServers: ice, people: rtcPublic(room), resume: p.resume });
      return true;
    }
    case 'chat_rtc_resume': { // a new socket takes over this account's call in the room (see park); resume_failed = join again
      const room = String(msg.room || ''), token = typeof msg.resume === 'string' ? msg.resume : '';
      const people = rtcRooms.get(room);
      const p = token && [...(people?.values() || [])].find(q => q.userId === me.id && q.resume && q.resume.length === token.length && crypto.timingSafeEqual(Buffer.from(q.resume), Buffer.from(token)));
      if (!p) throw err('resume_failed', 404);
      if (p.sock !== sock) {
        if (rtcBySocket.get(sock)) leave(sock); // (this socket was somewhere else)
        const denied = voiceDenied(me, room);
        if (denied && denied !== 'channel_full') { drop(p); throw err(denied, 403); }
        clearTimeout(p.parkTimer); p.parked = false;
        if (rtcBySocket.get(p.sock) === p) rtcBySocket.delete(p.sock); // (the old socket may not have noticed it's dead yet)
        people.delete(p.sock);
        p.sock = sock;
        people.set(sock, p); rtcBySocket.set(sock, p);
      }
      p.resume = newResumeToken();
      reply({ type: 'chat_rtc_resumed', nonce: msg.nonce, room, resume: p.resume, tracks: p.tracks, people: rtcPublic(room) });
      return true;
    }
    case 'chat_rtc_publish': {
      const p = rtcBySocket.get(sock);
      if (!p || p.room !== String(msg.room || '') || !validDescription(msg.sessionDescription) || !Array.isArray(msg.tracks)) throw err('not_in_voice', 400);
      const names = new Set();
      const tracks = msg.tracks.slice(0, 4).map(t => ({ location: 'local', mid: clean(t?.mid, 32), trackName: clean(t?.trackName, 40) }))
        .filter(t => t.mid && /^(audio|camera|screen|screen_audio)$/.test(t.trackName) && !names.has(t.trackName) && names.add(t.trackName));
      if (!tracks.length) throw err('no_tracks', 400);
      // each track is what its name says: the SDP's m= section for its mid is audio for audio / screen_audio, video for camera / screen
      { const kinds = mediaByMid(msg.sessionDescription.sdp);
        const wrong = tracks.filter(t => kinds.get(t.mid) !== TRACK_MEDIA[t.trackName]).map(t => t.trackName);
        if (wrong.length) throw err('track_kind_mismatch', 400, { tracks: wrong }); }
      // what this member may send in this channel: Speak (microphone), Video (camera), Stream (screen and its sound)
      { const ch = voiceChannelOf(p.room), snap = ch && C.snapById(ch.community_id);
        const need = { audio: P.SPEAK, camera: P.VIDEO, screen: P.STREAM, screen_audio: P.STREAM };
        const no = snap && me.id ? tracks.filter(t => !snap.chCan(ch, me.id, need[t.trackName])).map(t => t.trackName) : []; // (a bridged voice link has no account here: its own platform decided)
        if (no.length) throw err('no_voice_permission', 403, { tracks: no });
        if (!mayPublish(p.room, p)) throw err('not_a_speaker', 403); } // (a stage: only the people on it)
      const out = await backendOf(p).publish(p.publish, msg.sessionDescription, tracks);
      // a 200 can still hold an error for one allocation: only advertise tracks Cloudflare accepted
      const accepted = allocated(tracks, out.tracks);
      if (!accepted.length) throw err('realtime_track_rejected', 502);
      const next = accepted.map(t => ({ ...t, kind: t.trackName === 'audio' || t.trackName === 'screen_audio' ? 'audio' : 'video' }));
      p.tracks = [...p.tracks.filter(old => !next.some(t => t.trackName === old.trackName)), ...next];
      reply({ type: 'chat_rtc_published', nonce: msg.nonce, room: p.room, sessionDescription: out.sessionDescription, tracks: p.tracks });
      if (p.connected) rtcBroadcast(p.room);
      return true;
    }
    case 'chat_rtc_connected': {
      const p = rtcBySocket.get(sock);
      if (!p || p.room !== String(msg.room || '')) throw err('not_in_voice', 400);
      if (!p.connected) { p.connected = true; rtcBroadcast(p.room); if (!p.virtual) voiceJoined(p, p.room); }
      return true;
    }
    case 'chat_rtc_subscribe': {
      const p = rtcBySocket.get(sock);
      if (!p || p.room !== String(msg.room || '') || !Array.isArray(msg.sources)) throw err('not_in_voice', 400);
      const allowed = rtcOf(p.room);
      const wanted = [], refs = [], seen = new Set();
      for (const source of msg.sources.slice(0, 30)) {
        const name = clean(source?.trackName, 40);
        // in the call twice (a second tab, or an old connection that hasn't been noticed dead yet): the newest one that is connected
        const theirs = [...allowed.values()].filter(x => x.principal === String(source?.userId) && x.sock !== sock && x.tracks.some(t => t.trackName === name)).reverse();
        const owner = theirs.find(x => x.connected && !x.parked) || theirs.find(x => x.connected) || theirs[0];
        const key = owner && `${owner.publish}:${name}`;
        if (owner && !seen.has(key)) { seen.add(key); refs.push({ userId: owner.principal, username: owner.username, sessionId: owner.publish, trackName: name }); }
      }
      // the client sends its authoritative desired subscription snapshot: retire what disappeared first
      const desired = new Set(refs.map(r => `${r.sessionId}:${r.trackName}`));
      const stale = (p.subscriptions || []).filter(s => !desired.has(`${s.sessionId}:${s.trackName}`));
      if (stale.length && p.receive) await backendOf(p).closeTracks(p.receive, stale.map(s => s.mid));
      p.subscriptions = (p.subscriptions || []).filter(s => !stale.includes(s));
      const watchChanged = stale.some(s => s.trackName === 'screen');
      for (const ref of refs) if (!p.subscriptions.some(s => s.sessionId === ref.sessionId && s.trackName === ref.trackName)) wanted.push({ location: 'remote', sessionId: ref.sessionId, trackName: ref.trackName });
      if (!wanted.length) { reply({ type: 'chat_rtc_ready', nonce: msg.nonce, room: p.room, session: 'receive' }); if (watchChanged && p.connected) rtcBroadcast(p.room); return true; }
      if (!p.receive) p.receive = await backendOf(p).createSession();
      const out = await backendOf(p).subscribe(p.receive, wanted);
      const remoteTracks = allocated(wanted, out.tracks).map(t => ({ ...t, ...(refs.find(x => x.sessionId === t.sessionId && x.trackName === t.trackName) || {}) }));
      p.subscriptions = [...p.subscriptions, ...remoteTracks];
      // refused tracks are reported, so the client asks again: nothing was sent on them yet (empty_track_error) when somebody has only just joined
      const rejected = refs.filter(r => !p.subscriptions.some(s => s.sessionId === r.sessionId && s.trackName === r.trackName)).map(r => ({ userId: r.userId, trackName: r.trackName }));
      if (rejected.length) console.warn('[voice] subscribe refused', rejected.length, 'of', wanted.length, [...new Set((out.tracks || []).map(t => t?.errorCode).filter(Boolean))].join(',') || 'no error code', rejected.map(r => { const o = [...allowed.values()].filter(x => x.principal === r.userId && x.tracks.some(t => t.trackName === r.trackName)); return `${r.userId}/${r.trackName} (${o.map(x => `joined ${Math.round((Date.now() - x.at) / 1000)}s ago${x.parked ? ', socket gone' : ''}${x.connected ? '' : ', not connected'}`).join('; ')})`; }).join(', '), 'for', p.principal);
      if (!remoteTracks.length) throw err('realtime_track_rejected', 502);
      if ((watchChanged || remoteTracks.some(t => t.trackName === 'screen')) && p.connected) setImmediate(() => rtcBroadcast(p.room));
      reply({ type: 'chat_rtc_offer', nonce: msg.nonce, room: p.room, session: 'receive', sessionDescription: out.sessionDescription, tracks: remoteTracks, rejected });
      return true;
    }
    case 'chat_rtc_answer': {
      const p = rtcBySocket.get(sock);
      const session = msg.session === 'publish' ? p?.publish : msg.session === 'receive' ? p?.receive : null;
      if (!session || !validDescription(msg.sessionDescription)) throw err('not_in_voice', 400);
      await backendOf(p).renegotiate(session, msg.sessionDescription);
      reply({ type: 'chat_rtc_ready', nonce: msg.nonce, room: p.room, session: msg.session });
      return true;
    }
    case 'chat_rtc_close': {
      const p = rtcBySocket.get(sock), names = Array.isArray(msg.tracks) ? msg.tracks.map(x => clean(x, 40)) : [];
      if (!p || p.room !== String(msg.room || '')) throw err('not_in_voice', 400);
      const closing = p.tracks.filter(t => names.includes(t.trackName));
      if (closing.length) await backendOf(p).closeTracks(p.publish, closing.map(t => t.mid));
      p.tracks = p.tracks.filter(t => !names.includes(t.trackName));
      if (p.connected) rtcBroadcast(p.room);
      reply({ type: 'chat_rtc_ready', nonce: msg.nonce, room: p.room, session: 'publish' });
      return true;
    }
    case 'chat_rtc_ice': {
      const p = rtcBySocket.get(sock);
      if (!p || p.room !== String(msg.room || '')) throw err('not_in_voice', 400);
      reply({ type: 'chat_rtc_ready', nonce: msg.nonce, room: p.room, session: 'ice', iceServers: await backendOf(p).iceServers() });
      return true;
    }
    case 'chat_rtc_leave': leave(sock); return true;
    case 'chat_voice_mute': { // extension: set your muted / deafened flags shown in chat_voice_state
      const p = rtcBySocket.get(sock);
      if (!p || !p.connected) throw err('not_in_voice', 400);
      const v = voiceIn.get(p.room)?.get(p.userId);
      if (v) { v.muted = !!msg.muted; v.deafened = !!msg.deafened; voiceChanged(p.room); }
      return true;
    }
    // ---- stage channels (PROTOCOL §6.12) ----
    case 'chat_voice_hand': { // the audience raises / lowers a hand
      const p = rtcBySocket.get(sock), st = p?.connected && stageOf(p.room);
      if (!st) throw err('not_in_stage', 400);
      if (msg.raised && !st.speakers.has(p.userId)) { if (!st.hands.has(p.userId)) st.hands.set(p.userId, Date.now()); } else st.hands.delete(p.userId);
      voiceChanged(p.room);
      return true;
    }
    case 'chat_voice_speaker': { // { room, user?, speaker }: yourself (step down, or go up when invited / a moderator), or someone else (moderators)
      const p = rtcBySocket.get(sock), st = p?.connected && stageOf(p.room);
      if (!st) throw err('not_in_stage', 400);
      const ch = voiceChannelOf(p.room), mod = stageMod(ch, me.id), on = !!msg.speaker;
      const target = msg.user == null || msg.user === me.principal || msg.user === me.username ? me.id
        : [...(voiceIn.get(p.room)?.values() || [])].find(v => !v.platform && (v.id === msg.user || v.username === msg.user))?.key;
      if (target == null) throw err('not_in_stage', 404);
      if (target === me.id) {
        if (on && !mod && !st.invited.has(me.id)) throw err('not_allowed', 403);
        if (!on && msg.decline) { st.invited.delete(me.id); voiceChanged(p.room); return true; } // (said no to an invite)
        await setSpeaker(p.room, me.id, on);
      } else {
        if (!mod) throw err('not_allowed', 403);
        if (on) { if (!st.speakers.has(target)) { st.invited.add(target); st.hands.delete(target); voiceChanged(p.room); } } // (an invite: they say yes themselves)
        else await setSpeaker(p.room, target, false);
      }
      return true;
    }
    case 'chat_voice_topic': { // moderators: what the stage is about right now
      const p = rtcBySocket.get(sock), st = p?.connected && stageOf(p.room);
      if (!st) throw err('not_in_stage', 400);
      if (!stageMod(voiceChannelOf(p.room), me.id)) throw err('not_allowed', 403);
      st.topic = clean(msg.topic, 120) || '';
      voiceChanged(p.room);
      return true;
    }
    default: return false;
  }
}

// ---------- bridged participants (src/bridge/voice-bridge.js) ----------
// The bridge's pseudo sockets join without an account or membership check: the bridge only uses rooms of channels the
// server's Manage server people linked. person = { principal, username, platform, name, avatar } (no account behind it).
// After this, the usual chat_rtc_publish / _connected / _subscribe / _answer frames go through handle() like a bot's.
async function virtualJoin(sock, person, room) {
  const vch = voiceChannelOf(room);
  if (!vch) throw err('not_allowed', 403);
  const backend = backendName(vch.community_id);
  if (!backend) throw err('voice_unavailable', 503);
  leave(sock);
  let publish, receive = null, ice;
  if (backend === 'direct') [publish, receive, ice] = await Promise.all([R.createSession(), R.createSession(), iceServers()]);
  else { ice = await broker().R.iceServers(); publish = await broker().R.createSession(); }
  if (sock.readyState !== 1) { const be = backendOf({ backend }); Promise.allSettled([be.closeSession(publish), receive && be.closeSession(receive)]).catch(() => {}); throw err('cancelled', 409); }
  const p = { sock, userId: person.principal, principal: person.principal, username: person.username, ...extOf(person), virtual: true, room, publish, receive, backend, tracks: [], subscriptions: [], connected: false, resume: null, call: newCallId(), at: Date.now() };
  rtcBySocket.set(sock, p); rtcOf(room).set(sock, p);
  return { room, iceServers: ice, people: rtcPublic(room) };
}
// someone over there is (entry) / isn't (null) in the linked voice channel: shown in the room like anyone here
function setVirtualPresence(room, entry, key) {
  if (entry) {
    if (!voiceIn.has(room)) voiceIn.set(room, new Map());
    const was = voiceIn.get(room).get(entry.principal);
    const next = { id: entry.principal, username: entry.username, ...extOf(entry), muted: !!entry.muted, deafened: !!entry.deafened, since: was?.since || Date.now() };
    if (was && JSON.stringify(was) === JSON.stringify(next)) return;
    voiceIn.get(room).set(entry.principal, next);
  } else {
    const m = voiceIn.get(room);
    if (!m?.delete(key)) return;
    if (!m.size) voiceIn.delete(room);
  }
  voiceChanged(room);
}
// the real people (with an account here) in a room, connected or not yet
const realPeopleIn = room => [...(voiceIn.get(room)?.values() || [])].filter(v => !v.platform);
const watchRooms = fn => { roomWatchers.add(fn); return () => roomWatchers.delete(fn); };

// the voice room this socket is in (any state, incl. still connecting) and every socket in a room: used by the soundboard
const roomOf = sock => rtcBySocket.get(sock)?.room || null;
const socketsIn = room => [...(rtcRooms.get(room)?.keys() || [])];

module.exports = { stageView, setSpeaker, recheck, mediaByMid, handle, leave, park, endCalls, _setResumeGraceMs: ms => { RESUME_GRACE_MS = ms; }, removeMember, stateOf, configured, available, backendName, setFetch, voiceDenied, rtcRooms, voiceIn, roomOf, socketsIn, voiceChannelOf, virtualJoin, setVirtualPresence, realPeopleIn, watchRooms };
