'use strict';
// Homeserver settings > Uploads & storage > Compress videos (PROTOCOL §5, §11.2): the settings, and a video going through ffmpeg (video.js).
// The tests that transcode are skipped when ffmpeg isn't installed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { tmpDir, api } = require('./helpers');
const { startServer } = require('../src/index');
const db = require('../src/db');
const video = require('../src/video');

process.env.EMBER_ACCOUNTS_MODE = 'local';
delete process.env.EMBER_MANAGED;
delete process.env.EMBER_FFMPEG;
process.env.EMBER_UPLOAD_KEEPALIVE_MS = '20'; // (so the "still working" spaces show up in a test-sized transcode)
const dir = tmpDir();
const HAS = video.available();
const noFfmpeg = !HAS && 'ffmpeg is not installed';
const hasProbe = HAS && spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const form = (buf, name) => { const f = new FormData(); f.append('file', new Blob([buf]), name); return f; };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
let inst, owner, sid, cid, S, clip;

test.before(async () => {
  inst = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', restart: () => {} });
  if (HAS) { // two seconds of 1280x720 test picture + a tone, barely compressed, as a .mov
    const out = path.join(dir, 'clip.mov');
    const r = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '8', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mov', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    clip = fs.readFileSync(out);
  }
});
test.after(async () => { await inst.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

// the homeserver's video settings (config.json uploads.video): { compress?, quality?, max_resolution? } -> the block as saved
const videoSettings = async video => { const r = await owner.a.patch('/api/v1/instance/settings', { uploads: { video } }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.uploads.video; };
// the upload's raw answer: { status, text, body }
async function up(buf, name) {
  const r = await fetch(`${inst.url}/api/v1/media/upload?sid=${sid}&cid=${cid}`, { method: 'POST', headers: { Authorization: 'Bearer ' + owner.session }, body: form(buf, name) });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) };
}
const stored = async url => Buffer.from(await (await fetch(new URL(url, inst.url))).arrayBuffer());

test('setup', async () => {
  const r = await api(inst.url).post('/api/v1/auth/register', { username: 'owner', password: 'correct horse battery' });
  owner = { ...r.body, a: api(inst.url, r.body.session) };
  assert.equal((await owner.a.post('/api/v1/instance/claim', { code: inst.setup.current() })).status, 200);
  const d = (await owner.a.post('/api/v1/servers', { name: 'Camp', join_policy: 'open' })).body;
  sid = d.server.sid; cid = d.channels.find(c => c.type === 'text').cid; S = `/api/v1/servers/${sid}`;
});

test('settings: homeserver settings, off by default, quality and resolution are checked', async () => {
  const v = (await owner.a.get('/api/v1/instance/settings')).body;
  assert.deepEqual(v.uploads.video, { compress: false, quality: 'medium', max_resolution: 1080 });
  assert.equal(v.video_compression_available, HAS);
  const s = (await owner.a.get(S + '/settings')).body.settings; // a server reads what applies, and can't change it
  assert.ok(!('video_compress' in s.uploads));
  assert.deepEqual([s.homeserver.uploads.video_compress, s.homeserver.uploads.video_quality, s.homeserver.uploads.video_max_resolution], [false, 'medium', 1080]);
  assert.equal(s.video_compression_available, HAS);
  const ignored = await owner.a.patch(S + '/settings', { uploads: { video_compress: true, video_quality: 'ultra', video_max_resolution: 721 } });
  assert.equal(ignored.status, 200);
  assert.equal(ignored.body.settings.homeserver.uploads.video_compress, false);
  const bad = async (video, code) => { const r = await owner.a.patch('/api/v1/instance/settings', { uploads: { video } }); assert.equal(r.status, 400); assert.equal(r.body.error, code); };
  await bad({ compress: 'yes' }, 'invalid_video_compress');
  await bad({ quality: 'ultra' }, 'invalid_video_quality');
  await bad({ quality: 'constructor' }, 'invalid_video_quality');
  await bad({ quality: 28 }, 'invalid_video_quality');
  await bad({ max_resolution: 721 }, 'invalid_video_resolution');
  await bad({ max_resolution: '720' }, 'invalid_video_resolution');
  await bad({ compress: true, quality: 'nope' }, 'invalid_video_quality');
  assert.equal((await owner.a.get('/api/v1/instance/settings')).body.uploads.video.compress, false); // (nothing saved from a bad patch)
  assert.deepEqual(await videoSettings({ compress: true, quality: 'low', max_resolution: null }), { compress: true, quality: 'low', max_resolution: null });
  assert.equal((await owner.a.get(S + '/settings')).body.settings.homeserver.uploads.video_compress, true);
  for (const r of [360, 480, 720, 1080, 1440, 2160]) assert.equal((await videoSettings({ max_resolution: r })).quality, 'low'); // (a partial block changes only what it names)
  await videoSettings({ compress: false, quality: 'medium', max_resolution: 1080 });
});

test('the ffmpeg arguments: quality presets, scale down only, no shell', () => {
  const a = video.args('in', 'out.mp4', { video_quality: 'high', video_max_resolution: 720 });
  assert.equal(a[a.indexOf('-crf') + 1], '23');
  assert.match(a[a.indexOf('-vf') + 1], /min\(ih,720\)/);
  assert.ok(a.includes('+faststart') && a.includes('libx264') && a.at(-1) === 'out.mp4');
  const b = video.args('in', 'out.mp4', { video_quality: 'low', video_max_resolution: null });
  assert.equal(b[b.indexOf('-crf') + 1], '32');
  assert.doesNotMatch(b[b.indexOf('-vf') + 1], /scale/);
  assert.equal(video.args('in', 'o', { video_quality: '???' })[a.indexOf('-crf') + 1], '28');
});

test('off: a video is stored as it was sent', { skip: noFfmpeg }, async () => {
  const r = await up(clip, 'holiday.mov');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.size, clip.length);
  assert.equal(r.body.mime, 'video/quicktime');
  assert.equal(r.body.name, 'holiday.mov');
  assert.equal(r.body.sha256, sha(clip));
});

test('on: a smaller mp4 is stored, and the answer describes it', { skip: noFfmpeg }, async () => {
  await videoSettings({ compress: true, quality: 'low', max_resolution: 360 });
  const r = await up(clip, 'holiday.mov');
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /^ +\{/); // (kept alive with spaces while ffmpeg worked)
  const b = r.body;
  assert.equal(b.type, 'video');
  assert.equal(b.mime, 'video/mp4');
  assert.equal(b.name, 'holiday.mp4');
  assert.match(b.url, /\.mp4$/);
  assert.ok(b.size < clip.length, `${b.size} < ${clip.length}`);
  const got = await stored(b.url);
  assert.equal(got.length, b.size);
  assert.equal(sha(got), b.sha256); // what a client hashes and signs is what is stored
  assert.equal(got.toString('latin1', 4, 8), 'ftyp');
  if (hasProbe) assert.deepEqual([b.width, b.height], [640, 360]);
  const row = db.get('SELECT * FROM uploads WHERE path = ?', b.url.split('/uploads/')[1]);
  assert.deepEqual([row.size, row.sha256, row.mime, row.name], [b.size, b.sha256, 'video/mp4', 'holiday.mp4']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'tmp-video')), []); // nothing left behind
  // a message that sends it carries the stored file's hash
  const m = await owner.a.post(`/api/v1/channels/${cid}/messages`, { message: 'look', attachments: [{ url: b.url }] });
  assert.equal(m.status, 200, JSON.stringify(m.body));
});

test('on: a small video is not made bigger', { skip: noFfmpeg }, async () => {
  await videoSettings({ quality: 'high', max_resolution: null });
  const small = (await stored((await up(clip, 'a.mov')).body.url)); // (already compressed once at "high")
  await videoSettings({ quality: 'high', max_resolution: 2160 }); // nothing to scale down, same quality again
  const r = await up(small, 'again.mp4');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.body.size <= small.length);
  assert.equal(r.body.name, 'again.mp4');
});

test('on: uploads in pieces are compressed too', { skip: noFfmpeg }, async () => {
  await videoSettings({ quality: 'low', max_resolution: 360 });
  const start = await owner.a.post(`/api/v1/media/upload/chunked?sid=${sid}&cid=${cid}`, { size: clip.length, filename: 'pieces.mov' });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const id = start.body.upload_id;
  const put = await fetch(`${inst.url}/api/v1/media/upload/chunked/${id}?offset=0`, { method: 'PUT', headers: { Authorization: `Bearer ${owner.session}`, 'Content-Type': 'application/octet-stream' }, body: clip });
  assert.equal(put.status, 200);
  const done = await owner.a.post(`/api/v1/media/upload/chunked/${id}/complete`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.name, 'pieces.mp4');
  assert.ok(done.body.size < clip.length);
  assert.equal(sha(await stored(done.body.url)), done.body.sha256);
});

test('on: other files, and a video ffmpeg cannot read, are stored as sent', { skip: noFfmpeg }, async () => {
  const fake = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(4000, 3)]); // looks like an mp4, isn't one
  const r = await up(fake, 'broken.mp4');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.sha256, sha(fake));
  assert.equal(r.body.name, 'broken.mp4');
  const txt = await up(Buffer.from('just words'), 'notes.txt');
  assert.equal(txt.body.sha256, sha(Buffer.from('just words')));
});

test('on: a transcode that runs out of time keeps the original', { skip: noFfmpeg }, async () => {
  process.env.EMBER_VIDEO_TIMEOUT_S = '0.001';
  try {
    const r = await up(clip, 'slow.mov');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.sha256, sha(clip));
    assert.equal(r.body.name, 'slow.mov');
  } finally { delete process.env.EMBER_VIDEO_TIMEOUT_S; }
  assert.deepEqual(fs.readdirSync(path.join(dir, 'tmp-video')), []);
});

test('on, but ffmpeg is not installed: videos are stored as sent', async () => {
  process.env.EMBER_FFMPEG = path.join(dir, 'no-such-ffmpeg');
  try {
    await videoSettings({ compress: true });
    assert.equal((await owner.a.get(S + '/settings')).body.settings.video_compression_available, false);
    const mov = clip || Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(2000, 5)]);
    const r = await up(mov, 'plain.mov');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.sha256, sha(mov));
    assert.equal(r.body.mime, 'video/quicktime');
    assert.equal(r.body.name, 'plain.mov');
  } finally { delete process.env.EMBER_FFMPEG; }
});
