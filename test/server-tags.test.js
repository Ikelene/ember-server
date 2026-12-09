'use strict';
// Server tags (server-tags.js, relay/servertags.js, PROTOCOL §6.11): what a tag may be, that it needs an icon and Manage server,
// that only members with a Nookara account may wear it, that leaving takes it off, and that Nookara's answer (staff revoked the
// tags, people who wear it but aren't members any more) is acted on.
const test = require('node:test');
const assert = require('node:assert');
const { tmpDir } = require('./helpers');

const T = require('../src/server-tags');

test('tag letters: 1-6 letters / digits, capitals, at least one letter', () => {
  assert.equal(T.cleanTag('abc'), 'ABC');
  assert.equal(T.cleanTag(' nk2 '), 'NK2');
  assert.equal(T.cleanTag('ABCDEF'), 'ABCDEF');
  assert.equal(T.cleanTag(''), null);
  assert.equal(T.cleanTag(null), null);
  for (const bad of ['ABCDEFG', 'a b', 'ab-c', '1234', 'ÄBC', '<b>', 12]) assert.throws(() => T.cleanTag(bad), e => e.code === 'invalid_tag', String(bad));
});

test('active tag: a server with an icon, not revoked; never a DM', () => {
  assert.equal(T.activeTag({ kind: 'server', tag: 'NK', icon_url: '/i.png' }), 'NK');
  assert.equal(T.activeTag({ kind: 'server', tag: 'NK', icon_url: null }), null);
  assert.equal(T.activeTag({ kind: 'server', tag: 'NK', icon_url: '/i.png', tag_revoked: 1 }), null);
  assert.equal(T.activeTag({ kind: 'dm', tag: 'NK', icon_url: '/i.png' }), null);
  assert.deepEqual(T.viewOf({ kind: 'server', tag: 'NK', icon_url: null }), { tag: 'NK', tag_active: false, tag_inactive: 'no_icon' });
  assert.throws(() => T.checkSet({ kind: 'server', icon_url: null }, 'NK'), e => e.code === 'tag_needs_icon');
  assert.equal(T.checkSet({ kind: 'server', icon_url: null }, 'NK', { iconAfter: '/new.png' }), 'NK'); // (icon in the same PATCH)
  assert.throws(() => T.checkSet({ kind: 'server', icon_url: '/i.png', tag_revoked: 1 }, 'NK'), e => e.code === 'tag_revoked');
  assert.throws(() => T.checkSet({ kind: 'dm', icon_url: '/i.png' }, 'NK'), e => e.code === 'tag_not_allowed');
  assert.equal(T.checkSet({ kind: 'server', icon_url: null, tag_revoked: 1 }, ''), null); // (clearing is always fine)
});

test('setting, wearing, leaving, and what Nookara answers', async () => {
  const config = require('../src/config'), db = require('../src/db');
  config.init({ dataDir: tmpDir(), port: 4998 });
  db.open();
  const auth = require('../src/auth'), C = require('../src/communities'), client = require('../src/relay/client');
  const R = require('../src/relay/servertags');
  const owner = auth.upsertNookaraUser({ id: 101, username: 'owner' });
  auth.setOwner(owner.id);
  const fan = auth.upsertNookaraUser({ id: 102, username: 'fan' });
  const other = auth.upsertNookaraUser({ id: 103, username: 'other' });
  const c0 = C.createCommunity(owner, { name: 'Tagged', join_policy: 'open' }, { trusted: true });
  C.addMember(C.findCommunity(c0.sid), fan.id, { quiet: true, announce: false });

  // Manage server + an icon
  assert.throws(() => C.updateServer(c0.sid, fan, { tag: 'nk' }), e => e.code === 'not_allowed');
  assert.throws(() => C.updateServer(c0.sid, owner, { tag: 'nk' }), e => e.code === 'tag_needs_icon');
  assert.throws(() => C.updateServer(c0.sid, owner, { tag: 'way too long', icon_url: '/uploads/i.png' }), e => e.code === 'invalid_tag');
  let v = C.updateServer(c0.sid, owner, { tag: 'nk', icon_url: '/uploads/i.png' });
  assert.equal(v.tag, 'NK'); assert.equal(v.tag_active, true);

  // the push: every tagged server, its card, the invite only because joining is open
  const sent = [];
  let answer = () => ({ servers: [] });
  client.registered = () => true;
  client.call = async (m, p, body) => { sent.push({ m, p, body }); return p.endsWith('/server-tags') ? answer(body) : p.endsWith('/wear') ? { server_tag: { sid: body.sid } } : { ok: true }; };
  config.get = (orig => () => ({ ...orig(), public_url: 'https://chat.example', nookara_url: 'https://nookara.example', tags: ['games'] }))(config.get);
  await R.push(true);
  const put = sent.find(x => x.p.endsWith('/server-tags'));
  assert.ok(put);
  const e = put.body.servers.find(s => s.sid === c0.sid);
  assert.equal(e.tag, 'NK'); assert.equal(e.joins_open, true); assert.match(e.invite_url, /invite\//); assert.equal(e.member_count, 2); assert.deepEqual(e.tags, ['games']);

  // wearing: members with a Nookara account only
  const c = C.findCommunity(c0.sid);
  assert.deepEqual(await R.wear(c, fan), { server_tag: { sid: c0.sid } });
  assert.equal(sent.at(-1).body.user_id, '102');
  await assert.rejects(R.wear(c, other), e2 => e2.code === 'not_a_member');
  await assert.rejects(R.wear(c, { ...fan, nookara_id: null }), e2 => e2.code === 'nookara_account_needed');

  // leaving takes it off
  sent.length = 0;
  C.leaveServer(c0.sid, fan);
  await R.flushLeft();
  const left = sent.find(x => x.p.endsWith('/server-tags/left'));
  assert.deepEqual(left.body, { sid: c0.sid, user_ids: ['102'] });

  // Nookara says: revoked, and 102 + 101 wear it. 102 isn't a member any more -> left; 101 is -> nothing
  sent.length = 0;
  answer = body => ({ servers: body.servers.map(s => ({ sid: s.sid, revoked: true, wearers: ['101', '102'] })) });
  C.updateServer(c0.sid, owner, { description: 'changed' }); // (a change, so the push isn't skipped)
  await R.push(true);
  assert.deepEqual(sent.find(x => x.p.endsWith('/left')).body, { sid: c0.sid, user_ids: ['102'] });
  const after = C.findCommunity(c0.sid);
  assert.equal(after.tag_revoked, 1);
  assert.equal(T.activeTag(after), null);
  assert.throws(() => C.updateServer(c0.sid, owner, { tag: 'NEW' }), e2 => e2.code === 'tag_revoked');
  await assert.rejects(R.wear(after, owner), e2 => e2.code === 'tag_revoked');
  // the revoked server goes as tag: null, so Nookara stops showing it everywhere
  sent.length = 0;
  await R.push(true);
  assert.equal(sent.find(x => x.p.endsWith('/server-tags')).body.servers.find(s => s.sid === c0.sid).tag, null);

  // removing the tag: the next push still names the server, with tag: null
  answer = () => ({ servers: [{ sid: c0.sid, revoked: false }] });
  await R.push(true);
  C.updateServer(c0.sid, owner, { tag: '' });
  sent.length = 0;
  await R.push(true);
  assert.deepEqual(sent.find(x => x.p.endsWith('/server-tags')).body.servers, [{ sid: c0.sid, tag: null }]);
  R.stop();
  db.close();
});
