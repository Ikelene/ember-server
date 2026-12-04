'use strict';
// Ember Link before 0.3 (a Minecraft server or proxy on /game-gateway, protocol 1). It knows nothing of views: it sends chat, events,
// its status and console lines, and gets told what to send. Its chat channels keep working, with the settings they had (the
// channel's state, convert.js); the ones a newer Ember Link draws say so until it is updated.
const plainText = (v, n) => G().plainText(v, n);
const { EVENTS } = require('./convert');
const { limiter } = require('../util');

const G = () => require('./plugins');
const M = () => require('../messages');
const GW = () => require('./gateway');

const chatsOf = iid => G().channelsOf(iid).filter(ch => G().cfgOf(ch).state?.purpose === 'chat');
const PLATFORMS = ['paper', 'spigot', 'fabric', 'velocity', 'forge'];
// what it says about itself -> columns
function about(d) {
  const motd = G().cleanSegments(d.motd);
  return {
    platform: PLATFORMS.includes(d.platform) ? d.platform : 'paper', app: null, name: '', about: plainText([d.software, d.mc_version].filter(Boolean).join(' '), 200), mod_version: plainText(d.mod_version, 20),
    listing: d.listing === 'private' ? 'private' : 'public', motd: JSON.stringify(motd), software: plainText(d.software, 80), mc_version: plainText(d.mc_version, 40), public_address: plainText(d.public_address, 120),
  };
}
// what it should send: chat when a channel shows it, never the console
function flags(s) {
  const chat = chatsOf(s.iid), f = { relay: { chat: chat.length > 0, events: chat.some(ch => EVENTS.some(k => G().cfgOf(ch).state.events?.[k] !== false)) }, console_stream: false };
  s.flags = JSON.stringify(f);
  return f;
}
function pushConfig(s, frame) { const old = s.flags, f = flags(s); if (s.flags !== old) frame(s.sock, 'config', f); }

const ZW = '\u200b';
const mcText = (t, n = 512) => String(t ?? '').replace(/§[0-9a-fk-orx]/gi, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, n).replace(/<@&/g, `<${ZW}@&`).replace(/@/g, `@${ZW}`);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function headOf(d, size = 64) {
  if (d._head) return d._head; // this instance's own render of the skin the game sent (skins.js)
  const name = plainText(d.name, 32).replace(/^\./, '');
  const uuid = String(d.uuid || '').toLowerCase();
  const byName = d.bedrock === true || uuid.startsWith('00000000-0000-0000-') || (UUID_RE.test(uuid) && uuid[14] === '3') || !UUID_RE.test(uuid);
  return `https://mc-heads.net/avatar/${byName ? encodeURIComponent(name || 'MHF_Steve') : uuid}/${size}`;
}
const EVENT_KIND = { join: 'join', leave: 'leave', death: 'death', advancement: 'advancement', switch: 'switch', server_start: 'server', server_stop: 'server', backend_up: 'server', backend_down: 'server' };
const SYS_KIND = { join: 'mc_join', leave: 'mc_leave', death: 'mc_death', advancement: 'mc_adv', switch: 'mc_switch', server_start: 'mc_start', server_stop: 'mc_stop', backend_up: 'mc_start', backend_down: 'mc_stop' };
const mdSafe = t => String(t).replace(/[*_~|`\\[\]]/g, m => '\\' + m);
function eventBody(kind, d) {
  const name = plainText(d.name, 32);
  if (kind === 'join') return 'joined the game';
  if (kind === 'leave') return 'left the game';
  if (kind === 'death') { const t = plainText(d.text, 512) || 'died'; return name && t.startsWith(name + ' ') ? t.slice(name.length + 1) : t; }
  if (kind === 'advancement') {
    const a = d.advancement || {};
    const title = mdSafe(plainText(a.title, 120) || plainText(a.id, 120) || 'an advancement');
    if (a.frame === 'challenge') return `has completed the challenge **${title}**`;
    if (a.frame === 'goal') return `has reached the goal **${title}**`;
    return `has made the advancement **${title}**`;
  }
  if (kind === 'switch') return `moved from ${plainText(d.from, 40) || 'another server'} to ${plainText(d.server, 40) || 'another server'}`;
  if (kind === 'server_start') return 'Server started';
  if (kind === 'server_stop') return 'Server stopped';
  if (kind === 'backend_up') return `${plainText(d.server, 40) || 'A server'} is back online`;
  if (kind === 'backend_down') return `${plainText(d.server, 40) || 'A server'} went offline`;
  return null;
}
// op 'chat' / 'event': posted into every chat channel that uses this server
function post(iid, op, d) {
  const inst = G().instanceRow(iid);
  if (!inst) return;
  const key = op === 'event' ? EVENT_KIND[String(d.kind || '')] : null, body = op === 'chat' ? mcText(d.text).trim() : key && eventBody(String(d.kind), d);
  if (!body) return;
  for (const ch of chatsOf(iid)) {
    const st = G().cfgOf(ch).state;
    if (key && st.events?.[key] === false) continue;
    const who = key === 'server' ? { name: G().nameOf(inst), avatar: inst.icon_url || null } : { name: plainText(d.display, 80) || plainText(d.name, 32) || 'Player', avatar: headOf(d) };
    const from = st.show_server_tag !== false && d.server && key !== 'server' ? plainText(d.server, 40) || null : null;
    try { M().postBridged(ch, { platform: 'minecraft', ...who, body, from, sysKind: key ? SYS_KIND[d.kind] : undefined }); } catch (e) { console.error('[plugins] minecraft', e.message); }
  }
}
const skipNote = limiter(1, 60000);
function handle(s, op, d, { hit, frame, live }) {
  if (op === 'status') { // its MOTD is its name
    const motd = G().cleanSegments(d.motd);
    if (motd.length && JSON.stringify(motd) !== s.inst.motd) { s.inst.motd = JSON.stringify(motd); require('../db').run('UPDATE game_instances SET motd = ? WHERE iid = ?', s.inst.motd, s.iid); }
    return;
  }
  if (op === 'chat' || op === 'event') {
    if (!G().linkOfIid(s.iid)) return;
    if (op === 'event' && d.kind === 'server_stop') live.stopped = true;
    if (!hit(`post:${s.iid}`, 20, 10000)) {
      if (skipNote.hit(s.iid)) for (const ch of chatsOf(s.iid)) { try { M().systemMessage(M().ctxOf(ch), 'Some Minecraft messages were skipped (too many at once).', { sysKind: 'mc_skip' }); } catch { /* gone */ } }
      return;
    }
    // the skin it sent becomes this instance's own head image; an older one doesn't send it: ask Mojang by UUID
    delete d._head;
    const SK = require('./skins');
    s.postQ = s.postQ.then(async () => {
      const url = typeof d.skin === 'string' ? d.skin : !d.bedrock && /^[0-9a-f-]{36}$/i.test(String(d.uuid || '')) ? await SK.skinOfUuid(d.uuid) : null;
      if (url) d._head = await SK.headFor(url).catch(() => null) || undefined;
      post(s.iid, op, d);
    }).catch(e => console.error('[plugins] minecraft', e.message));
    return;
  }
  if (!op.startsWith('console.')) frame(s.sock, 'error', { code: 'bad_op', message: `Unknown op ${op.slice(0, 30)}`, fatal: false });
}
// Ember -> the game
function onPost(iid, msg, ctx) {
  if (msg.bridge === 'minecraft' || G().cfgOf(ctx.ch).state?.purpose !== 'chat') return;
  const segments = G().toSegments(msg, ctx.snap), a = msg.author || {};
  if (!segments.length) return;
  GW().send(iid, 'chat', {
    id: String(msg.id), channel: ctx.ch.name, segments,
    author: { username: plainText(a.display_name || a.username, 80) || 'Ember', color: G().authorColor(ctx.snap, msg), bot: !!a.bot, webhook: !!a.webhook, bridge: a.bridge || undefined },
    reply: msg.reply ? { author: plainText(msg.reply.author?.username, 80) || 'Ember', text: plainText(msg.reply.body, 80) } : null,
  });
}
module.exports = { about, flags, pushConfig, handle, onPost, headOf, eventBody };
