'use strict';
// What a `source` picker lists (PROTOCOL §18.4): the roles, channels or members of the community a view or message belongs to.
// provider(snap, uid) gives the function ui.fillSources wants. uid = the person it is built for (they only get channels they can see),
// null = a message everyone sees (only channels nobody is kept out of), { all: true } = checking what came back (anything that exists).
const db = require('../db');

const LIMIT = 100;
function botOnly(c) { // roles only bots hold are theirs, not something to pick for a person
  return new Set(db.all("SELECT mr.role_id FROM member_roles mr JOIN users u ON u.id = mr.user_id WHERE mr.community_id = ? GROUP BY mr.role_id HAVING SUM(u.kind != 'bot') = 0", c.id).map(r => r.role_id));
}
function provider(snap, uid, { all = false } = {}) {
  let bots = null;
  const channels = type => snap.channels.filter(ch => ch.type === type && ch.parent_id == null && (all || (uid == null ? open(snap, ch) : snap.canView(ch, uid))))
    .sort((a, b) => (a.position - b.position) || (a.id - b.id)).slice(0, all ? 1000 : LIMIT)
    .map(ch => ({ value: ch.cid, label: ch.name, group: ch.category || undefined }));
  return (source, node) => {
    if (source === 'roles') {
      bots ||= botOnly(snap.c);
      return snap.roles.filter(r => node?.include_everyone === true || (!r.is_default && !bots.has(r.id))).slice(0, all ? 1000 : LIMIT)
        .map(r => ({ value: r.rid, label: r.is_default ? '@everyone' : r.name, color: r.color || undefined }));
    }
    if (source === 'channels') return channels('text');
    if (source === 'voice_channels') return channels('voice');
    if (source === 'members') {
      return db.all("SELECT u.id, u.principal, u.username, u.display_name FROM users u JOIN members m ON m.user_id = u.id WHERE m.community_id = ? AND u.kind != 'bot' ORDER BY m.joined_at, u.id LIMIT ?", snap.c.id, all ? 5000 : LIMIT)
        .map(u => ({ value: u.principal, label: snap.nick(u.id) || u.display_name || u.username }));
    }
    return [];
  };
}
// nobody is kept out of it by an overwrite
const open = (snap, ch) => { const o = snap.owFor(ch); return !o?.roles.size && !o?.members.size; };

module.exports = { provider, LIMIT };
