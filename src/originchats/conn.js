'use strict';
// One connection of originChats' app to one Ember server (PROTOCOL §21): signing in and joining here, what it asks in commands.js.
// What happens comes from the gateway: this is a socket there like any other (VSock), so it gets what its person may see and
// nothing else, and events.js translates every event on its way out.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const auth = require('../auth');
const db = require('../db');
const { P } = require('../perms');
const { err, limiter } = require('../util');
const X = require('./index');
const T = require('./map');
const ON = require('./events');
const { DO, CAPABILITIES, SCOPES, accessOf } = require('./commands');
const { text: errorText, JOIN, REFUSED } = require('./errors');

const C = () => require('../communities');
const M = () => require('../messages');
const gateway = () => require('../gateway');
const str = v => (typeof v === 'string' ? v : '');
const sec = T.sec;
const MAX_FPS = 60, MAX_QUEUE = 200, SIGN_IN_MS = 5 * 60000, APPLY_MS = 30 * 60000;
const EXPIRED = ['session_expired', 'Your sign-in here ran out.'];
const REMOVED = { kicked: 'You were kicked from this server.', left: 'You left this server.', deleted: 'This server was deleted.' };
const oops = (where, e) => { if (!e.code) console.error('[originchats]', where, e.stack || e.message); };

// the connection as the gateway sees it: a socket it writes to
class VSock extends EventEmitter {
  constructor(to) { super(); this.to = to; this.readyState = 1; }
  send(raw) { if (this.readyState === 1) this.to.frame(JSON.parse(String(raw))); }
  ping() { if (this.readyState === 1) this.emit('pong'); }
  close(code, reason) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close', code, reason);
    this.to.dropped(this, code, reason);
  }
  terminate() { this.close(1006, 'terminated'); }
}

class Conn {
  constructor(ws, { c, place, ip, origin, ua }) {
    Object.assign(this, { ws, place, ip, origin, ua, cid: c.id, sid: c.sid, me: null, token: null, uploadToken: null, applicant: null, sock: null, temp: null, held: null, updated: null, leaving: false });
    Object.assign(this, { alive: true, since: Date.now(), queue: Promise.resolve(), waiting: 0, timers: new Map(), fps: limiter(MAX_FPS, 1000) });
    // what their app asks Rotur to vouch for: this address and nothing else, and this connection only
    this.key = `originChats-${place.base}-${crypto.randomBytes(24).toString('base64url')}`;
    ws.on('pong', () => { this.alive = true; });
    ws.on('message', (raw, binary) => this.take(raw, binary));
  }

  // ---------- the wire ----------
  write(o) { if (this.ws.readyState === 1) this.ws.send(T.filesOut(JSON.stringify(o), this.place)); }
  // (while a command changes something, what it causes waits: the answer is one of those, see echo)
  say(o) { if (this.held) this.held.push(o); else this.write(o); }
  answer(p, o) { this.write({ cmd: p.cmd, ...o, ...(p.listener !== undefined ? { listener: p.listener } : {}) }); }
  fail(p, val) { this.write({ cmd: 'error', val, src: p.cmd.slice(0, 60), ...(p.listener !== undefined ? { listener: p.listener } : {}) }); }
  end(code, reason) { if (this.ws.readyState <= 1) { try { this.ws.close(code, reason); } catch { this.ws.terminate(); } } }
  beat() {
    if (!this.alive || (!this.me && Date.now() - this.since > (this.applicant ? APPLY_MS : SIGN_IN_MS))) return this.ws.terminate();
    this.alive = false;
    try { this.ws.ping(); } catch { /* closing */ }
  }
  closed() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    if (this.me) X.leave(this);
    this.unlisten();
  }
  take(raw, binary) {
    if (!this.fps.hit('x')) return this.end(1008, 'rate_limited');
    let p; try { p = binary ? null : JSON.parse(T.filesIn(raw.toString(), this.place)); } catch { return; }
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.cmd !== 'string') return;
    const at = Date.now();
    if (p.cmd === 'ping') return this.answer(p, { sent_at: p.sent_at, server_received_at: sec(at), server_sent_at: sec(Date.now()) });
    if (this.waiting >= MAX_QUEUE) return this.end(1008, 'rate_limited');
    this.waiting++;
    this.queue = this.queue.then(() => this.run(p)).catch(e => console.error('[originchats]', p.cmd.slice(0, 60), e.stack || e.message)).finally(() => { this.waiting--; });
  }
  async run(p) {
    if (this.ws.readyState !== 1 || !db.raw()) return;
    if (p.cmd === 'auth') return this.auth(p);
    if (p.cmd === 'application_submit') return this.apply(p);
    if (!this.me) return this.fail(p, 'Sign in first.');
    if (!this.still()) return this.out();
    if (!Object.hasOwn(DO, p.cmd)) return this.fail(p, `Unknown command: ${p.cmd.slice(0, 60)}`);
    try {
      const o = await DO[p.cmd](this, p, this.space());
      if (o) this.answer(p, o);
    } catch (e) { oops(p.cmd, e); this.fail(p, errorText(e)); } finally { X.fresh(); }
  }
  // a change comes back to the one who made it as an event: that event, is(it, what act gave), is also the answer. other(): the
  // answer when there was none (nothing changed)
  async echo(p, is, act, other) {
    const held = this.held = [];
    let out, bad = null;
    try { out = await act(); } catch (e) { bad = e; }
    this.held = null;
    const mine = bad ? -1 : held.findIndex(o => is(o, out));
    held.forEach((o, i) => this.write(i === mine && p.listener !== undefined ? { ...o, listener: p.listener } : o));
    if (bad) throw bad;
    if (mine < 0) this.answer(p, other(out));
    return out;
  }

  // ---------- the server ----------
  get c() { return db.get('SELECT * FROM communities WHERE id = ?', this.cid) || null; }
  info(c) { return { name: c.name, icon: T.http(c.icon_url), banner: T.http(c.banner_url) }; }
  start() {
    const c = this.c, max = c.allow_uploads ? C().effectiveUploadMax(c, C().snapOf(c), null) : 0;
    this.write({
      cmd: 'handshake', val: {
        server_time: sec(Date.now()), validator_key: this.key, auth_mode: 'rotur', capabilities: CAPABILITIES, channel_types: [], access_control: accessOf(c),
        attachments: { enabled: max > 0, max_size: max * 1024 * 1024, allowed_types: ['*'], max_attachments_per_user: -1, permanent_tiers: [] },
        uploads: { emoji_allowed_file_types: [], uploads_per_minute: 20 }, limits: { post_content: require('../settings').get(c).messages.max_length },
        server: { ...this.info(c), url: this.place.address, owner: X.ownerOf(c) }, roles: [],
      },
    });
  }
  space() { X.fresh(); const s = X.spaceOf(this.cid); if (!s) throw err('not_a_member', 404); return s; }
  members() { return db.all('SELECT u.* FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ? ORDER BY u.id', this.cid); }
  person(v) { const u = T.userFrom(String(v ?? '')); if (!u) throw err('user_not_found', 404); return u; }
  member(v, s) { const u = this.person(v); if (!s.snap.isMember(u.id)) throw err('user_not_found', 404); return u; }
  channel(p, s) { const ch = s.channel(p.channel, this.me.id); if (!ch) throw err('channel_not_found', 404); return ch; }
  // one message of that channel as Ember has it. Only for who may read its history (own: they just wrote it)
  view(id, ch, s, own = false) {
    if (!/^\d{1,15}$/.test(id) || (!own && !s.snap.chCan(ch, this.me.id, P.READ_HISTORY)) || !db.get('SELECT 1 FROM messages WHERE id = ? AND channel_id = ?', Number(id), ch.id)) throw err('message_not_found', 404);
    return M().withReactions([M().viewById(Number(id), s.snap)])[0];
  }
  // the message a command is about. Its id is the homeserver's, so it has to be one of this server, in a channel their app has
  own(p, s) {
    const id = String(p.id ?? ''), r = /^\d{1,15}$/.test(id) && db.get('SELECT channel_id FROM messages WHERE id = ?', Number(id)), ch = r && s.snap.channels.find(v => v.id === r.channel_id);
    if (!ch || !T.Space.talks(ch) || !s.snap.canView(ch, this.me.id)) throw err('message_not_found', 404);
    return { id, ch };
  }
  found(s, q, offset, key, opts = {}) {
    const off = Math.max(0, Math.min(Math.trunc(Number(offset)) || 0, 500)), r = M().searchServer(this.sid, this.me, q, { offset: off, ...opts });
    const shown = r.messages.map(m => { const ch = s.snap.channels.find(v => v.cid === m.channel); return ch && T.Space.talks(ch) ? { ...s.message(m, this.me, this.place), channel: s.channelNames.get(ch.id) } : null; }).filter(Boolean);
    return { [key]: shown, total: r.total, offset: off, limit: r.messages.length, has_more: r.messages.length > 0 && off + r.messages.length < r.total && off < 500 };
  }
  unreads(s) {
    const out = {}, chans = C().serverDetail(this.sid, this.me).channels.map(v => [v, s.snap.channels.find(ch => ch.cid === v.cid)]).filter(([, ch]) => ch && T.Space.talks(ch));
    const ids = chans.map(([v]) => Number(v.last_read_id)).filter(Boolean), at = new Map(ids.length ? db.all(`SELECT id, created_at FROM messages WHERE id IN (${db.inList(ids)})`, ...ids).map(r => [Number(r.id), r.created_at]) : []);
    // (total_messages only has to grow with every message: their app compares it after it slept)
    for (const [v, ch] of chans) out[s.channelNames.get(ch.id)] = { unread_count: v.unread_count, ping_count: v.mentions, last_viewed: at.has(Number(v.last_read_id)) ? sec(at.get(Number(v.last_read_id))) : null, total_messages: Number(ch.last_message_id) || 0 };
    return out;
  }

  // ---------- signing in ----------
  refuse(reason, val) { const c = this.c; this.write({ cmd: 'auth_error', val, ...(reason ? { reason } : {}), ...(c ? { mode: accessOf(c).mode } : {}) }); }
  // may this person still be here? (their session, the homeserver's ban, the switch and the server's own rule)
  still() {
    const s = this.token && this.me && auth.resolveSession(this.token), c = s && this.c;
    if (!s || s.user.banned || Number(s.user.id) !== Number(this.me.id) || !c || !X.takes(c)) return false;
    this.me = s.user;
    return true;
  }
  out(...why) { this.refuse(...(why.length ? why : EXPIRED)); this.end(1008, 'signed_out'); }
  async auth(p) {
    if (this.me) return this.still() ? this.welcome() : this.out();
    if (!X.signins.hit(this.ip)) return this.refuse(null, 'Too many sign-ins from your address. Wait a minute and try again.');
    try {
      let user, token = null;
      if (typeof p.session === 'string' && p.session) {
        const s = auth.resolveSession(p.session);
        if (!s || s.user.domain !== T.ROTUR || !s.scopes.includes('chat')) return this.refuse(...EXPIRED);
        user = s.user; token = p.session;
      } else user = require('../federation/remote').admit(await require('../rotur').checkKey(this.key, p.validator), T.ROTUR);
      await this.enter(user, token, p);
    } catch (e) { this.turnedAway('auth', e.login && !e.code ? Object.assign(e, { code: e.login }) : e); } // (rotur.js names its own by `login`)
  }
  turnedAway(where, e) {
    oops(where, e);
    const reason = JOIN[e.code] || null;
    this.refuse(reason, reason ? REFUSED[reason] : errorText(e));
  }
  // user is who they say: in, or what keeps them out
  async enter(user, token, p) {
    const c = this.c;
    if (user.banned) throw err('banned', 403);
    if (!c || !X.takes(c)) throw err('remote_not_allowed', 403);
    if (!C().snapOf(c).isMember(user.id)) {
      if (token) { // (a session is for people who are in: nobody who was removed is back because their app reconnected)
        const last = db.get('SELECT kind, reason FROM member_events WHERE community_id = ? AND user_id = ? ORDER BY at DESC, rowid DESC LIMIT 1', c.id, user.id);
        auth.revokeSession(token);
        if (last?.kind !== 'leave') return this.refuse(...EXPIRED);
        return last.reason === 'banned' ? this.refuse('banned', REFUSED.banned) : this.refuse('kicked', REMOVED[last.reason] || REMOVED.kicked);
      }
      const inv = p.invite_code ? X.inviteFor(c, p.invite_code) : null;
      if (p.invite_code && !inv) throw err('invalid_invite', 404);
      if (!inv && c.join_policy === 'request' && !auth.isAdmin(user) && !db.get('SELECT 1 FROM bans WHERE community_id = ? AND user_id = ?', c.id, user.id)) return this.applies(user);
      await C().joinServer(c.sid, user, inv?.code || null, { password: str(p.server_password) });
    }
    if (this.ws.readyState !== 1) return;
    this.unlisten();
    this.applicant = null;
    this.me = auth.userById(user.id);
    this.token = token || auth.createSession(user.id, SCOPES);
    this.uploadToken = crypto.randomBytes(24).toString('base64url');
    X.join(this);
    this.welcome();
    this.listen(this.token, { mobile: p.device === 'mobile', hidden: X.statuses.get(Number(this.me.id))?.status === 'invisible' });
  }
  // auth_success has to come first: only then does their app ask for the roles and emojis
  welcome() {
    const s = this.space(), until = require('../moderation').timeoutUntil(s.c, this.me.id);
    this.write({ cmd: 'auth_success', val: 'Authentication Successful' });
    this.write({ cmd: 'ready', user: s.user(this.me, u => X.statusOf(u, this.me)), session_token: this.token, channels: s.channels(this.me.id), unreads: this.unreads(s), local_upload_token: this.uploadToken });
    if (until) this.write({ cmd: 'rate_limit', length: until - Date.now(), reason: 'You are timed out on this server.' });
  }
  // a server where a moderator lets people in: they write something first, and hear the answer while they are still connected
  applies(user) {
    if (!this.applicant) { this.temp = auth.createSession(user.id, SCOPES, null, { ttl: APPLY_MS }); this.applicant = user; this.listen(this.temp, { hidden: true }); }
    const asked = db.get('SELECT 1 FROM join_requests WHERE community_id = ? AND user_id = ?', this.cid, user.id);
    return asked ? this.refuse('application_pending', 'You asked to join. Someone there has to say yes first.') : this.refuse('application_required', 'This server wants to know who you are first.');
  }
  async apply(p) {
    const user = this.applicant, message = str(p.message).trim();
    if (!user) return this.fail(p, this.me ? "You're already in this server." : 'Sign in first.');
    if (!message) return this.fail(p, 'Write something first.');
    try {
      const c = this.c;
      if (!c || !X.takes(c) || !auth.userById(user.id) || auth.userById(user.id).banned) throw err('remote_not_allowed', 403);
      const r = await C().joinServer(c.sid, user, null, { message });
      if (!r.pending) return this.accepted(); // (the rule changed meanwhile)
      const name = T.nameOf(user);
      this.answer(p, { application: { id: T.idOf(user.principal), user: name, username: name, message, status: 'pending' }, status: 'pending' });
    } catch (e) { if (JOIN[e.code]) this.turnedAway('apply', e); else { oops('apply', e); this.fail(p, errorText(e)); } }
  }
  accepted() { if (this.applicant && !this.me) return this.enter(this.applicant, null, {}).catch(e => this.turnedAway('accepted', e)); }

  // ---------- what happens here ----------
  // hidden: connected, but nobody is told (gateway.js present)
  listen(session, { mobile = false, hidden = false } = {}) {
    const sock = this.sock = new VSock(this);
    gateway().onConnection(sock, { headers: { origin: this.origin, 'user-agent': this.ua } });
    sock.bf.hidden = hidden;
    sock.emit('message', JSON.stringify({ type: 'auth', session, mobile }));
    sock.emit('message', JSON.stringify({ type: 'chat_hello' }));
  }
  unlisten() {
    const s = this.sock;
    this.sock = null;
    s?.close(1000, 'closed');
    if (this.temp && db.raw()) auth.revokeSession(this.temp);
    this.temp = null;
  }
  hide(on) { if (this.sock && this.me) this.sock.bf.hidden = on; }
  // the gateway let go of them: banned from the homeserver, signed out everywhere, restarting
  dropped(sock, code, reason) {
    if (sock !== this.sock) return;
    this.sock = null;
    if (code === 4003) return this.out(null, errorText({ code: 'banned' }));
    if (code === 4001) return this.out();
    this.end(1012, String(reason || 'closed').slice(0, 100));
  }
  // something that is sent whole: once, when a burst of changes is over
  later(what, make) {
    if (this.timers.has(what)) return;
    this.timers.set(what, setTimeout(() => {
      this.timers.delete(what);
      if (!this.me || this.ws.readyState !== 1 || !db.raw()) return;
      try { const s = X.spaceOf(this.cid); if (s?.snap.isMember(this.me.id)) this.say(make(s)); } catch (e) { console.error('[originchats]', what, e.stack || e.message); }
    }, 100).unref());
  }
  frame(f) {
    const at = f.sid || (typeof f.server === 'object' ? f.server?.sid : f.server) || f.message?.server;
    if (at && at !== this.sid) return; // (another of their servers)
    if (!this.me) {
      if (f.type !== 'chat_join_result' || !this.applicant) return;
      if (f.accepted) setImmediate(() => this.accepted()); else this.refuse('application_required', 'Your request to join was turned down.'); // (they become a member right after this frame)
      return;
    }
    if (f.type === 'chat_server_removed') return this.removed(f.reason);
    if (!Object.hasOwn(ON, f.type)) return;
    try { ON[f.type](this, f); } catch (e) { console.error('[originchats]', f.type, e.stack || e.message); } // (never the sender's problem)
  }
  removed(reason) {
    if (this.leaving) return;
    auth.revokeSession(this.token);
    this.out(reason === 'banned' ? 'banned' : 'kicked', reason === 'banned' ? REFUSED.banned : REMOVED[reason] || REMOVED.kicked);
  }
}
module.exports = Conn;
