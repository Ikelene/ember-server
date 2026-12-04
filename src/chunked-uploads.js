'use strict';
// Uploads in pieces (PROTOCOL §11.1), for files bigger than what can go in one request: a proxy in front of the homeserver
// (Cloudflare: 100 MB a request) cuts a whole-file POST off. The client starts an upload, PUTs the file in pieces of at most
// CHUNK bytes in order, then completes it, and gets the same answer as POST /media/upload. Pieces go to a file under
// DATA_DIR/tmp-uploads; an upload nobody touches for an hour is thrown away.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { err } = require('./util');

const CHUNK = 32 * 1024 * 1024;
const IDLE_MS = 60 * 60 * 1000;
const MAX_OPEN_PER_USER = 3;
const dir = () => path.join(config.dir(), 'tmp-uploads');
const open = new Map(); // id -> { id, userId, sid, cid, sealed, unencrypted, size, received, filename, expiresInDays, maxMb, file, touched, busy }

function sweep() {
  const t = Date.now();
  for (const u of open.values()) if (t - u.touched > IDLE_MS && !u.busy) drop(u);
}
let sweeper = null;
function start() {
  fs.rmSync(dir(), { recursive: true, force: true }); // (pieces from before a restart can't be finished)
  clearInterval(sweeper); sweeper = setInterval(sweep, 5 * 60 * 1000); sweeper.unref?.();
}
function stop() { clearInterval(sweeper); sweeper = null; }
function drop(u) { open.delete(u.id); fs.rm(u.file, { force: true }, () => {}); }

// -> { upload_id, chunk_size }. ctx: what uploadContext worked out (server, size limit, sealed)
function begin(user, ctx, q, body) {
  const size = Number(body?.size);
  if (!Number.isSafeInteger(size) || size < 1) throw err('invalid_size');
  if (size > ctx.maxMb * 1024 * 1024) throw ctx.tooBig();
  const mine = [...open.values()].filter(u => u.userId === user.id);
  if (mine.length >= MAX_OPEN_PER_USER) drop(mine.sort((a, b) => a.touched - b.touched)[0]); // (an abandoned one makes room)
  const id = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(dir(), { recursive: true });
  const file = path.join(dir(), `${id}.part`);
  fs.writeFileSync(file, '');
  const filename = String(body?.filename || 'attachment').slice(0, 255);
  open.set(id, { id, userId: user.id, sid: String(q.sid || ''), cid: q.cid ? String(q.cid) : null, sealed: q.sealed === '1', unencrypted: q.unencrypted === '1', size, received: 0, filename,
    expiresInDays: body?.expires_in_days ?? null, maxMb: ctx.maxMb, file, touched: Date.now(), busy: false });
  return { upload_id: id, chunk_size: CHUNK };
}

const mineOf = (id, user) => {
  const u = open.get(String(id));
  if (!u || u.userId !== user.id) throw err('upload_not_found', 404);
  return u;
};

// PUT .../:id?offset=<bytes so far>, the piece as the raw body -> { received }. A piece sent again (same offset) is ignored.
function piece(id, user, req) {
  const u = mineOf(id, user);
  const offset = Number(req.query.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw err('invalid_offset');
  if (u.busy) throw err('upload_busy', 409);
  if (offset < u.received) { req.resume(); return Promise.resolve({ received: u.received }); }
  if (offset > u.received) { req.resume(); throw err('wrong_offset', 409, { received: u.received }); }
  u.busy = true; u.touched = Date.now();
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(u.file, { flags: 'a' });
    let n = 0, failed = null;
    req.on('data', d => {
      n += d.length;
      if (!failed && (n > CHUNK || u.received + n > u.size)) { failed = err(n > CHUNK ? 'chunk_too_large' : 'too_much_data', 413); req.unpipe(out); req.resume(); out.destroy(); }
    });
    let settled = false;
    const done = e => {
      if (settled) return;
      settled = true;
      u.busy = false; u.touched = Date.now();
      if (failed || e) { fs.truncate(u.file, u.received, () => {}); return reject(failed || err('upload_failed', 400)); } // (the piece is sent again whole)
      u.received += n;
      resolve({ received: u.received });
    };
    out.on('finish', () => done());
    out.on('error', done);
    req.on('end', () => { if (failed) done(); });
    req.on('error', () => { out.destroy(); done(new Error('aborted')); });
    req.pipe(out);
  });
}

// -> the upload, for the route to accept like a whole-file one: { u, buffer }
function finish(id, user) {
  const u = mineOf(id, user);
  if (u.busy) throw err('upload_busy', 409);
  if (u.received !== u.size) throw err('upload_incomplete', 409, { received: u.received, size: u.size });
  const buffer = fs.readFileSync(u.file);
  drop(u);
  return { u, buffer };
}

function cancel(id, user) { drop(mineOf(id, user)); }

module.exports = { begin, piece, finish, cancel, start, stop, CHUNK };
