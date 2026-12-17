'use strict';
// originChats people in Ember servers (PROTOCOL §21): this homeserver speaks the protocol of originChats' own app, so someone with a
// Rotur account adds an Ember server there like any other one. Every server has an address of its own (they know one server per
// address). map.js translates, conn.js is one connection, and this file says which address is which server.
const { WebSocketServer } = require('ws');
const config = require('../config');
const db = require('../db');
const { limiter, err } = require('../util');
const M = require('./map');

const C = () => require('../communities');
const gateway = () => require('../gateway');
const on = () => config.mode() === 'local' && config.get().originchats.enabled;
// may originChats' people come into this server? (its own rule about accounts from elsewhere: Server settings > Joining)
const takes = c => on() && c.kind === 'server' && require('../rotur').allowed() && require('../federation/servers').serverAllows(c, M.ROTUR);

// ---------- addresses ----------
const publicUrl = () => new URL(config.publicUrl());
// A server's address has its id in it, which never changes. The slug works in its place too ({slug} is what the setting calls it):
// the first links had it, and people have those servers added
const addresses = name => {
  const tpl = config.get().originchats.host, path = `${publicUrl().host}/oc/${name}`;
  return tpl ? [tpl.replace('{slug}', name), path] : [path];
};
const viewOf = c => (takes(c) ? { originchats: { address: addresses(c.sid)[0] } } : {});
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a request -> { slug (or id), address, names (every address of that server), base, publicHost, path } when it came to a server's address, else null.
// Only the names this homeserver goes by count: the sign-in key says the address, and one made for somebody else's address would
// let them sign in here as whoever signs in there
function placeOf(req, pathname) {
  const host = String(req.headers.host || '').toLowerCase(), pub = publicUrl(), tpl = config.get().originchats.host;
  const m = tpl && new RegExp(`^${esc(tpl).replace('\\{slug\\}', '([a-z0-9-]{1,40})')}$`).exec(host);
  const p = !m && host === pub.host ? /^\/oc\/([a-z0-9-]{1,40})(\/.*)?$/i.exec(pathname) : null;
  const a = !m && !p && host === pub.host ? /^\/(emojis|stickers)\/oc\/([a-z0-9-]{1,40})(\/[^/]+)$/i.exec(pathname) : null; // (how their app asks for a picture when the address has a path)
  if (!m && !p && !a) return null;
  const slug = (m ? m[1] : p ? p[1] : a[2]).toLowerCase(), address = m ? host : `${host}/oc/${slug}`;
  const c = communityAt({ slug });
  return { slug, address, names: c ? [...addresses(c.sid), ...addresses(c.slug)] : [address], base: `${pub.protocol}//${address}`, publicHost: pub.host, path: (m ? pathname : p ? p[2] : `/${a[1]}${a[3]}`) || '/' };
}
// (the id first: a slug can be made to look like another server's id)
const communityAt = place => db.get("SELECT * FROM communities WHERE kind = 'server' AND sid = ?", place.slug) || db.get("SELECT * FROM communities WHERE kind = 'server' AND slug = ?", place.slug) || null;

// ---------- what the connections share ----------
const conns = new Map(); // community id -> Set<Conn>
const join = conn => { if (!conns.has(conn.cid)) conns.set(conn.cid, new Set()); conns.get(conn.cid).add(conn); };
const leave = conn => { const s = conns.get(conn.cid); s?.delete(conn); if (s && !s.size) conns.delete(conn.cid); };
const all = new Set(); // every open one, signed in or not
const perIp = new Map();
const MAX_PER_IP = 40;
// statuses as their app sets them: a person has one, wherever they set it
const statuses = new Map(); // user id -> { status, text }
const connected = uid => [...all].some(c => c.me && Number(c.me.id) === Number(uid));
function statusOf(u, viewer = null) {
  const mine = statuses.get(Number(u.id));
  if (viewer && Number(viewer.id) === Number(u.id)) return mine || { status: 'online', text: '' };
  if (u.kind === 'bot') { const p = require('../bot-presence').presence.status(u.id); return { status: ['idle', 'dnd', 'offline'].includes(p) ? p : 'online', text: '' }; }
  return !gateway().present(u.id) ? { status: 'offline', text: '' } : mine && mine.status !== 'invisible' ? mine : { status: 'online', text: '' };
}
function setStatus(conn, status) {
  statuses.set(Number(conn.me.id), status);
  for (const x of all) if (x.me && Number(x.me.id) === Number(conn.me.id)) x.hide(status.status === 'invisible');
  gateway().peopleChanged(conn.me.id);
  const off = status.status === 'invisible' && !gateway().present(conn.me.id);
  if (status.status === 'invisible' && !off) return; // (they are here with Ember too)
  const s = off && spaceOf(conn.cid), gone = s && s.user(conn.me, () => ({ status: 'offline', text: '' }));
  for (const x of conns.get(conn.cid) || []) if (x !== conn) x.say(off ? { cmd: 'user_disconnect', val: gone } : { cmd: 'status_get', val: { user: M.refOf(conn.me), status } });
}
// a server as it is right now, made once for everyone an event goes to
let spaces = null;
function spaceOf(cid) {
  if (!spaces) { spaces = new Map(); setImmediate(() => { spaces = null; }); }
  if (!spaces.has(cid)) { const snap = C().snapById(cid); spaces.set(cid, snap ? new M.Space(snap) : null); }
  return spaces.get(cid);
}
// (a command changed something, or waited: what comes next looks again)
const fresh = () => { spaces = null; };
// messages their app sent once already: it sends one again when the answer is late
const sent = new Map(); // `${user}:${request id}` -> { at, id: Promise }
function once(key, make) {
  const t = Date.now();
  for (const [k, v] of sent) { if (t - v.at < 600000 && sent.size < 5000) break; sent.delete(k); }
  if (!key) return { id: make(), again: false };
  if (sent.has(key)) return { id: sent.get(key).id, again: true };
  const id = make();
  sent.set(key, { at: t, id });
  Promise.resolve(id).catch(() => sent.delete(key));
  return { id, again: false };
}
const signins = limiter(30, 60000); // per address
// uploads from the app: a token of the connection
const byUploadToken = token => (token ? [...all].find(c => c.me && c.uploadToken === token) : null) || null;

// ---------- sockets ----------
let wss = null, heartbeat = null;
function handleUpgrade(req, socket, head, pathname) {
  const place = placeOf(req, pathname);
  if (!place) return false;
  const c = on() && place.path === '/' ? communityAt(place) : null, ip = ipOf(req);
  if (!c || !takes(c)) { refuse(socket, 404, 'Not Found'); return true; }
  if ((perIp.get(ip) || 0) >= MAX_PER_IP) { refuse(socket, 429, 'Too Many Requests'); return true; }
  wss ||= new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  heartbeat ||= setInterval(() => { for (const x of all) x.beat(); }, 30000).unref();
  wss.handleUpgrade(req, socket, head, ws => {
    const Conn = require('./conn'), conn = new Conn(ws, { c, place, ip, origin: req.headers.origin || null, ua: req.headers['user-agent'] || null });
    all.add(conn); perIp.set(ip, (perIp.get(ip) || 0) + 1);
    ws.on('close', () => {
      all.delete(conn);
      const n = (perIp.get(ip) || 1) - 1;
      if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
      conn.closed();
      if (conn.me && !connected(conn.me.id)) statuses.delete(Number(conn.me.id));
    });
    ws.on('error', () => {});
    conn.start();
  });
  return true;
}
const refuse = (socket, code, text) => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { socket.destroy(); } };
let app = null;
const init = a => { app = a; }; // (the App knows whose address a request really has, behind a proxy too)
const ipOf = req => (app ? app.ip(req) : req.socket.remoteAddress || '?');
function shutdown() {
  clearInterval(heartbeat); heartbeat = null;
  for (const x of all) { x.end(1001, 'shutdown'); x.closed(); } // (now: the database is closed before the sockets are)
  wss?.close(); wss = null;
  statuses.clear(); sent.clear(); fresh();
}
// the switch, or who may come in, changed: whoever may not be here any more is out
config.events.on('change', () => setImmediate(() => { for (const x of all) { const c = C().snapById(x.cid)?.c; if (!c || !takes(c)) x.end(1008, 'closed'); } }));

// ---------- http ----------
// what their app asks of an address besides its socket. Open to every origin, like everything here (http.js CORS)
function handleHttp(a, req, res, pathname) {
  const place = placeOf(req, pathname);
  if (!place) return false;
  const send = (status, obj) => { a.send(res, status, JSON.parse(M.filesOut(JSON.stringify(obj), place))); return true; };
  const go = url => { res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' }); res.end(); return true; };
  const c = on() ? communityAt(place) : null;
  if (place.path.startsWith('/uploads/') && req.method !== 'POST') return false; // (files are files, at either name)
  if (!c || !takes(c)) return send(404, { error: 'not_found' });
  if (req.method === 'POST' && place.path === '/attachments/upload') {
    upload(c, place, req).then(out => send(200, out)).catch(e => {
      if (!e.code) console.error('[originchats] upload', e.stack || e.message);
      if (res.headersSent) return res.destroy();
      if (e.status === 429) res.setHeader('Retry-After', '20');
      a.send(res, e.status || (e.code ? 400 : 500), { error: require('./errors').text(e) });
    });
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method_not_allowed' });
  const info = () => ({ name: c.name, icon: M.http(c.icon_url), banner: M.http(c.banner_url), url: place.address, owner: ownerOf(c), description: c.description || '' });
  if (place.path === '/') return go(`https://originchats.com/app/${encodeURIComponent(place.address)}`);
  if (place.path === '/unreads') { // (what a server their app lets sleep missed: catchup.js)
    const K = require('./catchup');
    K.send(req, res, K.poll(c, place, req, () => spaceOf(c.id)), o => M.filesOut(JSON.stringify(o), place));
    return true;
  }
  if (place.path === '/info') return send(200, { server: info(), stats: { total_users: C().memberCount(c.id), online_users: onlineIn(c) } });
  let m = /^\/invite\/([A-Za-z0-9_-]{1,40})(\/check)?$/.exec(place.path);
  if (m) {
    const inv = inviteFor(c, m[1]);
    if (!m[2]) return go(`https://originchats.com/invite/${encodeURIComponent(place.address)}/${encodeURIComponent(m[1])}`);
    return send(200, { valid: !!inv, code: inv?.code || m[1], ...(inv ? { expires_at: inv.expires_at ? M.sec(inv.expires_at) : null } : { reason: 'invite_invalid' }), server: info() });
  }
  const who = require('./profile').userAt(place.path);
  if (who) {
    if (!C().snapOf(c).isMember(who.id)) return send(404, { error: 'not_found' });
    require('./profile').of(c, who, place).then(v => send(200, v), e => { console.error('[originchats] profile', e.stack || e.message); send(500, { error: 'server_error' }); });
    return true;
  }
  const pic = M.pictureAt(place.path);
  if (pic) return go(pic);
  if (place.path.startsWith('/emojis/')) return require('../uploads').serveEmoji(req, res, place.path) || send(404, { error: 'not_found' });
  m = /^\/stickers\/(\d{1,13})(?:\.[a-z]{3,4})?$/.exec(place.path);
  if (m) { const s = db.get('SELECT * FROM stickers WHERE tid = ? AND community_id = ?', require('../util').idOfNumber('t', m[1]), c.id); return s ? go(C().stickerView(s).url) : send(404, { error: 'not_found' }); }
  m = /^\/avatar\/([^/]{1,200})$/.exec(place.path);
  if (m) { let who = null; try { who = M.userFrom(decodeURIComponent(m[1])); } catch { /* not a name */ } return who && M.http(who.pfp) && C().snapOf(c).isMember(who.id) ? go(who.pfp) : send(404, { error: 'not_found' }); }
  return send(404, { error: 'not_found' });
}
// ---------- self-hosting (PROTOCOL §21) ----------
// Caddy's on_demand_tls `ask` (docker-compose.yml, profile `caddy`): may a certificate be made for this name? Only for the address of a
// server that takes originChats' people right now, so nobody can make the homeserver ask Let's Encrypt for names they pick
function certAllowed(domain) {
  const d = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
  if (!d || d.length > 253 || !on() || !config.get().originchats.host) return false;
  const place = placeOf({ headers: { host: d } }, '/');
  if (!place || place.address !== d) return false;
  const c = communityAt(place);
  return !!c && takes(c);
}
// Settings > Homeservers > Federation > originChats, "Check": the homeserver asks one of its servers' addresses for /info the way their
// app would, and says which part is missing: dns, tls, connect, cloudflare (a 52x from Cloudflare), proxy (an answer, but not from here)
const TLS_ERR = /CERT|SSL|TLS|EPROTO|SIGNATURE|ISSUER|HANDSHAKE/i;
async function selfTest() {
  if (!on()) return { ok: false, code: 'off' };
  const c = db.all("SELECT * FROM communities WHERE kind = 'server' ORDER BY id").find(takes);
  if (!c) return { ok: false, code: 'no_server' };
  const address = addresses(c.sid)[0], out = { address, server: c.name };
  if (!config.get().originchats.host) return { ...out, ok: false, code: 'no_host' };
  const host = address.replace(/:\d{1,5}$/, '');
  try { out.ips = (await require('dns').promises.lookup(host, { all: true })).map(x => x.address); } catch (e) { return { ...out, ok: false, code: 'dns', detail: e.code || e.message }; }
  let r;
  try { r = await fetch(`https://${address}/info`, { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'user-agent': 'Ember originChats check', accept: 'application/json' } }); } catch (e) {
    const why = e.cause?.code || e.cause?.message || e.name || e.message;
    return { ...out, ok: false, code: TLS_ERR.test(String(why)) ? 'tls' : 'connect', detail: String(why).slice(0, 120) };
  }
  out.status = r.status; out.cloudflare = /cloudflare/i.test(r.headers.get('server') || '');
  if (out.cloudflare && r.status >= 520 && r.status <= 530) return { ...out, ok: false, code: 'cloudflare' };
  let j = null; try { j = await r.json(); } catch { /* not json */ }
  if (!r.ok || j?.server?.url !== address) return { ...out, ok: false, code: 'proxy' };
  return { ...out, ok: true, code: 'ok' };
}

const ownerOf = c => { const u = c.owner_id ? require('../auth').userById(c.owner_id) : null; return u ? { name: M.nameOf(u), id: M.idOf(u.principal) } : {}; };
const onlineIn = c => gateway().onlineUserIds().filter(uid => gateway().present(uid) && db.get('SELECT 1 FROM members WHERE community_id = ? AND user_id = ?', c.id, uid)).length;
// an invite of this very server. Their app writes the codes people type in capitals: the exact one first, then any case
function inviteFor(c, code) {
  const t = Date.now(), good = i => i && (!i.expires_at || i.expires_at > t) && (!i.max_uses || i.uses < i.max_uses);
  const s = String(code || '').trim();
  if (!s || s.length > 64) return null;
  const list = db.all('SELECT * FROM invites WHERE community_id = ? AND LOWER(code) = LOWER(?)', c.id, s), hit = list.find(i => i.code === s && good(i)) || (list.filter(good).length === 1 ? list.find(good) : null);
  return hit || (c.invite_code && c.invite_code.toLowerCase() === s.toLowerCase() ? { code: c.invite_code, expires_at: null } : null);
}

// the rules of an upload in Ember (routes/messages.js uploadContext), for whoever holds the connection's token
async function upload(c, place, req) {
  const uploads = require('../uploads'), L = require('../limits'), { P } = require('../perms');
  let who = null, snap = null, rules = null, maxMb = 0;
  const gate = fields => {
    who = byUploadToken(fields.local_upload_token);
    if (!who || who.cid !== c.id) throw err('invalid_session', 401);
    require('../managed').assertWritable();
    snap = C().snapOf(c);
    if (!who.still() || !snap.isMember(who.me.id)) throw err('not_a_member', 403);
    if (!c.allow_uploads || L.limit('max_upload_mb', c.id) === 0) throw err('uploads_disabled', 403);
    if (!snap.channels.some(ch => snap.canPost(ch, who.me.id) && snap.chPerms(ch, who.me.id) & P.ATTACH)) throw err('no_attach_permission', 403);
    rules = uploads.beforeUpload(c, snap, who.me);
    maxMb = C().effectiveUploadMax(c, snap, who.me);
  };
  const ceiling = L.limit('max_upload_mb', c.id) ?? 500;
  if (Number(req.headers['content-length']) > (ceiling + 1) * 1024 * 1024) { req.resume(); throw err('file_too_large', 413, { max_mb: ceiling }); }
  const { buffer, filename, fields } = await uploads.readMultipart(req, { maxBytes: ceiling * 1024 * 1024, gate });
  if (!who || !buffer?.length) throw err('no_file');
  if (buffer.length > maxMb * 1024 * 1024) throw err('file_too_large', 413, { max_mb: maxMb });
  if (fields.channel) { const ch = new M.Space(snap).channel(fields.channel, who.me.id); if (!ch || !(snap.chPerms(ch, who.me.id) & P.ATTACH)) throw err('no_attach_permission', 403); }
  const out = await uploads.acceptUpload(c, who.me, buffer, String(fields.name || filename || 'file').slice(0, 200), rules, {});
  return { attachment: { ...M.attachmentOut(out), expires_at: out.expires_at ? M.sec(out.expires_at) : null, permanent: !out.expires_at } };
}

module.exports = { init, on, takes, viewOf, placeOf, certAllowed, selfTest, handleUpgrade, handleHttp, shutdown, spaceOf, fresh, conns, join, leave, statusOf, statuses, setStatus, once, signins, inviteFor, ownerOf };
