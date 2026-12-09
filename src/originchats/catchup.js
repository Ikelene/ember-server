'use strict';
// What someone missed (PROTOCOL §21). originChats' app asks three ways: `ready` carries the unreads when it connects (or it sends
// unreads_get), pings_get is its inbox of mentions, and a server it hasn't opened for an hour "sleeps": the socket closes and every
// 20 s it asks GET <address>/unreads with the session token from ready, for the unreads and the newest mentions (it shows those
// as they would have come in, and starts asleep after a restart too). All three are answered from here.
const crypto = require('crypto');
const auth = require('../auth');
const db = require('../db');
const { limiter } = require('../util');
const T = require('./map');

const C = () => require('../communities');
const M = () => require('../messages');
const sec = T.sec;
const PINGS = 25; // (the newest mentions in a poll: their app keeps the ones after the last it showed)
const polls = limiter(30, 60000); // per token: their app asks once every 20 s

// per channel their app can show: { unread_count, ping_count, last_viewed (s or null), total_messages }
function unreads(sid, me, s) {
  const out = {}, chans = C().serverDetail(sid, me).channels.map(v => [v, s.snap.channels.find(ch => ch.cid === v.cid)]).filter(([, ch]) => ch && T.Space.talks(ch));
  const ids = chans.map(([v]) => Number(v.last_read_id)).filter(Boolean), at = new Map(ids.length ? db.all(`SELECT id, created_at FROM messages WHERE id IN (${db.inList(ids)})`, ...ids).map(r => [Number(r.id), r.created_at]) : []);
  // (total_messages only has to grow with every message: their app compares it after it slept)
  for (const [v, ch] of chans) out[s.channelNames.get(ch.id)] = { unread_count: v.unread_count, ping_count: v.mentions, last_viewed: at.has(Number(v.last_read_id)) ? sec(at.get(Number(v.last_read_id))) : null, total_messages: Number(ch.last_message_id) || 0 };
  return out;
}
// a search of the server, as their app wants a page of it under `key`
function found(sid, me, s, place, q, offset, key, opts = {}) {
  const off = Math.max(0, Math.min(Math.trunc(Number(offset)) || 0, 500)), r = M().searchServer(sid, me, q, { offset: off, ...opts });
  const shown = r.messages.map(m => { const ch = s.snap.channels.find(v => v.cid === m.channel); return ch && T.Space.talks(ch) ? { ...s.message(m, me, place), channel: s.channelNames.get(ch.id) } : null; }).filter(Boolean);
  return { [key]: shown, total: r.total, offset: off, limit: r.messages.length, has_more: r.messages.length > 0 && off + r.messages.length < r.total && off < 500 };
}
const pings = (sid, me, s, place, offset) => found(sid, me, s, place, 'mentions:me', offset, 'messages');

// GET <address>/unreads -> { status, body?, headers? }. 401: the token is no good (their app forgets it and signs in again).
// Somebody who isn't a member any more gets a 404, which their app leaves alone: opening the server connects with the token, and that
// says why (kicked, banned, left), where a 401 would have it sign in again from scratch, back into an open server they were kicked from
function poll(c, place, req, space) {
  const token = auth.bearer(req), s = token && auth.resolveSession(token);
  if (!s || s.user.domain !== T.ROTUR || !s.scopes.includes('chat')) return { status: 401, body: { error: 'invalid_session' } };
  if (!polls.hit(crypto.createHash('sha256').update(token).digest('base64url'))) return { status: 429, body: { error: 'rate_limited' }, headers: { 'Retry-After': '20' } };
  if (s.user.banned || !C().snapOf(c).isMember(s.user.id)) return { status: 404, body: { error: 'not_a_member' } };
  const sp = space();
  if (!sp) return { status: 404, body: { error: 'not_found' } };
  const me = auth.userById(s.user.id);
  return { status: 200, body: { unreads: unreads(c.sid, me, sp), pings: pings(c.sid, me, sp, place, 0).messages.slice(0, PINGS) } };
}
// the answer, with an ETag: their app's fetch asks with If-None-Match, and an unchanged one is a 304 with nothing in it
function send(req, res, out, encode) {
  const body = encode(out.body), tag = `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
  const head = { 'Cache-Control': 'private, no-cache', Vary: 'Authorization', ...(out.status === 200 ? { ETag: tag } : {}), ...(out.headers || {}) };
  const inm = String(req.headers['if-none-match'] || '');
  if (out.status === 200 && inm.split(',').map(v => v.trim().replace(/^W\//, '')).includes(tag)) { res.writeHead(304, head); return res.end(); }
  res.writeHead(out.status, { ...head, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

module.exports = { unreads, found, pings, poll, send, _test: { polls } };
