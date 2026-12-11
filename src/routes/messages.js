'use strict';
// Messages, uploads, export / import.
const config = require('../config');
const C = require('../communities');
const M = require('../messages');
const POLLS = require('../polls');
const uploads = require('../uploads');
const exp = require('../export');
const L = require('../limits');
const { err } = require('../util');

function register(app) {
  const v1 = p => '/api/v1' + p;

  app.get(v1('/channels/:cid/messages'), req => M.history(req.params.cid, req.user, req.query));
  app.post(v1('/channels/:cid/messages'), async req => ({
    message: await M.postMessage(req.user, C.findChannel(req.params.cid, req.user), req.body?.message ?? req.body?.body, {
      replyTo: req.body?.reply_to, attachments: req.body?.attachments, signature: req.body?.signature, scopes: req.scopes, ...(req.body?.hide_client === true ? { origin: null, ua: null, app: null } : { origin: req.headers?.origin, ua: req.headers?.['user-agent'], app: req.session?.app }), alias: req.body?.alias, sticker: req.body?.sticker, poll: req.body?.poll, captcha: req.body?.captcha, enc: req.body?.enc, unencrypted: req.body?.unencrypted,
    }),
  }));
  app.post(v1('/channels/:cid/read'), req => { M.markRead(req.params.cid, req.user, req.body?.id ?? req.body?.message_id); });
  app.get(v1('/channels/:cid/search'), req => M.search(req.params.cid, req.user, req.query.q));
  app.get(v1('/servers/:sid/search'), req => M.searchServer(req.params.sid, req.user, req.query.q, { offset: req.query.offset, tz: req.query.tz }));
  app.get(v1('/channels/:cid/pins'), req => M.pins(req.params.cid, req.user));
  app.patch(v1('/messages/:id'), async req => {
    const text = req.body?.message ?? req.body?.body;
    if (text === undefined && req.body?.enc === undefined) throw err('empty_message');
    return { message: await M.editMessage(req.params.id, req.user, text, { signature: req.body?.signature, scopes: req.scopes, alias: req.body?.alias, enc: req.body?.enc, unencrypted: req.body?.unencrypted }) };
  });
  app.delete(v1('/messages/:id'), req => { M.deleteMessage(req.params.id, req.user); });
  app.get(v1('/messages/:id/reactions'), req => M.reactors(req.params.id, req.user));
  app.put(v1('/messages/:id/reactions/:emoji'), req => { M.react(req.params.id, req.user, req.params.emoji, true, req.body && typeof req.body === 'object' ? req.body : {}); }); // (body: { name, url, animated } for another server's emoji)
  app.delete(v1('/messages/:id/reactions/:emoji'), req => { M.react(req.params.id, req.user, req.params.emoji, false); });
  // polls (PROTOCOL §6.9)
  app.put(v1('/messages/:id/poll/vote'), req => POLLS.vote(req.params.id, req.user, req.body?.answers));
  app.get(v1('/messages/:id/poll/voters'), req => POLLS.voters(req.params.id, req.user));
  app.post(v1('/messages/:id/poll/end'), req => POLLS.end(req.params.id, req.user));
  // captchas (PROTOCOL §6.10): solve one with the widget's token, stop one, who solved it
  app.post(v1('/messages/:id/captcha'), req => require('../captcha').solve(req.params.id, req.user, req.body?.token));
  app.post(v1('/messages/:id/captcha/end'), req => require('../captcha').end(req.params.id, req.user));
  app.get(v1('/messages/:id/captcha/users'), req => require('../captcha').solvers(req.params.id, req.user));
  app.put(v1('/messages/:id/pin'), req => { M.pinMessage(req.params.id, req.user, true); });
  app.delete(v1('/messages/:id/pin'), req => { M.pinMessage(req.params.id, req.user, false); });

  // ---- uploads (PROTOCOL §11) ----
  // Both paths use the same scopes, membership, channel permission and size limit.
  // q: where the file goes (sid, cid, sealed, unencrypted). count = false: the checks only, not counted as another upload (finishing a piece-by-piece one)
  async function uploadContext(req, q = req.query, count = true) {
    if (!req.scopes.includes('media')) throw err('insufficient_scope', 403);
    const sid = String(q.sid || '');
    if (!sid) throw err('sid_required');
    const { c, snap } = C.memberCommunity(sid, req.user, { dm: true }); // (a DM takes uploads like a server does)
    if (!c.allow_uploads) throw err('uploads_disabled', 403);
    // a file in a DM is sealed on the device (PROTOCOL §4d) and kept here byte for byte; nowhere else takes one.
    // An unencrypted DM takes ordinary files, under the same rule as its text
    const sealed = q.sealed === '1';
    if (c.kind === 'dm' && !sealed) await M.plainDmAllowed(c, q.unencrypted === '1');
    if (c.kind !== 'dm' && sealed) throw err('e2ee_not_here', 400);
    const { P } = require('../perms');
    if (q.cid) {
      const { ch } = C.findChannel(q.cid, req.user);
      if (ch.community_id !== c.id) throw err('channel_not_found', 404);
      if (!(snap.chPerms(ch, req.user.id) & P.ATTACH)) throw err('no_attach_permission', 403);
    } else if (!snap.can(req.user.id, P.ATTACH)) throw err('no_attach_permission', 403);
    if (L.limit('max_upload_mb', c.id) === 0) throw L.planFeature('max_upload_mb', c.id);
    const rules = count ? uploads.beforeUpload(c, snap, req.user) : require('../settings').get(c).uploads; // per minute and file types (the server's), files each member keeps, storage, compression (the homeserver's)
    return { maxMb: C.effectiveUploadMax(c, snap, req.user), c, rules, sealed };
  }
  // (the homeserver's own max_upload_mb with nothing else set is not a plan: that stays 413)
  function uploadError(maxMb, c) {
    return L.limit('max_upload_mb', c.id) === maxMb && L.source('max_upload_mb', c.id) !== 'builtin'
      ? L.planLimit('max_upload_mb', maxMb, null, c.id)
      : err('file_too_large', 413, { max_mb: maxMb });
  }
  // (a video being compressed can take a while: uploads.answerPatiently keeps the request alive through a proxy)
  const accept = (res, c, user, buffer, name, rules, opts) => (rules.video_compress && !opts.sealed
    ? uploads.answerPatiently(res, signal => uploads.acceptUpload(c, user, buffer, name, rules, { ...opts, signal }))
    : uploads.acceptUpload(c, user, buffer, name, rules, opts));
  app.post(v1('/media/upload'), async (req, res) => {
    const { maxMb, c, rules, sealed } = await uploadContext(req);
    let data;
    try { data = await uploads.readMultipart(req, { maxBytes: maxMb * 1024 * 1024 }); }
    catch (e) { if (e.code === 'file_too_large') throw uploadError(maxMb, c); throw e; }
    const { buffer, filename, fields } = data;
    if (!buffer || !buffer.length) throw err('no_file');
    return accept(res, c, req.user, buffer, filename, rules, { expiresInDays: fields?.expires_in_days ?? req.query.expires_in_days, sealed });
  });
  // a file too big for one request, in pieces (PROTOCOL §11.1): start (counted like an upload, size checked), pieces, complete
  const CU = require('../chunked-uploads');
  app.post(v1('/media/upload/chunked'), async req => {
    const { maxMb, c, sealed } = await uploadContext(req);
    return CU.begin(req.user, { maxMb, sealed, tooBig: () => uploadError(maxMb, c) }, req.query, req.body);
  });
  app.put(v1('/media/upload/chunked/:id'), { raw: true }, req => CU.piece(req.params.id, req.user, req));
  app.post(v1('/media/upload/chunked/:id/complete'), async (req, res) => {
    const { u, buffer } = CU.finish(req.params.id, req.user);
    const { maxMb, c, rules, sealed } = await uploadContext(req, { sid: u.sid, cid: u.cid, sealed: u.sealed ? '1' : '', unencrypted: u.unencrypted ? '1' : '' }, false);
    if (buffer.length > maxMb * 1024 * 1024) throw uploadError(maxMb, c);
    return accept(res, c, req.user, buffer, u.filename, rules, { expiresInDays: u.expiresInDays, sealed });
  });
  app.delete(v1('/media/upload/chunked/:id'), req => { CU.cancel(req.params.id, req.user); });
  // Import on the instance: browser CORS must not decide whether saved media can be sent.
  app.post(v1('/media/import'), async (req, res) => {
    const { maxMb, c, rules, sealed } = await uploadContext(req);
    if (sealed) throw err('e2ee_required', 400); // (the homeserver would be fetching, and seeing, the file)
    let url;
    try { url = new URL(req.body?.url); } catch { throw err('invalid_media_url'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 4096) throw err('invalid_media_url');
    let result;
    try { result = await require('../unfurl').fetchSafe(url.href, { maxBytes: maxMb * 1024 * 1024 }); }
    catch { throw err('media_import_failed', 422); }
    if (result.cut) throw uploadError(maxMb, c);
    if (result.status !== 200 || !result.body.length) throw err('media_import_failed', 422);
    return accept(res, c, req.user, result.body, req.body?.name || 'attachment', rules, { expiresInDays: req.body?.expires_in_days });
  });

  // ---- export / import (PROTOCOL §9) ----
  app.get(v1('/servers/:sid/export'), (req, res) => {
    const zip = exp.exportCommunity(req.params.sid, req.user);
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${req.params.sid}-export.zip"`, 'Content-Length': zip.length, 'Cache-Control': 'no-store' });
    res.end(zip);
  });
  app.post(v1('/import'), async req => {
    C.assertMayCreate(req.user); // 403 before we read a (possibly huge) upload
    const { buffer } = await uploads.readMultipart(req, { maxBytes: 256 * 1024 * 1024 });
    if (!buffer) throw err('no_file');
    const c = exp.importCommunity(req.user, buffer);
    return { sid: c.sid };
  });
}
module.exports = { register };
