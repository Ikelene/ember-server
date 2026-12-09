'use strict';
// Server tags on Nookara (PROTOCOL §6.11, §12.14), instance side.
//   PUT  relayPath('/server-tags')        { servers: [{ sid, tag, name, ... }] }: every server with a tag, `tag: null` for one that
//                                          lost it (or is gone). Debounced on changes, and every 6 hours anyway. Nookara answers
//                                          { servers: [{ sid, revoked, wearers: [nookara ids] }] }: revoked = staff took the
//                                          server's tags away; wearers = who shows it, checked here against the members.
//   POST relayPath('/server-tags/wear')   { sid, user_id }: a member asked to show the tag (routes/chat.js POST /servers/:sid/tag/wear)
//   POST relayPath('/server-tags/left')   { sid, user_ids }: they are not members any more, the tag comes off their profile
const { relayPath } = require('../compat');
const db = require('../db');
const config = require('../config');
const { emberBase, err } = require('../util');
const T = require('../server-tags');
const client = require('./client');

const CHECK_MS = 60 * 1000, FORCE_MS = 6 * 3600 * 1000, MAX_SERVERS = 200;
let DEBOUNCE_MS = 3000;
let tick = null, soon = null, busy = false, lastError = null;

const abs = u => { try { return u ? new URL(u, config.publicUrl()).href : null; } catch { return null; } };
const C = () => require('../communities');
const tagged = () => db.all("SELECT * FROM communities WHERE kind = 'server' AND tag IS NOT NULL ORDER BY id");
const last = () => { try { return JSON.parse(db.metaGet('nookara_tags') || 'null'); } catch { return null; } };

// what the tag's card on Nookara shows. The invite only when anyone may come in anyway (listed on Discover, or open joining):
// a server that is invite-only doesn't hand its invite to everyone who clicks a tag
function entry(c) {
  const cfg = config.get(), origin = cfg.public_url, open = c.join_policy === 'open';
  return {
    sid: c.sid, tag: T.activeTag(c), name: c.name, description: c.description || '', icon_url: abs(c.icon_url), banner_url: abs(c.banner_url),
    member_count: C().memberCount(c.id), listed: !!c.listed, joins_open: open, slug: c.slug || null, address: C().addressOf(c) || null,
    invite_url: c.listed || open ? `${emberBase(cfg.nookara_url)}#/i/${encodeURIComponent(origin)}/invite/${c.invite_code}` : null,
    tags: Array.isArray(cfg.tags) ? cfg.tags.slice(0, 8) : [], // (the homeserver's own categories, as Discover has them)
  };
}
function payload() {
  const list = tagged().slice(0, MAX_SERVERS).map(entry);
  const now = new Set(list.map(x => x.sid));
  for (const sid of last()?.sids || []) if (!now.has(sid)) list.push({ sid, tag: null }); // gone or untagged: Nookara drops it
  return list;
}

async function push(force = false) {
  if (busy || !client.registered()) return null;
  const servers = payload(), fp = JSON.stringify(servers), prev = last();
  if (!servers.length) return null;
  if (!force && prev?.fp === fp && Date.now() - prev.at < FORCE_MS) return null;
  busy = true;
  try {
    let out;
    try { out = await client.call('PUT', relayPath('/server-tags'), { servers }); } catch (e) {
      if (e.status === 404) { lastError = 'not_supported'; return null; } // a Nookara without server tags yet
      throw e;
    }
    db.metaSet('nookara_tags', JSON.stringify({ fp, at: Date.now(), sids: servers.filter(x => x.name !== undefined).map(x => x.sid) }));
    await apply(out);
    lastError = null;
    return out;
  } catch (e) { lastError = e.code || e.message; return null; } finally { busy = false; }
}
// Nookara's answer: who staff took tags from, and who wears each tag (anyone who isn't a member any more gets it taken off)
async function apply(out) {
  const rows = Array.isArray(out?.servers) ? out.servers : [];
  for (const r of rows) {
    const c = typeof r?.sid === 'string' ? db.get("SELECT * FROM communities WHERE sid = ? AND kind = 'server'", r.sid) : null;
    if (!c) continue;
    const revoked = r.revoked ? 1 : 0;
    if (Number(c.tag_revoked || 0) !== revoked) {
      db.run('UPDATE communities SET tag_revoked = ? WHERE id = ?', revoked, c.id);
      c.tag_revoked = revoked;
      try { const snap = C().snapOf(c); require('../gateway').emit(c.id, { type: 'chat_server_update', server: C().serverView(c, snap, null) }); } catch { /* no gateway (tests) */ }
    }
    const wearers = Array.isArray(r.wearers) ? r.wearers.map(String).filter(x => /^[1-9]\d{0,19}$/.test(x)) : [];
    if (!wearers.length) continue;
    const gone = wearers.filter(id => !isMemberByNookaraId(c, id));
    if (gone.length) await client.call('POST', relayPath('/server-tags/left'), { sid: c.sid, user_ids: gone }).catch(() => {});
  }
}
function isMemberByNookaraId(c, nookaraId) {
  const u = db.get("SELECT id FROM users WHERE nookara_id = ? AND kind <> 'remote' ORDER BY id LIMIT 1", String(nookaraId));
  return !!u && C().snapOf(c).isMember(u.id);
}

// a member asks to show the tag. -> Nookara's answer ({ server_tag }), or throws
async function wear(c, user) {
  const snap = C().snapOf(c);
  if (!snap.isMember(user.id)) throw err('not_a_member', 403);
  if (!user.nookara_id) throw err('nookara_account_needed', 400); // (the tag goes on a Nookara profile)
  if (!T.activeTag(c)) throw err(c.tag_revoked ? 'tag_revoked' : 'no_tag', c.tag_revoked ? 403 : 404);
  if (!client.registered()) throw err('not_registered', 503);
  if (last()?.sids?.includes(c.sid) !== true || last()?.fp !== JSON.stringify(payload())) await push(true); // (Nookara must know the tag first)
  return client.call('POST', relayPath('/server-tags/wear'), { sid: c.sid, user_id: String(user.nookara_id) });
}
// left / kicked / banned: off their profile (batched; the next push catches anything lost)
let leftQueue = new Map(), leftTimer = null;
function left(c, user) {
  if (!user?.nookara_id || !c?.sid) return;
  if (!leftQueue.has(c.sid)) leftQueue.set(c.sid, new Set());
  leftQueue.get(c.sid).add(String(user.nookara_id));
  if (!leftTimer) { leftTimer = setTimeout(flushLeft, 1000); leftTimer.unref?.(); }
}
async function flushLeft() {
  const q = leftQueue; leftQueue = new Map(); leftTimer = null;
  if (!client.registered()) return;
  for (const [sid, ids] of q) await client.call('POST', relayPath('/server-tags/left'), { sid, user_ids: [...ids].slice(0, 500) }).catch(() => {});
}

function poke() { clearTimeout(soon); soon = setTimeout(() => { push().catch(() => {}); }, DEBOUNCE_MS); soon.unref?.(); }
const onRegistered = () => poke();
function start() {
  tick = setInterval(() => { push().catch(() => {}); }, CHECK_MS); tick.unref?.();
  config.events.on('change', poke);
  client.events.on('registered', onRegistered);
}
function stop() {
  clearInterval(tick); clearTimeout(soon); clearTimeout(leftTimer); tick = soon = leftTimer = null; leftQueue = new Map();
  config.events.off('change', poke); client.events.off('registered', onRegistered);
}
const status = () => ({ pushed_at: last()?.at || null, servers: last()?.sids?.length || 0, last_error: lastError });
module.exports = { start, stop, push, poke, payload, entry, apply, wear, left, flushLeft, status, _setDebounce: ms => { DEBOUNCE_MS = ms; } };
