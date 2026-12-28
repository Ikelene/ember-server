'use strict';
// Bot REST API, Discord's dialect: INSTANCE/bot/v1/... with "Authorization: Bot <token>" (PROTOCOL §13). Nookara serves the same
// API at /chat/api/v1; here the prefix is /bot/v1 and the gateway is /bot/gateway. See bots.js for ids and events.
const { BOT_API } = require('../compat');
const db = require('../db');
const C = require('../communities');
const M = require('../messages');
const B = require('../bots');
const uploads = require('../uploads');
const W = require('../webhooks');
const comps = require('../components');
const U = require('../plugins/ui');
const POLLS = require('../polls');
const CAPTCHA = require('../captcha');
const { err, limiter } = require('../util');

const ERR = {
  not_a_member: [403, 50001, 'Missing Access'], channel_not_found: [404, 10003, 'Unknown Channel'], message_not_found: [404, 10008, 'Unknown Message'],
  server_not_found: [404, 10004, 'Unknown Guild'], role_not_found: [404, 10011, 'Unknown Role'], role_too_high: [403, 50013, 'Missing Permissions'], user_not_found: [404, 10013, 'Unknown User'], not_allowed: [403, 50013, 'Missing Permissions'],
  no_send_permission: [403, 50013, 'Missing Permissions'], no_attach_permission: [403, 50013, 'Missing Permissions'], channel_locked: [403, 50013, 'Missing Permissions'],
  empty_message: [400, 50006, 'Cannot send an empty message'], rate_limited: [429, 0, 'You are being rate limited.'], cannot_dm_bot: [403, 50007, 'Cannot send messages to this user'],
  unknown_interaction: [404, 10062, 'Unknown interaction'], unknown_webhook: [404, 10015, 'Unknown Webhook'], unknown_command: [404, 10063, 'Unknown application command'],
  unknown_message: [404, 10008, 'Unknown Message'], already_acknowledged: [400, 40060, 'Interaction has already been acknowledged.'],
  system_bot_guild_only: [403, 50001, 'system_bot_guild_only'], invalid_permissions: [400, 50035, 'Invalid permissions'],
  invalid_form_body: [400, 50035, 'Invalid Form Body'], max_commands: [400, 30032, 'Maximum number of application commands reached'], unknown_application: [404, 10002, 'Unknown Application'],
};
const hits = limiter(150, 10000); // per bot

function register(app) {
  const V = p => '/bot/v1' + p;
  // anon: interaction webhooks and callbacks are keyed by their token, not by a bot token
  const route = (fn, { anon = false } = {}) => async (req, res) => {
    try {
      const bot = B.fromHeader(req.headers.authorization);
      if (!bot && !anon) return app.send(res, 401, { message: '401: Unauthorized', code: 0 });
      if (!hits.hit(bot ? bot.id : 'anon:' + req.ip)) return app.send(res, 429, { message: 'You are being rate limited.', retry_after: 2, global: false, code: 0 });
      const out = await fn(req, bot, res);
      if (res.headersSent) return;
      if (out === undefined) { res.writeHead(204); return res.end(); }
      if (out && out.__status) return app.send(res, out.__status, out.body);
      app.send(res, 200, out);
    } catch (e) {
      if (res.headersSent) return;
      const [status, code, message] = ERR[e.code] || [e.status || (e.code ? 400 : 500), 0, e.code || 'Server error'];
      if (!e.code) console.error('[bot api]', req.method, req.url, e.stack || e.message);
      app.send(res, status, { message: e.extra?.message || message, code, ...(e.extra?.errors ? { errors: e.extra.errors } : {}), ...(status === 429 ? { retry_after: 1, global: false } : {}) });
    }
  };
  const get = (p, fn, o) => app.get(V(p), { auth: false }, route(fn, o));
  const post = (p, fn, o) => app.post(V(p), { auth: false }, route(fn, o));
  const patch = (p, fn, o) => app.patch(V(p), { auth: false }, route(fn, o));
  const put = (p, fn, o) => app.put(V(p), { auth: false }, route(fn, o));
  const del = (p, fn, o) => app.delete(V(p), { auth: false }, route(fn, o));

  // discovery (same shape as Fluxer's /.well-known/fluxer) + gateway info: no token needed
  const disc = () => ({ api_code_version: 1, endpoints: { api: B.apiUrl(), api_public: B.apiUrl(), api_client: B.apiUrl(), gateway: B.gatewayUrl() } });
  app.get('/bot/discovery', { auth: false }, disc);
  app.get(V('/gateway'), { auth: false }, () => ({ url: B.gatewayUrl() }));

  // ids are row ids: a community ("guild"), channel, message and user is its number
  const guild = (bot, gid) => {
    const c = db.get('SELECT * FROM communities WHERE id = ?', Number(gid));
    if (!c) throw err('server_not_found', 404);
    const snap = C.snapOf(c);
    if (!snap.isMember(bot.id)) throw err('not_a_member', 403);
    return { c, snap };
  };
  const channel = (bot, id) => {
    const row = db.get('SELECT cid FROM channels WHERE id = ?', Number(id));
    if (!row) throw err('channel_not_found', 404);
    return C.findChannel(row.cid, bot); // not a member -> 403, can't see it -> 404
  };
  const inChannel = (ctx, mid) => { const r = /^\d{1,15}$/.test(String(mid)) && db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', Number(mid), ctx.ch.id); if (!r) throw err('message_not_found', 404); return r.id; };
  const full = (ctx, id) => M.withReactions([M.viewById(id, ctx.snap)])[0];
  const member = (c, snap, u) => ({ user: B.userObj(u), nick: snap.nick(u.id), roles: [...snap.roleIds(u.id)].map(id => String(B.ROLE_BASE + id)), joined_at: new Date(db.get('SELECT joined_at FROM members WHERE community_id = ? AND user_id = ?', c.id, u.id).joined_at).toISOString(), deaf: false, mute: false });

  get('/gateway/bot', () => ({ url: B.gatewayUrl(), shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } }));
  get('/users/@me', (req, bot) => B.userObj(bot));
  get('/oauth2/applications/@me', (req, bot) => ({ id: String(bot.id), name: bot.username, bot: B.userObj(bot), bot_public: true }));
  get('/users/@me/guilds', (req, bot) => B.guildsOf(bot.id)
    .map(c => ({ id: String(c.id), name: c.name, icon: c.icon_url ? BOT_API.avatar : null, icon_url: c.icon_url || null, owner: false })));
  del('/users/@me/guilds/:gid', (req, bot) => { if (sys(bot)) throw err('not_allowed', 403); C.removeMember(guild(bot, req.params.gid).c, bot.id, 'left'); });
  // DMs aren't on Ember servers: they're Nookara's. A bot linked to a Nookara bot (gallery) opens them there with the same token:
  // POST https://nookara.cc/chat/api/v1/users/@me/channels and the gateway wss://nookara.cc/chat/gateway (MESSAGE_CREATE without guild_id)
  post('/users/@me/channels', (req, bot) => {
    const g = db.get('SELECT gallery_id FROM bots WHERE user_id = ?', bot.id);
    throw err('cannot_dm_bot', 403, { message: g?.gallery_id
      ? 'DMs live on Nookara, not on this server: open it with the same token at https://nookara.cc/chat/api/v1/users/@me/channels'
      : 'DMs live on Nookara. Only a bot that is also a Nookara bot (added from the bot gallery) can DM people.' });
  });
  get('/users/:uid', (req, bot) => {
    const u = /^\d{1,15}$/.test(req.params.uid) && auth().userById(Number(req.params.uid));
    if (!u || (u.id !== bot.id && sys(u))) throw err('user_not_found', 404); // (a system bot is not a user to anyone else)
    return B.userObj(u);
  });

  get('/guilds/:gid', (req, bot) => { const { c, snap } = guild(bot, req.params.gid); return B.guildObj(c, snap, false, bot); });
  get('/guilds/:gid/roles', (req, bot) => { const { c, snap } = guild(bot, req.params.gid); return snap.roles.map(r => B.roleObj(c, r)); });
  get('/guilds/:gid/channels', (req, bot) => { const { c, snap } = guild(bot, req.params.gid); return snap.visible(bot.id).map(ch => B.channelObj(ch, c, snap)); });
  get('/guilds/:gid/members/:uid', (req, bot) => {
    const { c, snap } = guild(bot, req.params.gid);
    const u = /^\d{1,15}$/.test(req.params.uid) && auth().userById(Number(req.params.uid));
    if (!u || !snap.isMember(u.id) || snap.isSystemBot(u.id)) throw err('user_not_found', 404);
    return member(c, snap, u);
  });
  get('/guilds/:gid/members', (req, bot) => {
    const { c, snap } = guild(bot, req.params.gid);
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
    return db.all('SELECT u.* FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ? ORDER BY u.id LIMIT ?', c.id, limit).map(u => member(c, snap, u));
  });

  // Add / remove a role on a member. Same rules as the web UI (communities.setMemberRole): the bot needs Manage Roles and the role
  // must sit below the bot's highest role; the default role and anyone at or above the bot cannot be touched.
  const setRole = on => (req, bot) => {
    const { c, snap } = guild(bot, req.params.gid);
    const r = /^\d+$/.test(req.params.rid) && snap.roles.find(x => !x.is_default && B.ROLE_BASE + x.id === Number(req.params.rid));
    if (!r) throw err('role_not_found', 404);
    const u = /^\d{1,15}$/.test(req.params.uid) && auth().userById(Number(req.params.uid));
    if (!u || !snap.isMember(u.id) || snap.isSystemBot(u.id)) throw err('user_not_found', 404);
    C.setMemberRole(c.sid, bot, u.principal, r.rid, on);
  };
  // nickname: '@me' (Discord's PATCH /guilds/:gid/members/@me) or someone else (Manage users, above them). Same rules as communities.setNick
  const setNick = (req, bot) => {
    const { c, snap } = guild(bot, req.params.gid);
    if (snap.isSystemBot(bot.id)) throw err('not_allowed', 403); // (it is not a member: no nickname)
    let p = '@me';
    if (req.params.uid && req.params.uid !== '@me') {
      const u = /^\d{1,15}$/.test(req.params.uid) && auth().userById(Number(req.params.uid));
      if (!u || !snap.isMember(u.id) || snap.isSystemBot(u.id)) throw err('user_not_found', 404);
      p = u.principal;
    }
    if (req.body && 'nick' in req.body) C.setNick(c.sid, bot, p, req.body.nick);
    const u = p === '@me' ? bot : auth().userByPrincipal(p);
    return member(c, C.snapOf(c), u);
  };
  patch('/guilds/:gid/members/@me', setNick);
  patch('/guilds/:gid/members/:uid', setNick);
  put('/guilds/:gid/members/:uid/roles/:rid', setRole(true));
  del('/guilds/:gid/members/:uid/roles/:rid', setRole(false));

  get('/channels/:cid', (req, bot) => { const x = channel(bot, req.params.cid); return B.channelObj(x.ch, x.c, x.snap); });
  // rename / change the topic (Manage channels in that channel; same rules and the same update as renaming it in a client)
  patch('/channels/:cid', (req, bot) => {
    const x = channel(bot, req.params.cid), body = req.body || {}, set = {};
    if (body.name !== undefined) set.name = body.name;
    if (body.topic !== undefined) set.topic = body.topic === null ? '' : body.topic;
    if (body.rate_limit_per_user !== undefined) set.slowmode = body.rate_limit_per_user;
    C.updateChannel(x.ch.cid, bot, set);
    const snap = C.snapOf(x.c);
    return B.channelObj(snap.channel(x.ch.id), x.c, snap);
  });
  post('/channels/:cid/typing', (req, bot) => {
    const { ch, c } = channel(bot, req.params.cid);
    require('../gateway').emit(c.id, { type: 'chat_typing', server: c.sid, channel: ch.cid, username: bot.username, user_id: bot.principal, typing: true });
  });
  get('/channels/:cid/messages', (req, bot) => {
    const ctx = channel(bot, req.params.cid);
    const h = M.history(ctx.ch.cid, bot, { before: req.query.before, after: req.query.after, limit: req.query.limit });
    return h.messages.map(m => B.messageObj(m, ctx.c, ctx.snap, bot)).reverse(); // newest first, like Discord
  });
  get('/channels/:cid/messages/:mid', (req, bot) => { const ctx = channel(bot, req.params.cid); if (!ctx.snap.chCan(ctx.ch, bot.id, require('../perms').P.READ_HISTORY)) throw err('missing_access', 403); return B.messageObj(full(ctx, inChannel(ctx, req.params.mid)), ctx.c, ctx.snap, bot); });
  post('/channels/:cid/messages', async (req, bot) => {
    const ctx = channel(bot, req.params.cid);
    let body = req.body || {}, files = [];
    if (/^multipart\//i.test(req.headers['content-type'] || '')) { const f = await uploads.readForm(req, { maxBytes: C.botUploadBytes(ctx.c, bot) }); body = f.fields; files = f.files; }
    if (body.payload_json != null) { try { body = JSON.parse(body.payload_json); } catch { throw err('empty_message'); } }
    const pl = POLLS.fromBot(body.poll);
    const text = B.textIn(ctx.c, ctx.snap, [body.content, pl.question].filter(Boolean).join('\n'), body.allowed_mentions); // (a poll's question is the message)
    const fl = W.withFiles(files, body.embeds, bot.id, ctx.c.id);
    const msg = await M.postMessage(bot, ctx, text, { replyTo: body.message_reference?.message_id || null, attachments: fl.atts, embeds: W.cleanEmbeds(fl.embeds), components: comps.clean(body.components), alias: body.alias, ui: U.cleanParts(body.ui, bot.pfp), poll: pl.poll, captcha: body.captcha });
    return B.messageObj(msg, ctx.c, ctx.snap);
  });
  patch('/channels/:cid/messages/:mid', async (req, bot) => {
    const ctx = channel(bot, req.params.cid);
    const body = req.body || {};
    const msg = await M.editMessage(inChannel(ctx, req.params.mid), bot, body.content === undefined ? undefined : B.textIn(ctx.c, ctx.snap, body.content, body.allowed_mentions), {
      embeds: body.embeds === undefined ? undefined : W.cleanEmbeds(body.embeds), components: body.components === undefined ? undefined : comps.clean(body.components), alias: body.alias, ui: U.cleanParts(body.ui, bot.pfp),
    });
    return B.messageObj(msg, ctx.c, ctx.snap);
  });
  del('/channels/:cid/messages/:mid', (req, bot) => { const ctx = channel(bot, req.params.cid); M.deleteMessage(inChannel(ctx, req.params.mid), bot); });
  // reactions: :emoji is the character, or name:eid for a custom one
  put('/channels/:cid/messages/:mid/reactions/:emoji/@me', (req, bot) => { const ctx = channel(bot, req.params.cid); M.react(inChannel(ctx, req.params.mid), bot, req.params.emoji, true); });
  del('/channels/:cid/messages/:mid/reactions/:emoji/@me', (req, bot) => { const ctx = channel(bot, req.params.cid); M.react(inChannel(ctx, req.params.mid), bot, req.params.emoji, false); });
  // polls: end one of mine, who picked an answer
  post('/channels/:cid/polls/:mid/expire', (req, bot) => { const ctx = channel(bot, req.params.cid), id = inChannel(ctx, req.params.mid); POLLS.end(id, bot); return B.messageObj(full(ctx, id), ctx.c, ctx.snap); });
  get('/channels/:cid/polls/:mid/answers/:aid', (req, bot) => {
    const ctx = channel(bot, req.params.cid), a = POLLS.voters(inChannel(ctx, req.params.mid), bot).answers.find(x => String(x.id) === req.params.aid);
    if (!a) throw err('unknown_answer', 404);
    return { users: a.users.map(u => B.userObj({ ...u, id: B.uidOf(u.id) })) };
  });
  // captchas (PROTOCOL §6.10): stop one of mine, who solved it
  post('/channels/:cid/captchas/:mid/end', (req, bot) => { const ctx = channel(bot, req.params.cid), id = inChannel(ctx, req.params.mid); CAPTCHA.end(id, bot); return B.messageObj(full(ctx, id), ctx.c, ctx.snap); });
  get('/channels/:cid/captchas/:mid/users', (req, bot) => {
    const ctx = channel(bot, req.params.cid);
    return { users: CAPTCHA.solvers(inChannel(ctx, req.params.mid), bot).users.map(u => ({ ...B.userObj({ ...u, id: B.uidOf(u.id) }), solved_at: new Date(u.solved_at).toISOString() })) };
  });
  require('./botcommands').register({ get, post, patch, put, del, guild, channel, app, sys });
  require('./botchannels').register({ get, post, put, del, guild, channel }); // making channels, channels a bot draws, reactors (PROTOCOL §18.13)
  put('/channels/:cid/pins/:mid', (req, bot) => { const ctx = channel(bot, req.params.cid); M.pinMessage(inChannel(ctx, req.params.mid), bot, true); });
  del('/channels/:cid/pins/:mid', (req, bot) => { const ctx = channel(bot, req.params.cid); M.pinMessage(inChannel(ctx, req.params.mid), bot, false); });
}
const auth = () => require('../auth');
const sys = u => !!(u && u.kind === 'bot' && auth().systemOf(u.principal)); // (a server's system bot, PROTOCOL §14.4)
module.exports = { register, _hits: hits };
