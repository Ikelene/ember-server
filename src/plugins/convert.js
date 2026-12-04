'use strict';
// Dynamic channels from what came before them (db.js v41, exports). No database in here: the migration runs it.
// channels.config of a dynamic channel = { plugin: iid | null, app: { id, name, icon } | null, access, mode, readonly?, placeholder?, state }
// (state = whatever the plugin wants to remember about the channel; the rest is what its view says, kept here for permission checks)
const MINECRAFT = { id: 'minecraft', name: 'Minecraft', icon: 'pickaxe' };
const EVENTS = ['join', 'leave', 'death', 'advancement', 'switch', 'server'];

// the config of an old `game` channel (Ember Link before 0.3) -> a dynamic channel with the same settings as the plugin's state
function fromGame(cfg) {
  cfg = cfg && typeof cfg === 'object' ? cfg : {};
  const purpose = ['info', 'console', 'chat'].includes(cfg.purpose) ? cfg.purpose : null;
  return {
    plugin: cfg.instance ? String(cfg.instance) : null, app: MINECRAFT,
    access: purpose === 'info' || purpose === 'chat' ? 'everyone' : 'managers', mode: purpose === 'chat' ? 'chat' : 'ui',
    state: {
      purpose, address: String(cfg.address || '').slice(0, 120), show_players: cfg.show_players !== false, show_server_tag: cfg.show_server_tag !== false,
      events: Object.fromEntries(EVENTS.map(k => [k, cfg.events?.[k] !== false])),
    },
  };
}
// an export's dynamic channel: what its plugin kept, with no plugin (links belong to the homeserver they were made on)
function importConfig(cfg) {
  const state = cfg?.state && typeof cfg.state === 'object' && JSON.stringify(cfg.state).length <= 16384 ? cfg.state : {};
  const a = cfg?.app;
  return { plugin: null, app: a && /^[a-z0-9-]{1,20}$/.test(String(a.id)) ? { id: String(a.id), name: String(a.name || a.id).slice(0, 40), icon: String(a.icon || 'plug').slice(0, 30) } : null, access: 'managers', mode: 'ui', state };
}
// a plugin's message from an export: checked again, and its buttons lead nowhere (no plugin)
function importApp(raw) {
  try {
    const U = require('./ui');
    if (raw.bot === true) return JSON.stringify({ bot: true, ui: U.cleanMessageExtras({ ui: raw.ui }).ui }); // (a bot's: it works again once the bot is there)
    return JSON.stringify({ id: /^[a-z0-9-]{1,20}$/.test(String(raw.id)) ? String(raw.id) : 'plugin', name: U.str(raw.name || 'Plugin', 40), ...U.cleanMessageExtras(raw) });
  } catch { return null; }
}
module.exports = { MINECRAFT, EVENTS, fromGame, importConfig, importApp };
