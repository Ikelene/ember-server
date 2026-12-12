'use strict';
// Stage channels (PROTOCOL §6.12): the wait music. A stage plays it to its audience while nobody is on the stage. Out of the box
// the client plays its own track; a stage moderator (Manage channel there) can upload a custom one, kept under uploads/stage/.
const config = require('./config');
const db = require('./db');
const C = require('./communities');
const uploads = require('./uploads');
const { P } = require('./perms');
const { err, randHex, normalizeOrigin } = require('./util');

const MAX_BYTES = 15 * 1024 * 1024;
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a']);
const musicUrl = cfg => (cfg?.stage_music ? `${normalizeOrigin(config.publicUrl())}/uploads/${cfg.stage_music}` : null);

function stageChannel(cid, me) {
  const r = C.findChannel(cid, me);
  if (r.ch.type !== 'voice' || !C.cfgOf(r.ch).stage) throw err('not_a_stage', 400);
  if (!r.snap.chCan(r.ch, me.id, P.MANAGE_CHANNELS)) throw err('not_allowed', 403);
  return r;
}
function save(ch, c, cfg, old) {
  db.run('UPDATE channels SET config = ? WHERE id = ?', JSON.stringify(cfg), ch.id);
  if (old && old !== cfg.stage_music) uploads.removeFiles([old]);
  C.channelsChanged(c);
}
// a moderator picked a file (mp3, wav, ogg, flac or m4a, checked by its bytes; up to 15 MB)
function setMusic(cid, me, file) {
  const { ch, c } = stageChannel(cid, me);
  if (!file?.buffer?.length) throw err('no_file');
  if (file.buffer.length > MAX_BYTES) throw err('file_too_large', 413);
  const sn = uploads.sniff(file.buffer);
  if (!sn || sn.type !== 'audio' || !AUDIO_EXT.has(sn.ext)) throw err('not_audio');
  const cfg = C.cfgOf(ch), old = cfg.stage_music || null, rel = `stage/${ch.cid}-${randHex(4)}.${sn.ext}`;
  uploads.writeStored(rel, file.buffer);
  cfg.stage_music = rel;
  save(ch, c, cfg, old);
  return { stage_music: musicUrl(cfg) };
}
// back to the default music
function clearMusic(cid, me) {
  const { ch, c } = stageChannel(cid, me);
  const cfg = C.cfgOf(ch), old = cfg.stage_music || null;
  if (!old) return { stage_music: null };
  delete cfg.stage_music;
  save(ch, c, cfg, old);
  return { stage_music: null };
}

module.exports = { musicUrl, setMusic, clearMusic, MAX_BYTES };
