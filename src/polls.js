'use strict';
// Polls (PROTOCOL §6.9). The message's text is the question, so everything that only knows text (notifications, search, bridges, older
// clients) still makes sense; messages.poll holds the answers, poll_votes who picked what. messages.poll_ends is set while it has
// an end coming, and cleared once it is over.
const db = require('./db');
const gateway = require('./gateway');
const { P } = require('./perms');
const { err, limiter } = require('./util');

const M = () => require('./messages');
const MAX = { answers: 10, answer: 80, question: 300 };
const MIN = 60000, SHORTEST = 5, LONGEST = 31 * 24 * 60; // minutes
const voteLimit = limiter(20, 10000);
const VOTERS_MAX = 1000;
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const seen = s => s.replace(/<a?:[\w~]{1,32}:[A-Za-z0-9_-]{1,40}>/g, '*').length; // a custom emoji counts as one character
const bad = message => err('invalid_poll', 400, { message });
const line = v => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

// what someone sends: { answers: ["Yes", …] or [{ text }, …], multiple?, anonymous?, duration? (minutes, null = until somebody ends it) }
function clean(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || !Array.isArray(raw.answers)) throw bad('poll.answers must be a list');
  const answers = raw.answers.map(a => line(a && typeof a === 'object' ? a.text : a));
  if (answers.length < 2 || answers.length > MAX.answers) throw bad(`a poll has 2 to ${MAX.answers} answers`);
  if (answers.some(a => !a || seen(a) > MAX.answer || a.length > 400)) throw bad(`an answer has 1 to ${MAX.answer} characters`);
  if (new Set(answers.map(a => a.toLowerCase())).size !== answers.length) throw bad('two answers are the same');
  const mins = raw.duration === undefined ? 24 * 60 : raw.duration === null ? null : Math.round(Number(raw.duration));
  if (mins !== null && !(mins >= SHORTEST && mins <= LONGEST)) throw bad(`poll.duration is ${SHORTEST} to ${LONGEST} minutes, or null`);
  return { answers: answers.map((text, i) => ({ id: i + 1, text })), multiple: raw.multiple === true, anonymous: raw.anonymous === true, ends_at: mins === null ? null : Date.now() + mins * MIN, closed_at: null };
}
const spoken = (body, poll) => (poll ? [body, ...poll.answers.map(a => a.text)].join('\n') : body); // (AutoMod reads the answers too)

// a message row -> what everyone sees. `mine` (my own answers) is added by forViewer
function view(r) {
  const p = json(r.poll, null);
  if (!p) return undefined;
  const n = new Map(db.all('SELECT answer, COUNT(*) AS n FROM poll_votes WHERE message_id = ? GROUP BY answer', r.id).map(x => [x.answer, x.n]));
  return { ...p, answers: p.answers.map(a => ({ ...a, votes: n.get(a.id) || 0 })), voters: db.get('SELECT COUNT(DISTINCT user_id) AS n FROM poll_votes WHERE message_id = ?', r.id).n };
}
const mineOf = (id, uid) => db.all('SELECT answer FROM poll_votes WHERE message_id = ? AND user_id = ? ORDER BY answer', Number(id), uid).map(x => x.answer);
function forViewer(msgs, me) { for (const m of msgs) if (m.poll) m.poll.mine = mineOf(m.id, me.id); return require('./captcha').forViewer(msgs, me); } // (and captchas: did I solve it)
const hasVotes = id => !!db.get('SELECT 1 FROM poll_votes WHERE message_id = ? LIMIT 1', id);

function pollCtx(id, me) {
  const x = M().messageCtx(id, me), poll = json(x.r.poll, null);
  if (!poll) throw err('not_a_poll', 400);
  return { ...x, poll };
}
const event = (x, extra) => ({ type: 'chat_poll', server: x.c.sid, channel: x.ch.cid, id: String(x.r.id), poll: view(db.get('SELECT id, poll FROM messages WHERE id = ?', x.r.id)), ...extra });

// answers = the ids picked, all of them ([] takes the vote back)
function vote(id, me, answers) {
  const x = pollCtx(id, me), { r, c, poll } = x;
  if (poll.closed_at || (poll.ends_at && poll.ends_at <= Date.now())) throw err('poll_closed', 409);
  const until = require('./moderation').timeoutUntil(c, me.id);
  if (until) throw err('timed_out', 403, { until });
  if (!voteLimit.hit(me.id)) throw err('rate_limited', 429);
  const picked = [...new Set((Array.isArray(answers) ? answers : []).map(Number))].sort((a, b) => a - b);
  if (picked.some(a => !poll.answers.some(y => y.id === a))) throw err('unknown_answer', 400);
  if (!poll.multiple && picked.length > 1) throw err('one_answer', 400);
  const had = mineOf(r.id, me.id), added = picked.filter(a => !had.includes(a)), removed = had.filter(a => !picked.includes(a));
  if (added.length || removed.length) {
    db.tx(() => {
      for (const a of removed) db.run('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ? AND answer = ?', r.id, me.id, a);
      for (const a of added) db.run('INSERT INTO poll_votes (message_id, user_id, answer, created_at) VALUES (?, ?, ?, ?)', r.id, me.id, a, Date.now());
    });
    const ev = event(x);
    gateway.emit(c.id, poll.anonymous ? ev : { ...ev, user_id: me.principal, username: me.username, added, removed });
    gateway.pushToUser(me.id, { ...ev, poll: { ...ev.poll, mine: picked } }); // (my other devices)
  }
  return { poll: { ...view(r), mine: picked } };
}
// who picked what: { answers: [{ id, count, users }] }
function voters(id, me) {
  const { r, snap, poll } = pollCtx(id, me);
  if (poll.anonymous) throw err('poll_anonymous', 403);
  const rows = db.all('SELECT v.answer, u.* FROM poll_votes v JOIN users u ON u.id = v.user_id WHERE v.message_id = ? ORDER BY v.created_at, v.rowid', r.id);
  return { answers: poll.answers.map(a => { const l = rows.filter(v => v.answer === a.id); return { id: a.id, count: l.length, users: l.slice(0, VOTERS_MAX).map(u => M().personView(u, snap)) }; }) };
}

// ---------- over ----------
function result(p) {
  const top = Math.max(...p.answers.map(a => a.votes)), won = p.answers.filter(a => a.votes === top);
  if (!top) return 'The poll ended without any votes.';
  const of = `${top} of ${p.voters} ${p.voters === 1 ? 'vote' : 'votes'}`;
  return won.length === 1 ? `The poll ended: ${won[0].text} won with ${of}.` : `The poll ended in a tie: ${won.map(a => a.text).join(', ')} (${of} each).`;
}
function close(x) {
  const poll = { ...x.poll, closed_at: Date.now() };
  if (!db.run('UPDATE messages SET poll = ?, poll_ends = NULL WHERE id = ? AND poll IS NOT NULL', JSON.stringify(poll), x.r.id).changes) return;
  const ev = event(x, { ended: true });
  gateway.emit(x.c.id, ev);
  try { M().systemMessage(x, result(ev.poll), { sysKind: 'poll', replyTo: x.r.id }); } catch (e) { if (e.status !== 403) throw e; } // (a read-only homeserver)
}
function end(id, me) {
  const x = pollCtx(id, me);
  if (Number(x.r.user_id) !== Number(me.id) && !x.snap.chCan(x.ch, me.id, P.MANAGE_MESSAGES)) throw err('not_allowed', 403);
  if (!x.poll.closed_at) close(x);
  return { poll: { ...view(db.get('SELECT id, poll FROM messages WHERE id = ?', x.r.id)), mine: mineOf(x.r.id, me.id) } };
}
function sweep() {
  for (const r of db.all('SELECT * FROM messages WHERE poll_ends IS NOT NULL AND poll_ends <= ? ORDER BY poll_ends LIMIT 100', Date.now())) {
    try { close({ r, poll: json(r.poll, {}), ...M().ctxOf(db.get('SELECT * FROM channels WHERE id = ?', r.channel_id)) }); }
    catch (e) { console.error('[polls]', e.message); db.run('UPDATE messages SET poll_ends = NULL WHERE id = ?', r.id); }
  }
}
let timer = null;
function start() { clearInterval(timer); timer = setInterval(() => { try { sweep(); } catch (e) { console.error('[polls]', e.message); } }, 5000); timer.unref(); }
function stop() { clearInterval(timer); timer = null; }

// ---------- elsewhere ----------
// as text, for where a poll can only be read (bridges)
const plain = m => (m?.poll ? `${m.body || ''}\n${m.poll.answers.map(a => `${a.id}. ${a.text}`).join('\n')}\n(a poll, voting is in Ember)` : m?.body);
// Discord's poll <-> ours
function fromBot(p) {
  if (p === undefined || p === null) return { poll: undefined, question: '' };
  const media = x => [x?.emoji?.id ? `<:${line(x.emoji.name) || 'e'}:${line(x.emoji.id)}>` : line(x?.emoji?.name), line(x?.text)].filter(Boolean).join(' ');
  return {
    question: media(p.question).slice(0, MAX.question),
    poll: { answers: Array.isArray(p.answers) ? p.answers.map(a => media(a?.poll_media ?? a)) : p.answers, multiple: p.allow_multiselect === true, anonymous: p.anonymous === true, duration: p.duration === undefined ? undefined : p.duration === null ? null : Number(p.duration) * 60 },
  };
}
const toBot = (p, question) => ({
  question: { text: question }, answers: p.answers.map(a => ({ answer_id: a.id, poll_media: { text: a.text } })), allow_multiselect: p.multiple, layout_type: 1, anonymous: p.anonymous,
  expiry: p.ends_at ? new Date(p.ends_at).toISOString() : null, results: { is_finalized: !!p.closed_at, answer_counts: p.answers.map(a => ({ id: a.id, count: a.votes, me_voted: false })) },
});
// export and import: the answers with who picked them, by account
const exported = r => ({ ...json(r.poll, {}), votes: db.all('SELECT v.answer, u.principal FROM poll_votes v JOIN users u ON u.id = v.user_id WHERE v.message_id = ? ORDER BY v.created_at, v.rowid', r.id).map(v => [v.principal, v.answer]) });
function imported(id, raw, resolve) {
  let p;
  try { p = clean({ ...raw, duration: null }); } catch { return; }
  const at = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  Object.assign(p, { ends_at: at(raw.ends_at), closed_at: at(raw.closed_at) });
  if (p.ends_at && !p.closed_at && p.ends_at <= Date.now()) p.closed_at = p.ends_at; // (it ran out on the way: no message about it)
  db.run('UPDATE messages SET poll = ?, poll_ends = ? WHERE id = ?', JSON.stringify(p), p.closed_at ? null : p.ends_at, id);
  for (const v of Array.isArray(raw.votes) ? raw.votes.slice(0, 50000) : []) {
    const u = Array.isArray(v) && p.answers.some(a => a.id === v[1]) ? resolve(v[0]) : null;
    if (u) db.run('INSERT OR IGNORE INTO poll_votes (message_id, user_id, answer, created_at) VALUES (?, ?, ?, ?)', id, u.id, v[1], Date.now());
  }
}

module.exports = { MAX, clean, spoken, view, forViewer, hasVotes, vote, voters, end, sweep, start, stop, plain, fromBot, toBot, exported, imported };
