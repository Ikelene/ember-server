'use strict';
// Channels a bot draws (PROTOCOL §18.13): a dynamic channel whose "plugin" is a bot account. It is made over the bot REST API
// (routes/botchannels.js), the bot sets its view with REST, and what people press arrives as an INTERACTION_CREATE (type 3, data.ui).
// The channel config is { plugin: "b:3", bot: 3, app, access, mode, state }: plugins.js treats the principal as the plugin id.
const auth = require('../auth');
const db = require('../db');
const { err } = require('../util');

const G = () => require('./plugins');
const I = () => require('../interactions');
const B = () => require('../bots');

const MAX_PER_BOT = 25; // dynamic channels one bot may have in one server

// what a dynamic channel made by this bot starts as
const config = bot => ({ plugin: bot.principal, bot: bot.id, app: { id: 'bot', name: bot.username, icon: 'bot', version: '' }, access: 'everyone', mode: 'ui', state: {} });

// a bot's own channel by row id (cid is also fine), no visibility rules: the bot that draws it can always reach it
function owned(bot, ref) {
  const row = /^\d{1,15}$/.test(String(ref)) ? db.get('SELECT * FROM channels WHERE id = ?', Number(ref)) : db.get('SELECT * FROM channels WHERE cid = ?', String(ref));
  if (!row) throw err('channel_not_found', 404);
  if (row.type !== 'dynamic' || G().cfgOf(row).bot !== bot.id) throw err('not_allowed', 403);
  const c = db.get('SELECT * FROM communities WHERE id = ?', row.community_id), C = require('../communities'), snap = C.snapOf(c);
  if (!snap.isMember(bot.id)) throw err('not_a_member', 403);
  return { ch: row, c, snap };
}
const countOf = (bot, communityId) => db.all("SELECT config FROM channels WHERE community_id = ? AND type = 'dynamic' AND config LIKE ?", communityId, `%"plugin":"${bot.principal}"%`).length;

// what someone opening the channel gets (GET /dynamic/channels/:cid)
function open(ch, snap, user) {
  const P = G(), cfg = P.cfgOf(ch), bot = auth.userById(cfg.bot), manager = P.isManager(snap, user.id), U = require('./ui');
  const v = P.viewRow(ch), mine = P.personalOf(ch, user.id);
  let view = v ? U.viewFor(v.view, manager) : null;
  if (!view && cfg.mode === 'chat') view = { mode: 'chat', access: cfg.access };
  if (!view) view = { mode: 'ui', access: 'everyone', body: [{ type: 'notice', tone: 'neutral', title: `Waiting for ${bot?.display_name || bot?.username || 'the bot'}`, text: 'The bot has not drawn this channel yet.' }] };
  return {
    view, rev: v?.rev || 0, personal: mine ? { view: mine.view, rev: mine.rev } : null,
    plugin: { iid: cfg.plugin, name: bot?.display_name || bot?.username || 'Bot', icon: bot?.pfp || null, app: cfg.app || null },
    online: !!bot && B().isOnline(bot.id), last_seen: null, logs: {},
  };
}

// someone pressed something: the bot hears it as an interaction, and answers it. -> what plugins.send reads
async function action(snap, ch, user, d) {
  const bot = auth.userById(G().cfgOf(ch).bot);
  if (!bot || !snap.isMember(bot.id)) return { error: 'offline' };
  return I().runChannelUi(user, snap.c, snap, ch, bot, { id: d.id, value: d.value, values: d.values }, { personal: !!d.personal });
}

module.exports = { config, owned, open, action, MAX_PER_BOT, countOf };
