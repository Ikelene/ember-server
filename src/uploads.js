'use strict';
// Uploads (PROTOCOL §11): magic-byte type detection, JPEG EXIF strip, hashing, storage under DATA_DIR/uploads, serving.
const fs = require('fs');
const path = require('path');
const Busboy = require('busboy');
const config = require('./config');
const db = require('./db');
const { err, sha256, randHex, now, clean, normalizeOrigin } = require('./util');

const root = () => path.join(config.dir(), 'uploads');
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
};
const MEDIA_EXT = new Set(Object.keys(MIME));

// -> { ext, mime, type } by looking at the bytes (never at the client's claims); null = unknown
function sniff(b) {
  const at = (o, s) => b.length >= o + s.length && b.subarray(o, o + s.length).equals(Buffer.from(s, 'latin1'));
  if (b.length >= 8 && b[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) return { ext: 'png', type: 'image' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', type: 'image' };
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return { ext: 'gif', type: 'gif' };
  if (at(0, 'RIFF') && at(8, 'WEBP')) return { ext: 'webp', type: 'image' };
  if (at(0, 'RIFF') && at(8, 'WAVE')) return { ext: 'wav', type: 'audio' };
  if (at(4, 'ftyp')) { const brand = b.subarray(8, 12).toString('latin1'); return /^M4[AB]|^F4A/.test(brand) ? { ext: 'm4a', type: 'audio' } : brand.startsWith('qt') ? { ext: 'mov', type: 'video' } : { ext: 'mp4', type: 'video' }; }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { ext: 'webm', type: 'video' };
  if (at(0, 'OggS')) return { ext: 'ogg', type: 'audio' };
  if (at(0, 'fLaC')) return { ext: 'flac', type: 'audio' };
  if (at(0, 'ID3') || (b.length > 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return (b[1] & 0xf6) === 0xf0 ? { ext: 'aac', type: 'audio' } : { ext: 'mp3', type: 'audio' };
  return null;
}

// the EXIF Orientation (1-8) inside one APP1 segment's payload ("Exif\0\0" + TIFF), or 0 when it has none
function exifOrientation(p) {
  try {
    if (p.length < 14 || p.toString('latin1', 0, 6) !== 'Exif\0\0') return 0;
    const t = p.subarray(6), le = t.toString('latin1', 0, 2) === 'II';
    if (!le && t.toString('latin1', 0, 2) !== 'MM') return 0;
    const u16 = o => (le ? t.readUInt16LE(o) : t.readUInt16BE(o)), u32 = o => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
    const ifd = u32(4), n = u16(ifd);
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 0; }
    }
  } catch { /* cut short: no orientation */ }
  return 0;
}
// a tiny APP1 holding only Orientation, so phone photos (stored sideways + "turn me" in EXIF) still show the right way up
function orientationApp1(o) {
  const s = Buffer.alloc(36);
  s.writeUInt16BE(0xffe1, 0); s.writeUInt16BE(34, 2);
  s.write('Exif\0\0MM', 4, 'latin1'); s.writeUInt16BE(0x2a, 12); s.writeUInt32BE(8, 14); // big-endian TIFF, IFD0 at 8
  s.writeUInt16BE(1, 18); // one entry: 0x0112 SHORT x1 = o; next IFD 0 (already zero)
  s.writeUInt16BE(0x0112, 20); s.writeUInt16BE(3, 22); s.writeUInt32BE(1, 24); s.writeUInt16BE(o, 28);
  return s;
}
// the Orientation a JPEG says it should be shown with (1 = as stored)
function jpegOrientation(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda || marker === 0xd9) break;
    if (marker >= 0xd0 && marker <= 0xd7 || marker === 0x01) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) break;
    if (marker === 0xe1) { const o = exifOrientation(b.subarray(i + 4, i + 2 + len)); if (o) return o; }
    i += 2 + len;
  }
  return 1;
}

// drop APP1 (EXIF / XMP: camera, GPS...) segments from a JPEG, byte-level. Only the Orientation survives (in a new minimal
// APP1 where the EXIF one was), since without it a phone photo shows sideways.
function stripJpegExif(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return b;
  const parts = [b.subarray(0, 2)];
  let i = 2, turned = false;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) break;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda || marker === 0xd9) break; // start of scan / EOI: the rest is image data
    if (marker >= 0xd0 && marker <= 0xd7 || marker === 0x01) { parts.push(b.subarray(i, i + 2)); i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) break;
    if (marker !== 0xe1) parts.push(b.subarray(i, i + 2 + len)); // keep everything but APP1
    else if (!turned) {
      const o = exifOrientation(b.subarray(i + 4, i + 2 + len));
      if (o > 1) { parts.push(orientationApp1(o)); turned = true; }
    }
    i += 2 + len;
  }
  parts.push(b.subarray(i));
  return Buffer.concat(parts);
}

function dimensions(b, ext) {
  try {
    if (ext === 'png' && b.length >= 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (ext === 'gif' && b.length >= 10) return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (ext === 'jpg') {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          const h = b.readUInt16BE(i + 5), w = b.readUInt16BE(i + 7);
          return jpegOrientation(b) >= 5 ? { width: h, height: w } : { width: w, height: h }; // (5-8 turn it a quarter: as shown)
        }
        if (m === 0xff || (m >= 0xd0 && m <= 0xd8) || m === 0x01) { i += m === 0xff ? 1 : 2; continue; }
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
    if (ext === 'webp' && b.length >= 30) {
      const kind = b.toString('latin1', 12, 16);
      if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
      if (kind === 'VP8X') return { width: (b.readUIntLE(24, 3)) + 1, height: (b.readUIntLE(27, 3)) + 1 };
    }
  } catch { /* unknown size */ }
  return {};
}

function animatedImage(b, ext) {
  if (ext === 'gif') { let n = 0, i = -1; while ((i = b.indexOf(Buffer.from([0x00, 0x21, 0xf9, 0x04]), i + 1)) >= 0) n++; return n > 1; }
  if (ext === 'webp') return b.includes('ANIM');
  if (ext === 'png') return b.includes('acTL');
  return false;
}

function safeExt(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : 'bin';
}
const cleanName = n => clean(String(n || 'file').replace(/[/\\]/g, '_'), 120) || 'file';

function writeStored(rel, buf) {
  const abs = path.join(root(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
}
function removeFiles(rels) {
  for (const rel of rels || []) { try { if (rel && !rel.includes('..')) fs.unlinkSync(path.join(root(), rel)); } catch { /* gone */ } }
}

// a user upload (message attachment). -> the §11 response. expiresAt: when the sweeper deletes it (null = kept)
// communityId: the server it was sent to (its storage limit counts it, PROTOCOL §19)
// sealed (PROTOCOL §4d): a file encrypted on the device. The bytes are kept exactly as they came: nothing is sniffed,
// compressed or stripped (random ciphertext can look like a media header), and it is only ever a plain download
function storeSealed(buf, userId, { expiresAt = null, communityId = null } = {}) {
  const d = new Date();
  const rel = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${randHex(12)}.bin`;
  writeStored(rel, buf);
  const hash = sha256(buf);
  db.run("INSERT INTO uploads (path, sha256, name, size, mime, type, user_id, created_at, expires_at, community_id, sealed) VALUES (?, ?, 'file.bin', ?, 'application/octet-stream', 'file', ?, ?, ?, ?, 1)", rel, hash, buf.length, userId ?? null, now(), expiresAt, communityId ?? null);
  return { url: `${normalizeOrigin(config.publicUrl())}/uploads/${rel}`, name: 'file.bin', size: buf.length, mime: 'application/octet-stream', type: 'file', sha256: hash, sealed: true, ...(expiresAt ? { expires_at: expiresAt } : {}) };
}
// dims: the picture's size when the caller knows it (a video ffmpeg just wrote), else read from the bytes
function storeUpload(buf, originalName, userId, { expiresAt = null, communityId = null, dims = null } = {}) {
  const sn = sniff(buf);
  const media = !!sn;
  let ext = sn ? sn.ext : safeExt(originalName);
  if (!media && MEDIA_EXT.has(ext)) ext = 'bin'; // claims to be media but isn't
  if (!media && /^(html?|xhtml|svg|js|mjs|xml|php)$/.test(ext)) ext = 'bin';
  if (ext === 'jpg') buf = stripJpegExif(buf);
  const type = sn ? sn.type : 'file';
  const d = new Date();
  const rel = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${randHex(12)}.${ext}`;
  writeStored(rel, buf);
  const hash = sha256(buf);
  const dim = dims?.width ? dims : media ? dimensions(buf, ext) : {};
  const name = cleanName(originalName);
  const mime = MIME[ext] || 'application/octet-stream';
  db.run('INSERT INTO uploads (path, sha256, name, size, mime, type, width, height, user_id, created_at, expires_at, community_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', rel, hash, name, buf.length, mime, type, dim.width || null, dim.height || null, userId ?? null, now(), expiresAt, communityId ?? null);
  return { url: `${normalizeOrigin(config.publicUrl())}/uploads/${rel}`, name, size: buf.length, mime, type, sha256: hash, ...(dim.width ? { width: dim.width, height: dim.height } : {}), ...(expiresAt ? { expires_at: expiresAt } : {}) };
}

// ---------- Server settings > Uploads ----------
// the kind of file, for "Allowed file types": images | videos | audio | pdf | text | archives | other
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'py', 'java', 'c', 'h', 'cpp', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'lua', 'sql', 'srt', 'vtt']);
function kindOf(b, name) {
  const sn = sniff(b);
  if (sn) return sn.type === 'gif' ? 'images' : sn.type === 'image' ? 'images' : sn.type === 'video' ? 'videos' : 'audio';
  const at = (o, sig) => b.length >= o + sig.length && b.subarray(o, o + sig.length).equals(Buffer.from(sig, 'latin1'));
  if (at(0, '%PDF-')) return 'pdf';
  if (at(0, 'PK\x03\x04') || at(0, 'PK\x05\x06') || at(0, 'Rar!') || at(0, '7z\xbc\xaf\x27\x1c') || at(0, '\x1f\x8b') || at(0, 'BZh') || at(0, '\xfd7zXZ\x00') || at(0, '\x28\xb5\x2f\xfd') || at(257, 'ustar')) return 'archives';
  if (TEXT_EXT.has(safeExt(name)) && !b.subarray(0, 8192).includes(0)) return 'text';
  return 'other';
}
const S = () => require('./settings');
const MB = 1024 * 1024;
const recent = new Map(); // user id -> upload times in the last minute
// what one server's uploads take (uploads from before they were tied to a server belong to none); without one: everything
const storageUsed = cid => (cid == null ? db.get('SELECT COALESCE(SUM(size), 0) AS n FROM uploads').n : db.get('SELECT COALESCE(SUM(size), 0) AS n FROM uploads WHERE community_id = ?', cid).n);
const keptBy = userId => db.get('SELECT COUNT(*) AS n FROM uploads WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?)', userId, now()).n;
// before the file is read: uploads per minute (the server's) and total storage (the homeserver's limits; files each member
// keeps is makeRoom, once the new file is in). -> the uploads settings in force (settings.get: the server's own + what the homeserver applies)
function beforeUpload(c, snap, me) {
  const s = S().get(c).uploads;
  const L = require('./limits');
  if (!snap.isOwner(me.id)) {
    const t = now(), key = `${c.sid}:${me.id}`, list = (recent.get(key) || []).filter(x => t - x < 60000);
    if (recent.size > 5000) for (const [k, v] of recent) if (!v.length || t - v[v.length - 1] > 60000) recent.delete(k);
    if (list.length >= s.per_minute) { recent.set(key, list); throw err('upload_rate_limited', 429, { per_minute: s.per_minute }); }
    list.push(t); recent.set(key, list);
  }
  if (s.storage_mb != null && storageUsed(c.id) >= s.storage_mb * MB) throw L.planLimit('storage_mb', s.storage_mb, Math.ceil(storageUsed(c.id) / MB), c.id);
  return s;
}
// after: the file's type, the storage it would take, image / video compression, when it expires -> the §11 response
// signal: aborts when the client gave up waiting (a video being compressed stops)
async function acceptUpload(c, me, buf, name, s, { expiresInDays, sealed = false, signal } = {}) {
  const kind = kindOf(buf, name);
  if (!sealed && !s.types.includes('any') && !s.types.includes(kind)) throw err('file_type_not_allowed', 415, { allowed: s.types });
  const sn = sealed ? null : sniff(buf);
  if (s.compress && sn && sn.type === 'image' && !animatedImage(buf, sn.ext)) {
    const out = await require('./images').compress(buf, sn.ext, s, dimensions(buf, sn.ext));
    buf = out.buffer;
  }
  let dims = null;
  if (s.video_compress && sn && sn.type === 'video') {
    // (checked before the minutes of work, with the size as sent: the result is never bigger)
    if (s.storage_mb != null && storageUsed(c.id) + buf.length > s.storage_mb * MB) throw err('storage_full', 403, { limit_mb: s.storage_mb });
    const out = await require('./video').compress(buf, s, { signal });
    if (out.compressed) { // an mp4 now: the name says so too
      buf = out.buffer; dims = out.width ? { width: out.width, height: out.height } : null;
      const base = String(name || 'video').replace(/\.[A-Za-z0-9]{1,8}$/, '');
      name = `${base || 'video'}.mp4`;
    }
  }
  if (s.storage_mb != null && storageUsed(c.id) + buf.length > s.storage_mb * MB) throw err('storage_full', 403, { limit_mb: s.storage_mb });
  // the longest a file is kept (the homeserver's); members can pick a shorter time. Members on a Nookara plan the homeserver lists keep theirs.
  let days = s.expire_days;
  if (days != null && me.tier && s.never_expire_plans.includes(String(me.tier).toLowerCase())) days = null;
  const pick = Number(expiresInDays);
  if (Number.isInteger(pick) && pick >= 1 && pick <= 3650 && (days == null || pick < days)) days = pick;
  const kept = { expiresAt: days == null ? null : now() + days * 86400000, communityId: c.id };
  const out = sealed ? storeSealed(buf, me.id, kept) : storeUpload(buf, name, me.id, { ...kept, dims });
  makeRoom(c, me, s);
  return out;
}
// past the files a member may keep (the homeserver's limit, counting all of theirs): their oldest go, like files past their
// time (messages show them as expired), so the new one fits. A server's owner has no such limit there.
function makeRoom(c, me, s) {
  if (s.files_per_member == null || c.owner_id === me.id) return;
  const over = keptBy(me.id) - s.files_per_member;
  if (over <= 0) return;
  const t = now();
  for (const u of db.all('SELECT path FROM uploads WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, rowid LIMIT ?', me.id, t, over)) db.run('UPDATE uploads SET expires_at = ? WHERE path = ?', t - 1, u.path);
  sweepExpired(); // (500 at a time: the rest no longer count, and go on the next sweep)
}

// Compressing a video can take minutes, and a proxy in front (Cloudflare: 100 s) drops a request that stays silent that long.
// So once the answer is late, the headers go out (200) and a space follows every so often until the answer is there: JSON may
// start with spaces. A failure after that can only end the connection (the client sees a failed upload), which is why what can
// fail is checked before the slow part. work(signal): signal aborts when the client went away. -> what the route returns
async function answerPatiently(res, work) {
  const every = Number(process.env.EMBER_UPLOAD_KEEPALIVE_MS) || 20000;
  const ac = new AbortController();
  let late = false;
  const timer = setInterval(() => {
    if (res.destroyed) return;
    if (!late) { late = true; res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }); }
    res.write(' ');
  }, every);
  const gone = () => { if (!res.writableEnded) ac.abort(); };
  res.on('close', gone);
  try {
    const out = await work(ac.signal);
    if (!late) return out;
    res.end(JSON.stringify(out));
    return undefined;
  } finally { clearInterval(timer); res.off('close', gone); }
}

// expired uploads: the file and its row go; messages that sent it keep a note that it expired
function sweepExpired() {
  try {
    const origin = normalizeOrigin(config.publicUrl());
    for (const up of db.all('SELECT path FROM uploads WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 500', now())) {
      removeFiles([up.path]);
      db.run('DELETE FROM uploads WHERE path = ?', up.path);
      const url = `${origin}/uploads/${up.path}`;
      for (const m of db.all('SELECT id, channel_id, attachments FROM messages WHERE attachments LIKE ?', `%/uploads/${up.path}"%`)) {
        let list; try { list = JSON.parse(m.attachments) || []; } catch { continue; }
        const next = list.map(a => (String(a?.url || '').endsWith(`/uploads/${up.path}`) ? { ...a, url, expired: true } : a));
        db.run('UPDATE messages SET attachments = ? WHERE id = ?', JSON.stringify(next), m.id);
        try {
          const ctx = require('./messages').ctxOf(db.get('SELECT * FROM channels WHERE id = ?', m.channel_id));
          require('./gateway').emit(ctx.c.id, { type: 'chat_message_update', message: require('./messages').viewById(m.id, ctx.snap) });
        } catch { /* channel gone */ }
      }
    }
  } catch (e) { console.error('[uploads] expiry sweep', e.message); }
}
let sweeper = null;
function startExpiry() { sweepExpired(); clearInterval(sweeper); sweeper = setInterval(sweepExpired, 5 * 60 * 1000); sweeper.unref?.(); }
function stopExpiry() { clearInterval(sweeper); sweeper = null; }
// a picture for an icon / banner: kept as-is (no re-encoding), images only
function saveImage(buf, kind) {
  const sn = sniff(buf);
  if (!sn || !['image', 'gif'].includes(sn.type)) throw err('images_only');
  if (buf.length > 4 * 1024 * 1024) throw err('file_too_large', 413);
  const rel = `chat/${kind}_${randHex(8)}.${sn.ext}`;
  writeStored(rel, sn.ext === 'jpg' ? stripJpegExif(buf) : buf);
  return `${normalizeOrigin(config.publicUrl())}/uploads/${rel}`;
}
function saveEmoji(buf, eid) {
  const sn = sniff(buf);
  if (!sn || !['image', 'gif'].includes(sn.type)) throw err('images_only');
  if (buf.length > 2 * 1024 * 1024) throw err('file_too_large', 413);
  const rel = `emojis/${eid}.${sn.ext}`;
  writeStored(rel, sn.ext === 'jpg' ? stripJpegExif(buf) : buf);
  return { file: rel, animated: animatedImage(buf, sn.ext) };
}

// a server sticker: png / gif / webp (incl. animated), at most 512 KB
function saveSticker(buf, tid) {
  const sn = sniff(buf);
  if (!sn || !['png', 'gif', 'webp'].includes(sn.ext)) throw err('images_only');
  if (buf.length > 512 * 1024) throw err('file_too_large', 413);
  const rel = `stickers/${tid}.${sn.ext}`;
  writeStored(rel, buf);
  return { file: rel, animated: animatedImage(buf, sn.ext) };
}

// parse one multipart file field into memory. -> { buffer, filename, fields }
// gate(fields): looks at the fields sent before the file, throws to refuse it unread
function readMultipart(req, { maxBytes, field = 'file', fieldSize = 8192, gate = null } = {}) {
  return new Promise((resolve, reject) => {
    let bb;
    try { bb = Busboy({ headers: req.headers, limits: { fileSize: maxBytes, files: 1, fields: 20, fieldSize } }); } catch { return reject(err('bad_request', 400)); }
    const fields = {}; let file = null, tooBig = false;
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('file', (name, stream, info) => {
      const chunks = [];
      if (name !== field) { stream.resume(); return; }
      try { gate?.(fields); } catch (e) { tooBig = true; req.unpipe(bb); req.resume(); stream.resume(); reject(e); return; }
      stream.on('data', d => { if (!tooBig) chunks.push(d); });
      stream.on('limit', () => { tooBig = true; chunks.length = 0; req.unpipe(bb); req.resume(); stream.resume(); reject(err('file_too_large', 413, { max_mb: maxBytes / (1024 * 1024) })); });
      stream.on('end', () => { if (!tooBig) file = { buffer: Buffer.concat(chunks), filename: info.filename }; });
    });
    bb.on('error', () => reject(err('bad_request', 400)));
    bb.on('close', () => (tooBig ? reject(err('file_too_large', 413)) : resolve({ buffer: file?.buffer || null, filename: file?.filename, fields })));
    req.pipe(bb);
  });
}

// multipart with several files (webhook / bot messages): -> { fields, files: [{ buffer, filename, mimetype }] }
// maxBytes is per file (callers pass the server's upload limit, after checking the token); the whole request is held in memory,
// so all files together are capped at maxTotal
function readForm(req, { maxBytes = 8 * 1024 * 1024, maxFiles = 10, maxTotal = Math.max(maxBytes, 80 * 1024 * 1024) } = {}) {
  return new Promise((resolve, reject) => {
    let bb;
    try { bb = Busboy({ headers: req.headers, limits: { fileSize: maxBytes, files: maxFiles, fields: 40, fieldSize: 256 * 1024 } }); } catch { return reject(err('bad_request', 400)); }
    const fields = {}, files = []; let tooBig = false, total = 0;
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('file', (name, stream, info) => {
      const chunks = [];
      stream.on('data', d => {
        total += d.length;
        if (total > maxTotal) tooBig = true;
        if (tooBig) chunks.length = 0; else chunks.push(d);
      });
      stream.on('limit', () => { tooBig = true; chunks.length = 0; });
      stream.on('end', () => { if (info.filename) files.push({ buffer: Buffer.concat(chunks), filename: info.filename, mimetype: info.mimeType }); });
    });
    bb.on('error', () => reject(err('bad_request', 400)));
    bb.on('close', () => (tooBig ? reject(err('file_too_large', 413)) : resolve({ fields, files })));
    req.pipe(bb);
  });
}

// GET /uploads/*  (with Range support so video / audio can seek)
// GET /emojis/<eid> (or <name>-<eid>, or the eid as a plain number, with or without an extension): the address originChats clients make
// out of <emoji:server/id> (PROTOCOL 6.1.2). Their app only shows ids that are numbers
const EMOJI_LINK = /^\/emojis\/(?:(?:[A-Za-z0-9_]{1,32}-)?(e[0-9a-f]{10})|(\d{1,13}))(?:\.[a-z]{3,4})?$/;
function serveEmoji(req, res, pathname) {
  const m = EMOJI_LINK.exec(pathname), eid = m && (m[1] || require('./util').idOfNumber('e', m[2]));
  const ext = eid && ['png', 'gif', 'webp', 'jpg'].find(x => fs.existsSync(path.join(root(), 'emojis', `${eid}.${x}`)));
  return ext ? serve(req, res, `emojis/${eid}.${ext}`) : false;
}
function serve(req, res, rel) {
  if (!rel) try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice('/uploads/'.length)); } catch { return false; }
  const abs = path.resolve(root(), rel);
  if (!abs.startsWith(path.resolve(root()) + path.sep) || rel.includes('\0')) return false;
  let st; try { st = fs.statSync(abs); } catch { return false; }
  if (!st.isFile()) return false;
  const ext = path.extname(abs).slice(1).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const headers = { 'Content-Type': mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', 'Cross-Origin-Resource-Policy': 'cross-origin' };
  if (!MEDIA_EXT.has(ext)) headers['Content-Disposition'] = 'attachment';
  let start = 0, end = st.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); } else { start = Math.max(0, st.size - Number(m[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` }); res.end(); return true; }
    status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(abs, { start, end }).on('error', () => res.destroy()).pipe(res);
  return true;
}

module.exports = { serveEmoji, kindOf, beforeUpload, acceptUpload, answerPatiently, sweepExpired, startExpiry, stopExpiry, storageUsed, sniff, stripJpegExif, dimensions, storeUpload, saveImage, saveEmoji, saveSticker, removeFiles, readMultipart, readForm, serve, writeStored, root, safeExt };
