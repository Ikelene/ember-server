'use strict';
// Forums (channel type `forum`, PROTOCOL §6.8). A post is a channel of its own with parent_id = its forum: messages, pins, read state,
// search and notifications work in it as in any text channel. It has no overwrites: who sees it and who writes in it is the forum's
// (Snap.owFor / canView). Posts are not in snap.channels: the channel list, limits, layout, bridges and game plugins never meet them.
const db = require('./db');
const auth = require('./auth');
const gateway = require('./gateway');
const C = require('./communities');
const { P } = require('./perms');
const { err, clean, now, limiter, randId } = require('./util');

const M = () => require('./messages');
const audit = (...a) => require('./audit').record(...a);
const PAGE = 30, MAX_POSTS = 10000, MAX_TAGS = 20, MAX_POST_TAGS = 5, NAME_MAX = 100;
const makeLimit = limiter(10, 10 * 60 * 1000); // posts per person

const json = s => { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } };
const tagsOf = forum => (Array.isArray(C.cfgOf(forum).tags) ? C.cfgOf(forum).tags : []);
// [{ id?, name, color? }] -> the same with an id each (an id that was there stays, so posts keep their tags when one is renamed)
function cleanTags(raw) {
  const out = [];
  for (const t of (Array.isArray(raw) ? raw : []).slice(0, MAX_TAGS)) {
    const name = clean(t?.name, 24);
    if (!name || out.some(x => x.name.toLowerCase() === name.toLowerCase())) continue;
    let id = String(t.id || '');
    if (!/^[a-z0-9]{1,12}$/.test(id) || out.some(x => x.id === id)) id = randId('').slice(0, 8);
    out.push({ id, name, ...(/^#[0-9a-f]{6}$/i.test(String(t.color || '')) ? { color: String(t.color).toLowerCase() } : {}) });
  }
  return out;
}
const isMod = (snap, forum, uid) => snap.chCan(forum, uid, P.MANAGE_MESSAGES) || snap.chCan(forum, uid, P.MANAGE_CHANNELS);
const canCreate = (snap, forum, uid) => snap.canView(forum, uid) && (forum.locked ? (snap.chPerms(forum, uid) & P.MANAGE_MESSAGES) !== 0 : (snap.chPerms(forum, uid) & P.SEND) !== 0);

// ---------- views ----------
// what a post's channel view has on top (communities.channelView): { forum, post }
function postFields(snap, ch) {
  const forum = snap.forumOf(ch), p = json(ch.post), u = p.by ? auth.userById(p.by) : null, tags = tagsOf(forum);
  const last = ch.last_message_id ? db.get('SELECT created_at FROM messages WHERE id = ?', ch.last_message_id)?.created_at : null;
  return {
    forum: forum?.cid,
    post: {
      by: u ? { ...auth.userView(u), ...(snap.nick(u.id) ? { display_name: snap.nick(u.id) } : {}) } : null,
      count: db.get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND system = 0', ch.id).n,
      pinned: !!p.pinned, locked: !!ch.locked, tags: (p.tags || []).map(id => tags.find(t => t.id === id)).filter(Boolean), created_at: ch.created_at, active_at: last || ch.created_at,
    },
  };
}
// the posts that come with the server: pinned ones, the newest active ones, and any with something unread for someone who wrote there
function listed(snap, me) {
  const out = [];
  for (const f of snap.channels) {
    if (f.type !== 'forum' || !snap.canView(f, me.id)) continue;
    const rows = db.all("SELECT * FROM channels WHERE parent_id = ? AND (json_extract(post, '$.pinned') = 1 OR id IN (SELECT id FROM channels WHERE parent_id = ? ORDER BY last_message_id DESC, id DESC LIMIT ?)) ORDER BY id", f.id, f.id, PAGE);
    const old = db.all(`SELECT ch.* FROM channels ch JOIN read_state rs ON rs.channel_id = ch.id AND rs.user_id = ? WHERE ch.parent_id = ? AND ch.last_message_id > rs.last_read_id
      AND EXISTS (SELECT 1 FROM messages m WHERE m.channel_id = ch.id AND m.user_id = ?) LIMIT 50`, me.id, f.id, me.id);
    for (const r of old) if (!rows.some(x => x.id === r.id)) rows.push(r);
    out.push(...rows);
  }
  return out;
}
const joined = (ch, me) => json(ch.post).by === me.id || !!db.get('SELECT 1 FROM messages WHERE channel_id = ? AND user_id = ? LIMIT 1', ch.id, me.id);
// what only this member's view has: may I make posts here, are there older ones (a forum); am I part of it (a post)
function mine(snap, ch, me, shown = []) {
  if (ch.type === 'forum') return { can_create: canCreate(snap, ch, me.id), more: db.get('SELECT COUNT(*) AS n FROM channels WHERE parent_id = ?', ch.id).n > shown.filter(x => x.parent_id === ch.id).length };
  if (ch.parent_id != null) { const f = postFields(snap, ch); return { forum: f.forum, post: { ...f.post, joined: joined(ch, me) } }; }
  return {};
}
function fullView(snap, ch, me) {
  const r = db.get('SELECT last_read_id FROM read_state WHERE user_id = ? AND channel_id = ?', me.id, ch.id)?.last_read_id;
  return { ...C.viewFor(snap, ch, me.id), ...mine(snap, ch, me), unread: r != null && Number(ch.last_message_id) > Number(r), last_read_id: String(r ?? ch.last_message_id ?? 0), mentions: 0, unread_count: 0, can_post: snap.canPost(ch, me.id) };
}

// ---------- reading ----------
function forumCtx(cid, me) {
  const ctx = C.findChannel(cid, me);
  if (ctx.ch.type !== 'forum') throw err('not_a_forum');
  return ctx;
}
// older posts: ?before=<last_message_id of the last one you have>&q=<in the title>&tag=<id>
function list(cid, me, { before, q, tag } = {}) {
  const { ch, snap } = forumCtx(cid, me);
  const where = ['parent_id = ?'], params = [ch.id];
  if (/^\d{1,15}$/.test(String(before || ''))) { where.push('last_message_id < ?'); params.push(Number(before)); }
  if (String(q || '').trim()) { where.push("name LIKE ? ESCAPE '\\'"); params.push(`%${String(q).trim().slice(0, 100).replace(/[\\%_]/g, x => '\\' + x)}%`); }
  if (/^[a-z0-9]{1,12}$/.test(String(tag || ''))) { where.push('instr(post, ?) > 0'); params.push(`"${tag}"`); }
  const rows = db.all(`SELECT * FROM channels WHERE ${where.join(' AND ')} ORDER BY last_message_id DESC, id DESC LIMIT ${PAGE + 1}`, ...params);
  return { posts: rows.slice(0, PAGE).map(r => fullView(snap, r, me)), more: rows.length > PAGE };
}

// a channel by itself: for a post that isn't in the server's list any more
function one(cid, me) { const { ch, snap } = C.findChannel(cid, me); return fullView(snap, ch, me); }

// ---------- writing ----------
const tagIds = (forum, raw) => { const have = tagsOf(forum); return [...new Set((Array.isArray(raw) ? raw : []).map(String))].filter(id => have.some(t => t.id === id)).slice(0, MAX_POST_TAGS); };
const postName = v => clean(v, NAME_MAX);
function emitPost(c, ch, created) {
  const snap = C.snapOf(c), forum = snap.forumOf(ch);
  if (forum) gateway.emit(c.id, { type: 'chat_forum_post', server: c.sid, channel: forum.cid, post: C.channelView(snap, ch), ...(created ? { created: true } : {}) });
}
async function create(cid, me, body = {}, opts = {}) {
  const { ch: forum, c, snap } = forumCtx(cid, me);
  if (!canCreate(snap, forum, me.id)) throw err(forum.locked ? 'channel_locked' : 'no_send_permission', 403);
  const name = postName(body.name);
  if (!name) throw err('name_required');
  const message = String(body.message ?? '');
  if (!message.trim() && !body.attachments?.length && !body.sticker && !opts.embeds?.length) throw err('empty_message');
  if (db.get('SELECT COUNT(*) AS n FROM channels WHERE parent_id = ?', forum.id).n >= MAX_POSTS) throw err('too_many_posts');
  if (!isMod(snap, forum, me.id) && !makeLimit.hit(me.id)) throw err('rate_limited', 429);
  require('./moderation').beforePost({ ch: forum, c, snap }, me, name); // (blocked words count in titles too)
  const post = { by: me.id, tags: tagIds(forum, body.tags) };
  const id = Number(db.run("INSERT INTO channels (cid, community_id, name, topic, category, position, locked, icon, type, config, created_at, parent_id, post) VALUES (?, ?, ?, '', '', 0, 0, 'message-circle', 'text', '{}', ?, ?, ?)",
    randId('c'), c.id, name, now(), forum.id, JSON.stringify(post)).lastInsertRowid);
  const row = db.get('SELECT * FROM channels WHERE id = ?', id);
  let message_;
  try {
    for (const m of db.all('SELECT user_id FROM members WHERE community_id = ?', c.id)) db.run('INSERT OR IGNORE INTO read_state (user_id, channel_id, last_read_id) VALUES (?, ?, 0)', m.user_id, id);
    emitPost(c, row, true); // (before its first message, so clients know the channel that message is in)
    message_ = await M().postMessage(me, { ch: row, c, snap: C.snapOf(c) }, message, { attachments: body.attachments, sticker: body.sticker, ...opts });
  } catch (e) { // (no post without its first message)
    db.run('DELETE FROM channels WHERE id = ?', id);
    gateway.emit(c.id, { type: 'chat_forum_post_delete', server: c.sid, channel: forum.cid, cid: row.cid, row: id });
    throw e;
  }
  const s2 = C.snapOf(c);
  return { cid: row.cid, channel: fullView(s2, s2.channel(id), me), message: message_ };
}
// a post a bridge made (a thread in a linked Discord forum): it has no author here, its first message is the bridged one
// the bridge posts right after. tagNames: the thread's tags by name, matched to this forum's (case aside)
function createBridged(forum, c, { name, tagNames = [] } = {}) {
  const have = tagsOf(forum), want = tagNames.map(t => String(t).toLowerCase());
  const post = { tags: have.filter(t => want.includes(t.name.toLowerCase())).map(t => t.id).slice(0, MAX_POST_TAGS), bridged: true };
  const id = Number(db.run("INSERT INTO channels (cid, community_id, name, topic, category, position, locked, icon, type, config, created_at, parent_id, post) VALUES (?, ?, ?, '', '', 0, 0, 'message-circle', 'text', '{}', ?, ?, ?)",
    randId('c'), c.id, postName(name) || 'Untitled post', now(), forum.id, JSON.stringify(post)).lastInsertRowid);
  for (const m of db.all('SELECT user_id FROM members WHERE community_id = ?', c.id)) db.run('INSERT OR IGNORE INTO read_state (user_id, channel_id, last_read_id) VALUES (?, ?, 0)', m.user_id, id);
  const row = db.get('SELECT * FROM channels WHERE id = ?', id);
  emitPost(c, row, true);
  return row;
}
// the thread changed over there: title, locked, tags (by name). Changes from a bridge never go back out (no onPostChange)
function updateBridged(postId, { name, locked, tagNames } = {}) {
  const ch = db.get('SELECT * FROM channels WHERE id = ? AND parent_id IS NOT NULL', Number(postId));
  const c = ch && db.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  const forum = ch && db.get('SELECT * FROM channels WHERE id = ?', ch.parent_id);
  if (!c || !forum) return false;
  let changed = false;
  const title = name != null ? postName(name) : '';
  if (title && title !== ch.name) { db.run('UPDATE channels SET name = ? WHERE id = ?', title, ch.id); changed = true; }
  if (locked != null && !!locked !== !!ch.locked) { db.run('UPDATE channels SET locked = ? WHERE id = ?', locked ? 1 : 0, ch.id); changed = true; }
  if (Array.isArray(tagNames)) {
    const p = json(ch.post), want = tagNames.map(t => String(t).toLowerCase());
    const tags = tagsOf(forum).filter(t => want.includes(t.name.toLowerCase())).map(t => t.id).slice(0, MAX_POST_TAGS);
    if (JSON.stringify(tags) !== JSON.stringify(p.tags || [])) { db.run('UPDATE channels SET post = ? WHERE id = ?', JSON.stringify({ ...p, tags }), ch.id); changed = true; }
  }
  if (changed) emitPost(c, db.get('SELECT * FROM channels WHERE id = ?', ch.id), false);
  return changed;
}
// onPostChange(fn): fn(post row, { c, forum }) after someone here renames / locks / retags a post (bridges mirror it)
const changeHooks = [];
const onPostChange = fn => { changeHooks.push(fn); return () => { const i = changeHooks.indexOf(fn); if (i >= 0) changeHooks.splice(i, 1); }; };
function postChanged(row, c, forum) { for (const fn of changeHooks) { try { const r = fn(row, { c, forum }); if (r?.catch) r.catch(e => console.error('[forums] onPostChange', e.message)); } catch (e) { console.error('[forums] onPostChange', e.message); } } }

// its title and tags: whoever made it or a moderator; pinned and locked: moderators (PATCH /channels/:cid lands here for a post)
function updatePost({ ch, c, snap }, me, body = {}) {
  const forum = snap.forumOf(ch), mod = isMod(snap, forum, me.id), p = json(ch.post);
  if (!mod && p.by !== me.id) throw err('not_allowed', 403);
  if (!mod && (body.pinned !== undefined || body.locked !== undefined || ch.locked)) throw err('not_allowed', 403);
  const changed = [];
  if (body.name !== undefined) {
    const name = postName(body.name);
    if (!name) throw err('name_required');
    if (name !== ch.name) { require('./moderation').beforePost({ ch, c, snap }, me, name, { edit: true }); db.run('UPDATE channels SET name = ? WHERE id = ?', name, ch.id); changed.push('name'); }
  }
  if (body.locked !== undefined && !!body.locked !== !!ch.locked) { db.run('UPDATE channels SET locked = ? WHERE id = ?', body.locked ? 1 : 0, ch.id); changed.push('locked'); }
  const next = { ...p };
  if (body.tags !== undefined) next.tags = tagIds(forum, body.tags);
  if (body.pinned !== undefined) { if (body.pinned) next.pinned = true; else delete next.pinned; }
  if (JSON.stringify(next) !== JSON.stringify(p)) { db.run('UPDATE channels SET post = ? WHERE id = ?', JSON.stringify(next), ch.id); changed.push('post'); }
  if (changed.length) {
    const row = db.get('SELECT * FROM channels WHERE id = ?', ch.id);
    emitPost(c, row, false);
    postChanged(row, c, forum);
    if (mod && p.by !== me.id) audit(c, me, 'channel_update', { target: { kind: 'channel', id: ch.cid, name: body.name ? postName(body.name) : ch.name }, details: { changed, forum: forum.name } });
  }
  const s2 = C.snapOf(c);
  return fullView(s2, s2.channel(ch.id), me);
}
function deletePost({ ch, c, snap }, me) {
  const forum = snap.forumOf(ch), p = json(ch.post);
  if (!isMod(snap, forum, me.id) && p.by !== me.id) throw err('not_allowed', 403);
  db.run('DELETE FROM channels WHERE id = ?', ch.id);
  gateway.emit(c.id, { type: 'chat_forum_post_delete', server: c.sid, channel: forum.cid, cid: ch.cid, row: ch.id });
  if (p.by !== me.id) audit(c, me, 'channel_delete', { target: { kind: 'channel', id: ch.cid, name: ch.name }, details: { type: 'post', forum: forum.name } });
}
// Discord's forum / thread fields for bots
function botFields(ch) {
  if (ch.type === 'forum') return { available_tags: tagsOf(ch).map(t => ({ id: t.id, name: t.name })) };
  if (ch.parent_id == null) return {};
  const p = json(ch.post);
  return { owner_id: p.by ? String(p.by) : null, applied_tags: p.tags || [], thread_metadata: { archived: false, locked: !!ch.locked, auto_archive_duration: 10080, archive_timestamp: new Date(ch.created_at).toISOString() } };
}

module.exports = { tagsOf, cleanTags, postFields, listed, mine, list, one, create, createBridged, updateBridged, onPostChange, updatePost, deletePost, botFields, canCreate, isMod, _makeLimit: makeLimit };
