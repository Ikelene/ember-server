'use strict';
// Video compression for uploads (the homeserver's setting: config.js uploads.video, PROTOCOL §11.2). Uses ffmpeg when it is installed
// (EMBER_FFMPEG, else `ffmpeg` on the PATH): a server without it still takes videos, just as they came. A video goes through
// ffmpeg in a child process (no shell), from a file to a file under DATA_DIR/tmp-video, one at a time, at low priority, and comes
// out as mp4 (H.264 + AAC, playable while it loads) with its metadata (location, device) gone. Whatever goes wrong (no ffmpeg, a
// file it can't read, too slow, a result that isn't smaller), the video is stored as it was sent.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const QUALITIES = { low: { crf: 32, audio: '96k' }, medium: { crf: 28, audio: '128k' }, high: { crf: 23, audio: '128k' } };
const RESOLUTIONS = [360, 480, 720, 1080, 1440, 2160]; // the shorter side ("720p"); null = as sent
const MIN_SAVING = 0.05; // a result less than 5% smaller isn't worth the lost quality
const MAX_WAITING = 4; // videos waiting for their turn; one more is stored as sent
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const timeoutMs = () => num(process.env.EMBER_VIDEO_TIMEOUT_S, 600) * 1000; // waiting for a turn + the transcode
const jobs = () => Math.max(1, Math.floor(num(process.env.EMBER_VIDEO_JOBS, 1)));
const bin = () => process.env.EMBER_FFMPEG || 'ffmpeg';
const probeBin = () => { const b = bin(), d = path.dirname(b), n = path.basename(b).replace(/ffmpeg/i, 'ffprobe'); return d === '.' && !/[\\/]/.test(b) ? n : path.join(d, n); };
const dir = () => path.join(config.dir(), 'tmp-video');

let found = null; // { bin, ok, at }
function available() {
  const b = bin();
  if (found && found.bin === b && (found.ok || Date.now() - found.at < 60000)) return found.ok; // (a "no" is asked again after a minute)
  let ok = false;
  try { ok = spawnSync(b, ['-version'], { stdio: 'ignore', timeout: 5000, windowsHide: true }).status === 0; } catch { ok = false; }
  found = { bin: b, ok, at: Date.now() };
  return ok;
}

function start() { fs.rmSync(dir(), { recursive: true, force: true }); } // (files a restart cut off)

// the ffmpeg arguments for one video. Scales down only, keeps the shape, and both sides come out even (H.264 needs that)
function args(input, output, opts) {
  const q = QUALITIES[opts.video_quality] || QUALITIES.medium;
  const r = RESOLUTIONS.includes(opts.video_max_resolution) ? opts.video_max_resolution : null;
  const even = 'crop=trunc(iw/2)*2:trunc(ih/2)*2';
  const vf = r ? `scale=w='if(gt(iw,ih),-2,min(iw,${r}))':h='if(gt(iw,ih),min(ih,${r}),-2)',${even}` : even;
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1', '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(q.crf), '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', q.audio, '-ac', '2', '-max_muxing_queue_size', '1024', '-movflags', '+faststart', '-f', 'mp4', output];
}

// run one program to its end -> { ok, reason?, out } (never throws). Killed at the deadline or when `signal` aborts
function run(cmd, argv, { deadline, signal, stdout = false } = {}) {
  return new Promise(resolve => {
    let child, done = false, out = '', errText = '', timer = null, killed = null;
    const end = r => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ out, ...r }); };
    // (the answer waits for the process to be gone, so its files can be removed; not for ever)
    const kill = reason => { if (killed) return; killed = reason; try { child.kill('SIGKILL'); } catch { /* gone */ } setTimeout(() => end({ ok: false, reason }), 3000).unref?.(); };
    const onAbort = () => kill('aborted');
    if (signal?.aborted) return resolve({ ok: false, reason: 'aborted', out });
    try { child = spawn(cmd, argv, { stdio: ['ignore', stdout ? 'pipe' : 'ignore', 'pipe'], windowsHide: true }); }
    catch { return resolve({ ok: false, reason: 'not_installed', out }); }
    try { os.setPriority(child.pid, 10); } catch { /* it runs at normal priority */ }
    child.stdout?.on('data', d => { if (out.length < 4096) out += d; });
    child.stderr.on('data', d => { if (errText.length < 2048) errText += d; });
    child.on('error', e => end({ ok: false, reason: e.code === 'ENOENT' ? 'not_installed' : 'failed' }));
    child.on('close', code => end(killed ? { ok: false, reason: killed } : code === 0 ? { ok: true } : { ok: false, reason: 'failed', detail: errText.trim().split('\n').pop() }));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (deadline) timer = setTimeout(() => kill('timeout'), Math.max(0, deadline - Date.now()));
  });
}

// one (EMBER_VIDEO_JOBS) at a time; the rest wait their turn
let running = 0;
const waiting = [];
function turn(deadline, signal) {
  if (running < jobs()) { running++; return Promise.resolve(true); }
  if (waiting.length >= MAX_WAITING) return Promise.resolve(false);
  return new Promise(resolve => {
    const w = { go: () => { clearTimeout(t); signal?.removeEventListener('abort', leave); resolve(true); } };
    const leave = () => { const i = waiting.indexOf(w); if (i >= 0) waiting.splice(i, 1); clearTimeout(t); signal?.removeEventListener('abort', leave); resolve(false); };
    const t = setTimeout(leave, Math.max(0, deadline - Date.now()));
    signal?.addEventListener('abort', leave, { once: true });
    waiting.push(w);
  });
}
function release() {
  const next = waiting.shift();
  if (next) next.go(); else running--;
}

// the picture's size as it is shown, from ffprobe (it comes with ffmpeg). {} when it can't be asked
async function probe(file) {
  const r = await run(probeBin(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file], { deadline: Date.now() + 10000, stdout: true });
  const m = r.ok && /^(\d+)x(\d+)/.exec(r.out.trim());
  return m ? { width: Number(m[1]), height: Number(m[2]) } : {};
}

// buf (a video, by its bytes) + the uploads settings -> { buffer, compressed, width?, height?, reason? }: an mp4 when that came
// out smaller, else the same buffer back with why. signal: the upload was given up, so stop.
async function compress(buf, opts, { signal } = {}) {
  const keep = reason => ({ buffer: buf, compressed: false, reason });
  if (!available()) return keep('not_installed');
  const deadline = Date.now() + timeoutMs();
  if (!(await turn(deadline, signal))) return keep(signal?.aborted ? 'aborted' : 'busy');
  const id = crypto.randomBytes(12).toString('hex');
  const input = path.join(dir(), `${id}.in`), output = path.join(dir(), `${id}.mp4`);
  try {
    await fs.promises.mkdir(dir(), { recursive: true });
    await fs.promises.writeFile(input, buf);
    const r = await run(bin(), args(input, output, opts), { deadline, signal });
    if (!r.ok) {
      if (r.reason !== 'aborted') console.warn(`[video] kept as sent (${r.reason}${r.detail ? ': ' + r.detail.slice(0, 200) : ''})`);
      return keep(r.reason);
    }
    const size = (await fs.promises.stat(output)).size;
    if (!size || size > buf.length * (1 - MIN_SAVING)) return keep('not_smaller');
    const buffer = await fs.promises.readFile(output);
    return { buffer, compressed: true, ...(await probe(output)) };
  } catch (e) {
    console.warn('[video] kept as sent:', e.message);
    return keep('failed');
  } finally {
    release();
    for (const f of [input, output]) await fs.promises.rm(f, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

module.exports = { available, compress, start, args, QUALITIES, RESOLUTIONS };
