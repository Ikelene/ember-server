'use strict';
// Plugins and dynamic channels: REST under /api/v1/dynamic/* and /api/v1/plugins/*, the plugin gateway at /plugin-gateway, hooks into
// messages and channel changes, hourly retention. PROTOCOL §18.
const G = require('./plugins');
const GW = require('./gateway');
const C = require('../communities');
const { P } = require('../perms');
const { err, limiter } = require('../util');

const listLimit = limiter(30, 60000);
let purgeTimer = null, unhook = [];

function init() {
  G.ensure();
  GW.start();
  const M = require('../messages');
  unhook.forEach(f => f());
  unhook = [M.onPost(G.onPost), M.onEdit(G.onEdit), M.onDelete(G.onDelete), C.onChannelsChanged(G.channelsChanged)];
  const purge = () => { try { G.purge(); } catch (e) { console.error('[plugins] purge', e.message); } };
  clearInterval(purgeTimer);
  purgeTimer = setInterval(purge, 3600e3);
  purgeTimer.unref();
  purge();
}
function shutdown() {
  clearInterval(purgeTimer);
  unhook.forEach(f => f()); unhook = [];
  GW.shutdown();
}

// a community you're in + a permission there. sid is optional only while the homeserver has one server (400 sid_required otherwise)
function communityWith(sid, me, bit = P.MANAGE_SERVER) {
  const s = C.pickCommunity(sid)?.sid;
  if (!s) throw err('server_not_found', 404);
  const r = C.memberCommunity(s, me);
  if (!r.snap.can(me.id, bit)) throw err('not_allowed', 403);
  return r;
}
// a dynamic channel you can see
function dynamicChannel(cid, me) {
  const r = C.findChannel(cid, me);
  if (r.ch.type !== 'dynamic') throw err('not_a_dynamic_channel', 400);
  return r;
}
const mayAct = req => { if (!req.scopes.includes('chat')) throw err('insufficient_scope', 403); };

function register(app) {
  const D = p => '/api/v1/dynamic' + p, L = p => '/api/v1/plugins' + p;

  // what the channel looks like for you right now, and using it
  app.get(D('/channels/:cid'), req => { const { ch, snap } = dynamicChannel(req.params.cid, req.user); return G.openChannel(ch, snap, req.user); });
  app.post(D('/channels/:cid/action'), req => { mayAct(req); const { ch, snap } = dynamicChannel(req.params.cid, req.user); return G.act(ch, snap, req.user, req.body); });
  app.delete(D('/channels/:cid/personal'), req => { const { ch } = dynamicChannel(req.params.cid, req.user); G.closePersonal(ch, req.user); return { ok: true }; });
  app.get(D('/channels/:cid/logs/:id'), req => { const { ch, snap } = dynamicChannel(req.params.cid, req.user); return G.olderLines(ch, snap, req.user, String(req.params.id), req.query.before); });
  app.post(D('/messages/:id/action'), req => { mayAct(req); return G.actMessage(req.params.id, req.user, req.body); });

  // plugins linked to a community (Manage channels reads them, Manage server changes them)
  app.get(L('/servers/:sid'), req => { const { c } = communityWith(req.params.sid, req.user, P.MANAGE_CHANNELS); return { plugins: G.communityInstances(c.id), max: G.MAX_LINKS }; });
  app.get(L('/servers/:sid/audit'), req => { const { c } = communityWith(req.params.sid, req.user); return G.auditList(c.id, req.query.before); });
  app.delete(L('/servers/:sid/:iid'), req => {
    const { c } = communityWith(req.params.sid, req.user), link = G.linkOfIid(String(req.params.iid));
    if (!link || link.community_id !== c.id) throw err('not_linked', 404);
    return G.unlink(String(req.params.iid), 'ember', req.user);
  });
  // connected to this homeserver and nobody's yet
  app.get(L('/connected'), req => {
    if (!listLimit.hit(req.user.id)) throw err('rate_limited', 429);
    communityWith(req.query.sid, req.user);
    return GW.unclaimed({ tag: String(req.query.tag || '').slice(0, 12), q: String(req.query.q || '').slice(0, 60), page: req.query.page });
  });
  // pick one, or make a code the plugin links itself with. cid = the dynamic channel it is for (when that one has no plugin yet)
  const forChannel = (req, c) => {
    if (!req.body?.cid) return null;
    const { ch } = dynamicChannel(String(req.body.cid), req.user);
    if (ch.community_id !== c.id) throw err('not_a_dynamic_channel');
    return ch.cid;
  };
  app.post(L('/connected/:iid/link'), req => { const { c } = communityWith(req.body?.sid, req.user); return GW.linkConnected(c, req.user, String(req.params.iid), forChannel(req, c)); });
  app.post(L('/claims'), req => {
    const { c } = communityWith(req.body?.sid, req.user), cid = forChannel(req, c);
    if (G.linksOf(c.id).length >= G.MAX_LINKS) throw err('too_many_plugins');
    return GW.createClaim({ c, user: req.user, cid });
  });
  app.get(L('/claims/:code'), req => GW.claimState(req.params.code, req.user));
}

module.exports = { init, shutdown, register, handleUpgrade: GW.handleUpgrade };
