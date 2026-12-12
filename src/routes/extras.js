'use strict';
// Community features beyond core chat: roles shop, webhook management, soundboard, link previews, bot management,
// emoji info, YouTube player. Same paths and shapes as Nookara's routes/chat.js under /api/v1 (PROTOCOL §6).
const C = require('../communities');
const uploads = require('../uploads');
const webhooks = require('../webhooks');
const soundboard = require('../soundboard');
const unfurl = require('../unfurl');
const bots = require('../bots');
const youtube = require('../youtube');
const { err, limiter } = require('../util');

const IMG_MAX = 4 * 1024 * 1024;
const unfurlLimit = limiter(60, 60 * 1000);

function register(app) {
  const v1 = p => '/api/v1' + p;
  const scope = (req, s) => { if (!req.scopes.includes(s)) throw err('insufficient_scope', 403); };

  app.get(v1('/emojis/:eid/info'), req => C.emojiInfo(req.params.eid, req.user));
  // a pasted channel / message link: the server + channel names for Ember's link pill
  app.get(v1('/link-info/:sid/:cid'), req => C.linkInfo(req.params.sid, req.params.cid, req.user));

  // ---- roles shop ----
  // priced roles are paid through Nookara (relay/shop.js, PROTOCOL §6.1 / §12.5)
  const shop = require('../relay/shop');
  app.get(v1('/channels/:cid/shop'), req => shop.shopView(req.params.cid, req.user));
  app.post(v1('/channels/:cid/shop/:rid'), req => shop.buy(req.params.cid, req.user, req.params.rid, req.body || {}));
  app.get(v1('/channels/:cid/shop/:rid/status'), req => shop.status(req.params.cid, req.user, req.params.rid));
  app.get('/api/v2/servers/:sid/payout', req => shop.payout(req.params.sid, req.user));
  app.get('/api/v2/servers/:sid/payout-attestation', req => shop.payoutAttestation(req.params.sid, req.user));
  app.delete(v1('/channels/:cid/shop/:rid'), req => { C.shopRole(req.params.cid, req.user, req.params.rid, false); return shop.shopView(req.params.cid, req.user); });

  // ---- webhooks (posting is /api/v1/webhooks/:wid/:token, routes/hooks.js) ----
  app.get(v1('/channels/:cid/webhooks'), req => ({ webhooks: webhooks.list(req.params.cid, req.user) }));
  app.post(v1('/channels/:cid/webhooks'), req => ({ webhook: webhooks.create(req.params.cid, req.user, req.body) }));
  app.patch(v1('/hooks/:wid'), req => ({ webhook: webhooks.update(req.params.wid, req.user, req.body) }));
  app.delete(v1('/hooks/:wid'), req => { webhooks.remove(req.params.wid, req.user); });
  app.post(v1('/hooks/:wid/avatar'), async req => {
    const { buffer } = await uploads.readMultipart(req, { maxBytes: IMG_MAX });
    return { webhook: await webhooks.setAvatar(req.params.wid, req.user, buffer) };
  });

  // ---- soundboard ----
  app.get(v1('/sounds'), req => soundboard.mine(req.user));
  app.get(v1('/servers/:sid/sounds'), req => soundboard.list(req.params.sid, req.user));
  app.post(v1('/servers/:sid/sounds'), async req => {
    C.memberCommunity(req.params.sid, req.user);
    const { buffer, filename, fields } = await uploads.readMultipart(req, { maxBytes: 8 * 1024 * 1024 });
    return soundboard.add(req.params.sid, req.user, { buffer, filename }, fields);
  });
  app.patch(v1('/servers/:sid/sounds/:id'), req => soundboard.update(req.params.sid, req.user, req.params.id, req.body));
  app.delete(v1('/servers/:sid/sounds/:id'), req => { soundboard.remove(req.params.sid, req.user, req.params.id); });

  // ---- stage channels: custom wait music (PROTOCOL §6.12) ----
  app.post(v1('/channels/:cid/stage-music'), async req => {
    const stage = require('../stage');
    C.findChannel(req.params.cid, req.user);
    const { buffer, filename } = await uploads.readMultipart(req, { maxBytes: stage.MAX_BYTES });
    return stage.setMusic(req.params.cid, req.user, { buffer, filename });
  });
  app.delete(v1('/channels/:cid/stage-music'), req => require('../stage').clearMusic(req.params.cid, req.user));

  // ---- link previews: the instance fetches the page, never the browser (needs a session) ----
  app.get(v1('/unfurl'), async req => {
    if (!unfurlLimit.hit(req.user.id)) throw err('rate_limited', 429);
    // a DM is end-to-end encrypted (PROTOCOL §4d): its links are never fetched here, a preview travels inside the message
    if (req.query.sid && require('../db').get("SELECT 1 FROM communities WHERE sid = ? AND kind = 'dm'", String(req.query.sid))) return { embed: null };
    // ?sid= the server whose rules apply (yours); without it the only server's, and the defaults when there are several
    const c = req.query.sid ? C.memberCommunity(req.query.sid, req.user).c : C.communityCount() === 1 ? C.pickCommunity() : null;
    const rules = require('../settings').get(c).messages; // Server settings > Message rules > Link previews
    if (!rules.link_previews) return { embed: null };
    return { embed: await unfurl.unfurl(String(req.query.url || ''), { proxy: require('../config').get().link_previews.proxy }) }; // (the proxy is the homeserver's)
  });

  // ---- bot accounts: managed by people with Manage server (and instance admins) ----
  app.get(v1('/bots'), req => bots.mine(req.user, req.query.sid));
  app.post(v1('/bots'), req => bots.create(req.user, req.body));
  // bot gallery: add a bot Nookara approved (or the person owns) with the ticket Nookara handed them: POST { ticket, sid } (PROTOCOL §14.1)
  app.post(v1('/bots/gallery/add'), async req => { scope(req, 'chat'); return require('../relay/gallery').add(req.user, req.body || {}); });
  app.get(v1('/bots/by-name/:username'), req => bots.info(req.user, req.params.username));
  app.post(v1('/bots/by-name/:username/add'), req => { bots.addToServer(req.user, req.params.username, String(req.body?.sid || '')); });
  app.patch(v1('/bots/:id'), req => bots.update(req.user, req.params.id, req.body));
  app.post(v1('/bots/:id/avatar'), async req => {
    const { buffer } = await uploads.readMultipart(req, { maxBytes: IMG_MAX });
    return bots.setAvatar(req.user, req.params.id, buffer);
  });
  app.post(v1('/bots/:id/token'), req => bots.resetToken(req.user, req.params.id));
  app.delete(v1('/bots/:id'), req => { bots.remove(req.user, req.params.id); });

  // ---- YouTube player (optional, needs yt-dlp; PROTOCOL §14) ----
  app.get(v1('/yt/stream/:id'), { auth: false }, (req, res) => youtube.stream(req, res)); // signed link instead of a session
  app.post(v1('/yt/:id/prepare'), req => { scope(req, 'chat'); return youtube.prepare(req.params.id); });
  app.get(v1('/yt/:id/status'), req => { scope(req, 'chat'); return youtube.status(req.params.id); });
  app.post(v1('/yt/:id/save'), req => { scope(req, 'chat'); scope(req, 'media'); return youtube.save(req.params.id, req.user, req.body?.title, req.body?.sid); });
}
module.exports = { register };
