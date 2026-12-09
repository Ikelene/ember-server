'use strict';
// How Nookara accounts look on profile cards in originChats' app (PROTOCOL §21): the accent colour and the Pro profile video, from
// Nookara (GET <nookara>/ember/originchats/looks?ids=, VELORA routes/originchats.js). Their app takes both from a member's `account`
// (map.js user), the way it takes a Rotur account's: `profile_video` plays behind the card (muted, looped, when the viewer lets
// profile videos play), `theme.accent` colours the banner when there is no banner picture and the card's frame around a video.
// A list asks for whoever isn't known yet and waits a moment at most: whoever is still missing comes with the next list.
const config = require('../config');
const { canonNookara } = require('../util');

const TTL = 5 * 60000, RETRY = 60000, WAIT = 1500, BATCH = 100, MAX = 5000;
const ID = /^\d{1,20}$/, HEX = /^#[0-9a-f]{6}$/i, HTTPS = /^https:\/\/[^\s"'<>]{1,1000}$/;
const known = new Map(); // nookara id -> { at, v: { profile_video?, theme? } | null, failed }
const asking = new Map(); // nookara id -> Promise

// what Nookara said, in their app's words (nothing that isn't a colour or an https address)
function clean(d) {
  if (!d || typeof d !== 'object') return null;
  const v = {};
  if (typeof d.video === 'string' && HTTPS.test(d.video)) v.profile_video = d.video;
  if (typeof d.accent === 'string' && HEX.test(d.accent)) v.theme = { accent: d.accent.toLowerCase() };
  return Object.keys(v).length ? v : null;
}
// (old ones still count while a new answer is on its way)
const get = id => known.get(String(id))?.v || null;
const fresh = id => { const k = known.get(String(id)); return !!k && Date.now() - k.at < (k.failed || !k.v ? RETRY : TTL); };
function keep(id, v, failed = false) {
  known.delete(id);
  known.set(id, { at: Date.now(), v, failed });
  for (const k of known.keys()) { if (known.size <= MAX) break; known.delete(k); }
}

let source = async ids => {
  const r = await fetch(`${canonNookara(config.get().nookara_url)}/ember/originchats/looks?ids=${ids.join(',')}`, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`looks ${r.status}`);
  const d = await r.json();
  return d && typeof d.users === 'object' && d.users ? d.users : {};
};
function ask(ids) {
  const p = source(ids).then(users => { for (const id of ids) keep(id, clean(users[id])); }, e => {
    console.warn('[originchats] looks', e.message);
    for (const id of ids) keep(id, get(id), true); // (Nookara didn't answer: ask again in a minute, not for every list)
  }).finally(() => { for (const id of ids) if (asking.get(id) === p) asking.delete(id); });
  for (const id of ids) asking.set(id, p);
  return p;
}
// ids: Nookara ids of the people about to be listed. Resolves once they're known, or after `wait` ms, whichever comes first
function warm(ids, wait = WAIT) {
  const all = [...new Set((ids || []).filter(Boolean).map(String))].filter(id => ID.test(id));
  const want = all.filter(id => !fresh(id) && !asking.has(id));
  for (let i = 0; i < want.length; i += BATCH) ask(want.slice(i, i + BATCH));
  const pending = [...new Set(all.map(id => asking.get(id)).filter(Boolean))];
  if (!pending.length) return Promise.resolve();
  let t;
  return Promise.race([Promise.allSettled(pending), new Promise(r => { t = setTimeout(r, wait); t.unref?.(); })]).finally(() => clearTimeout(t));
}
const ofUser = u => (u && u.nookara_id ? get(u.nookara_id) : null);
const warmUsers = (users, wait) => warm((users || []).map(u => u?.nookara_id), wait);

module.exports = { get, ofUser, warm, warmUsers, clean, _test: { source: fn => { source = fn; }, reset: () => { known.clear(); asking.clear(); } } };
