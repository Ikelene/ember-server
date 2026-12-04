'use strict';
// A dynamic channel without a plugin: the screen who manages the server links one with, made of the same parts a plugin uses (ui.js),
// so a client needs nothing of its own for it. Its ids start with $, which a plugin's can't.
const { GAME_CMD } = require('../compat');
const config = require('../config');
const { err, now, normalizeOrigin } = require('../util');

const G = () => require('./plugins');
const GW = () => require('./gateway');
const gateway = () => require('../gateway');

const open = new Map(); // cid:userId -> { tag, code, at, user, cid, sid }: what someone typed there, and who hears when a plugin connects
const FRESH = 15 * 60e3;
const stateOf = (ch, snap, user) => {
  const k = `${ch.cid}:${user.id}`, st = open.get(k) || { tag: '', code: null, user: user.id, cid: ch.cid, sid: snap.c.sid };
  st.at = now();
  open.set(k, st);
  return st;
};
const item = p => ({ value: p.iid, title: p.name, text: [p.app.name, p.about].filter(Boolean).join(' · '), image: p.icon || undefined, pixelated: p.app.id === 'minecraft' || undefined, icon: p.app.icon, badges: [{ text: p.pairing_tag || (p.online ? 'Online' : 'Offline'), tone: p.pairing_tag ? 'neutral' : p.online ? 'success' : 'neutral' }] });

function view(ch, snap, user) {
  const st = stateOf(ch, snap, user), here = G().communityInstances(snap.c.id), url = normalizeOrigin(config.publicUrl());
  const found = GW().unclaimed({ tag: st.tag }), code = st.code && now() < st.code.expires_at ? st.code : null;
  const sure = { title: 'Use this plugin here?', text: 'It draws this channel, and sees what people do and write in it.', button: 'Use it' };
  return {
    mode: 'ui', access: 'managers', body: [
      { type: 'heading', text: 'Connect a plugin', level: 1 },
      { type: 'text', tone: 'muted', text: 'A plugin decides what this channel looks like: a chat from somewhere else, a live status, a form. Only people who can manage the server see this page.' },
      ...(here.length ? [{ type: 'card', title: 'In this server already', icon: 'plug', children: [{ type: 'list', id: '$use', items: here.map(p => item({ ...p, pairing_tag: null })), confirm: sure }] }] : []),
      { type: 'card', title: here.length ? 'Add another one' : 'Link a plugin', icon: 'plus', children: [
        { type: 'text', text: '1. Tell the plugin where this homeserver is. With Ember Link, type this in the Minecraft server console:' },
        { type: 'code', text: `${GAME_CMD} server ${url}`, copy: true },
        { type: 'text', tone: 'muted', size: 'small', text: `Any other plugin asks for the address itself: ${url}` },
        { type: 'text', text: '2. Pick it here when it shows up. The short code next to it is also in the plugin\'s own console, so you know it is yours.' },
        { type: 'list', id: '$pair', items: found.plugins.map(item), empty: st.tag ? 'Nothing connected has that code.' : 'No plugin is waiting right now. This list updates by itself.', confirm: sure },
        { type: 'form', id: '$search', children: [{ type: 'row', align: 'end', children: [
          { type: 'input', id: '$tag', label: 'Find one by its code', placeholder: 'ABC-123', value: st.tag, max_length: 12 }, { type: 'button', id: '$find', label: 'Find', icon: 'search', style: 'secondary' },
        ] }] },
        { type: 'divider' },
        { type: 'text', tone: 'muted', text: 'Or let it link itself with a code from here:' },
        ...(code ? [{ type: 'code', text: code.command, copy: true }, { type: 'time', at: code.expires_at, style: 'countdown', label: 'Works for' }] : []),
        { type: 'button', id: '$code', label: code ? 'Make a new code' : 'Make a code', icon: 'key', style: 'secondary', submit: false },
      ] },
    ],
  };
}
async function act(ch, snap, user, b) {
  const st = stateOf(ch, snap, user), hit = require('./ui').resolve(view(ch, snap, user).body, b.id, b.value, b.values), c = snap.c;
  if (hit.id === '$find') st.tag = G().normTag(hit.values.$tag).slice(0, 6);
  if (hit.id === '$code') {
    if (G().linksOf(c.id).length >= G().MAX_LINKS) throw err('too_many_plugins');
    st.code = GW().createClaim({ c, user, cid: ch.cid });
  }
  if (hit.id === '$use') { G().attach(c, hit.value, ch.cid); return { ok: true }; } // (the list has this community's own plugins only)
  if (hit.id === '$pair') { const r = GW().linkConnected(c, user, hit.value, ch.cid); return { ok: true, toast: { tone: 'success', text: `${r.plugin.name} is linked.` } }; }
  gateway().pushToUser(user.id, { type: 'dynamic_refresh', server: c.sid, channel: ch.cid });
  return { ok: true };
}
// a plugin nobody has yet came or went: whoever looks at this screen sees the list change
let timer = null;
function connectedChanged() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    for (const [k, st] of open) {
      if (now() - st.at > FRESH) { open.delete(k); continue; }
      gateway().pushToUser(st.user, { type: 'dynamic_refresh', server: st.sid, channel: st.cid });
    }
  }, 500);
  timer.unref?.();
}
module.exports = { view, act, connectedChanged };
