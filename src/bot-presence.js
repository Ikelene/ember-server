'use strict';
// READY connections only. Reads are immediate; community notifications settle for 2 s.
const HEARTBEAT_TIMEOUT = 41250 * 2.5;
const CUSTOM_MAX = 128, EMOJI_MAX = 32;
// a bot's custom status, from IDENTIFY `presence` or op 3: `{ custom_status: { text, emoji_name } }` (Fluxer's shape) or
// `{ activities: [{ type: 4, state, emoji: { name } }] }` (Discord's). -> "🎀 ikelene.net", null = cleared, undefined = not said
function customOf(d) {
  if (!d || typeof d !== 'object') return undefined;
  let text, emoji;
  if ('custom_status' in d) {
    const c = d.custom_status;
    if (c == null) return null;
    if (typeof c === 'string') text = c;
    else if (typeof c === 'object') { text = c.text; emoji = c.emoji_name ?? c.emoji?.name; }
  } else if (Array.isArray(d.activities)) {
    const a = d.activities.find(x => x && Number(x.type) === 4);
    if (!a) return null;
    text = a.state ?? (a.name !== 'Custom Status' ? a.name : ''); emoji = a.emoji?.name;
  } else return undefined;
  const clean = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const t = clean(text, CUSTOM_MAX), e = clean(emoji, EMOJI_MAX);
  if (e && /^[\w:<>]+$/.test(e)) return t || null; // (a custom emoji id or name: there are no bot-side custom emojis here, so text only)
  const out = [e, t].filter(Boolean).join(' ').slice(0, CUSTOM_MAX + EMOJI_MAX + 1);
  return out || null;
}
class BotPresence {
  constructor(notify, debounce = 2000) {
    this.connections = new Map();
    this.pending = new Map();
    this.published = new Set();
    this.notify = notify;
    this.debounce = debounce;
    this.custom = new Map(); // bot id -> its custom status text (kept while it's connected)
    this.customTimers = new Map();
  }
  status(id) { return this.connections.has(Number(id)) ? 'online' : 'offline'; }
  // the custom status shown for it: only while it's online
  customStatus(id) { return this.connections.has(Number(id)) ? this.custom.get(Number(id)) || null : null; }
  // from IDENTIFY / op 3; a change while online tells its communities (settled like online / offline)
  setCustom(id, d) {
    id = Number(id);
    const next = customOf(d);
    if (next === undefined || (this.custom.get(id) || null) === next) return false;
    if (next) this.custom.set(id, next); else this.custom.delete(id);
    if (!this.connections.has(id) || this.pending.has(id)) return true; // (the online notice that's coming carries it)
    clearTimeout(this.customTimers.get(id));
    const timer = setTimeout(() => { this.customTimers.delete(id); if (this.connections.has(id)) this.notify(id, 'online'); }, this.debounce);
    timer.unref();
    this.customTimers.set(id, timer);
    return true;
  }
  changed(id) {
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    const online = this.connections.has(id);
    if (online === this.published.has(id)) return;
    const timer = setTimeout(() => {
      this.pending.delete(id);
      if (online) this.published.add(id); else this.published.delete(id);
      this.notify(id, online ? 'online' : 'offline');
    }, this.debounce);
    timer.unref();
    this.pending.set(id, timer);
  }
  add(g) {
    const id = Number(g.botId);
    const wasOnline = this.connections.has(id);
    if (!wasOnline) this.connections.set(id, new Set());
    this.connections.get(id).add(g);
    if (!wasOnline) this.changed(id);
  }
  remove(g) {
    const id = Number(g.botId), set = this.connections.get(id);
    if (!set?.delete(g)) return;
    if (!set.size) { this.connections.delete(id); this.custom.delete(id); clearTimeout(this.customTimers.get(id)); this.customTimers.delete(id); this.changed(id); }
  }
  sweep(time = Date.now()) {
    for (const set of [...this.connections.values()]) for (const g of [...set]) {
      if (g.ws.readyState !== 1 || time - g.last > HEARTBEAT_TIMEOUT) {
        this.remove(g);
        g.dispose();
        g.ws.close(4009, 'heartbeat timeout');
        setTimeout(() => g.ws.terminate(), 500).unref();
      }
    }
  }
  clear() {
    for (const timer of [...this.pending.values(), ...this.customTimers.values()]) clearTimeout(timer);
    this.pending.clear();
    this.customTimers.clear();
    this.custom.clear();
    this.connections.clear();
    this.published.clear();
  }
}
const presence = new BotPresence((id, status) => {
  const db = require('./db');
  if (!db.raw()) return;
  const u = require('./auth').userById(id);
  if (!u) return;
  for (const c of db.all('SELECT c.* FROM communities c JOIN members m ON m.community_id = c.id WHERE m.user_id = ?', id)) {
    require('./gateway').emit(c.id, { type: 'chat_presence', server: c.sid, user_id: u.principal, username: u.username, presence: status, ...(status === 'online' && presence.customStatus(id) ? { custom_status: presence.customStatus(id) } : {}) });
  }
});
module.exports = { BotPresence, HEARTBEAT_TIMEOUT, presence, customOf };
