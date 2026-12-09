'use strict';
// Server tags (PROTOCOL §6.11). A server (not a DM, not the homeserver itself) picks 1 to 6 letters or digits, shown in capitals.
// Its members with a Nookara account can wear it on their Nookara profile: the server's icon + the letters. Setting it needs
// Manage server and a server icon. Nookara staff can take a server's tags away (tag_revoked): it can't have or set one then.
//
// The homeserver vouches for who may wear it: Ember asks here (POST /servers/:sid/tag/wear), this checks the membership and tells
// Nookara (relay/servertags.js). Leaving, a kick or a ban takes it off again, and every push checks the people Nookara says wear it.
const { err } = require('./util');

const TAG_MAX = 6;
const TAG_RE = /^[A-Z0-9]{1,6}$/;
// '' / null = no tag. -> 'ABC' | null, or throws invalid_tag
function cleanTag(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw err('invalid_tag');
  const t = raw.trim().toUpperCase();
  if (!t) return null;
  // at least one letter: a tag of digits only reads as a number
  if (!TAG_RE.test(t) || !/[A-Z]/.test(t)) throw err('invalid_tag');
  return t;
}
// the tag a server shows right now: a server's, with an icon, not taken away by Nookara. null = none
const activeTag = c => (c && (c.kind || 'server') === 'server' && c.tag && c.icon_url && !c.tag_revoked ? c.tag : null);
// why a server with a tag set doesn't show it: 'revoked' / 'no_icon' / null
const inactiveReason = c => (!c?.tag ? null : c.tag_revoked ? 'revoked' : !c.icon_url ? 'no_icon' : null);
// the fields serverView carries
const viewOf = c => ({ tag: c.tag || null, tag_active: !!activeTag(c), ...(c.tag_revoked ? { tag_revoked: true } : {}), ...(inactiveReason(c) ? { tag_inactive: inactiveReason(c) } : {}) });

// checks a PATCH's `tag` against the server as it will be (icon_url from the same PATCH counts). -> the value to store
function checkSet(c, raw, { iconAfter } = {}) {
  const tag = cleanTag(raw);
  if (tag === null) return null;
  if ((c.kind || 'server') !== 'server') throw err('tag_not_allowed', 400);
  if (c.tag_revoked) throw err('tag_revoked', 403);
  if (!(iconAfter === undefined ? c.icon_url : iconAfter)) throw err('tag_needs_icon', 400);
  return tag;
}

module.exports = { TAG_MAX, TAG_RE, cleanTag, activeTag, inactiveReason, viewOf, checkSet };
