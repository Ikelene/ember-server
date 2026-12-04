'use strict';
// The profile card of someone in a server here, for originChats' app (PROTOCOL §21): GET <address>/profile/<users id>/<mark>, the `profile`
// of everyone who isn't a Rotur account. Their app takes display_name, pfp, banner, bio, pronouns and created from it.
// The mark is only in what members are sent, so nobody outside can go through the people of a closed server by number.
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const auth = require('../auth');
const { canonNookara } = require('../util');
const T = require('./map');

const SECRET = crypto.randomBytes(32); // (a restart makes new ones, and every app connects again then)
const mark = id => crypto.createHmac('sha256', SECRET).update(String(id)).digest('base64url').slice(0, 22);
const path = u => `/profile/${u.id}/${mark(u.id)}`;
function userAt(p) {
  const m = /^\/profile\/(\d{1,15})\/([\w-]{22})$/.exec(p);
  return m && crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(mark(m[1]))) ? auth.userById(Number(m[1])) : null;
}

// a Nookara account's public profile (VELORA routes/originchats.js: friends-only ones are a name and a picture there)
const seen = new Map(); // nookara id -> { at, v: Promise }
function nookara(id) {
  const t = Date.now(), hit = seen.get(id);
  if (hit && t - hit.at < 60000) return hit.v;
  for (const [k, x] of seen) { if (t - x.at < 60000 && seen.size < 2000) break; seen.delete(k); }
  const v = fetch(`${canonNookara(config.get().nookara_url)}/ember/originchats/users/${id}`, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } })
    .then(r => (r.ok ? r.json() : null)).then(d => (d && typeof d === 'object' ? d : null)).catch(() => null);
  seen.delete(id); seen.set(id, { at: t, v });
  v.then(d => { if (!d && seen.get(id)?.v === v) seen.delete(id); }); // (it didn't answer: the next one asks again)
  return v;
}

// what they set on this server goes over what they have everywhere
async function of(c, u, place) {
  const far = u.nookara_id ? await nookara(String(u.nookara_id)) : null;
  const snap = require('../communities').snapOf(c), here = require('../communities').memberView(snap, u).profile || {}, s = new T.Space(snap);
  const bot = u.kind === 'bot' ? db.get('SELECT description FROM bots WHERE user_id = ?', u.id) : null;
  const text = v => (typeof v === 'string' ? v : ''), created = Number(far?.created || (u.kind === 'remote' || u.nookara_id ? 0 : u.created_at)) || 0;
  return {
    id: T.idOf(u.principal), username: T.nameOf(u), display_name: text(far?.display_name) || u.display_name || u.username,
    pfp: T.http(here.pfp) || T.http(far?.pfp) || T.http(u.pfp) || undefined, banner: T.http(here.banner) || T.http(far?.banner) || undefined,
    bio: s.textOut(text(here.bio) || text(far?.bio) || text(bot?.description), place), pronouns: text(here.pronouns) || text(far?.pronouns), ...(created > 0 ? { created } : {}),
  };
}
module.exports = { path, userAt, of };
