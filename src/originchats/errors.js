'use strict';
// Ember's error codes, in the words originChats' app shows its people. Some of its behaviour hangs on the words: "Rate limited ... N
// seconds" pauses the composer, "You are timed out" opens a pop-up, "Message not found" and "Unknown command" are only logged.
const secs = until => Math.max(1, Math.ceil((Number(until) - Date.now()) / 1000));
const FULL = 'This server is full.', NOT_HERE = "This server doesn't let originChats accounts in.", NO_JOIN = "You can't join servers here.";
const TEXT = {
  rate_limited: 'Rate limited. Try again in 5 seconds.',
  homeserver_rate_limited: e => `Rate limited. Try again in ${Math.max(1, Math.ceil(Number(e.retry_after) || 60))} seconds.`,
  upload_rate_limited: 'You are sending files too fast. Wait a moment and try again.',
  slow_down: e => (e.until ? `You are timed out for ${secs(e.until)} seconds: you were posting too fast.` : 'Rate limited. Try again in 10 seconds.'),
  timed_out: e => (e.until ? `You are timed out for ${secs(e.until)} more seconds.` : 'You are timed out.'),
  automod_blocked: "That message has a word this server doesn't allow.",
  no_send_permission: "You can't send messages in this channel.",
  channel_locked: 'This channel is locked.',
  no_attach_permission: "You can't send files here.",
  uploads_disabled: "This server doesn't take files.",
  no_reaction_permission: "You can't add reactions here.",
  no_external_emojis: "Emojis from other servers aren't allowed in this channel.",
  unknown_emoji: "Only standard emojis and this server's own can be used as reactions here.",
  too_many_reactions: 'This message has as many different reactions as it can have.',
  too_many_pins: 'This channel has as many pinned messages as it can have.',
  unknown_sticker: 'That sticker was deleted.',
  message_too_long: e => `That message is too long${e.max ? `: at most ${e.max} characters` : ''}.`,
  empty_message: 'That message is empty.',
  message_not_found: 'Message not found',
  channel_not_found: 'Channel not found',
  user_not_found: 'User not found',
  not_a_member: "You aren't in this server.",
  not_allowed: "You don't have permission to do that.",
  owner_cannot_leave: "You own this server, so you can't leave it.",
  invalid_nick: "That nickname can't be used.",
  invalid_timeout: 'A timeout lasts from 1 second to 28 days.',
  cannot_report_yourself: "You can't report yourself.",
  nothing_to_report: 'There is nothing to report.',
  file_too_large: e => `That file is too big${e.max_mb ? `: at most ${e.max_mb} MB` : ''}.`,
  file_type_not_allowed: "This server doesn't take that kind of file.",
  no_file: 'There was no file in that upload.',
  storage_full: "This server's storage is full.",
  read_only: 'This server is read-only right now.',
  invalid_session: 'Your sign-in here ran out. Reload and try again.',
  invalid_invite: "That invite doesn't work any more.",
  server_full: FULL, plan_limit: FULL, member_cap_reached: FULL,
  remote_not_allowed: NOT_HERE, homeserver_not_allowed: NOT_HERE,
  homeserver_denied: NO_JOIN, banned: NO_JOIN,
  unknown_command: 'Unknown command',
  bad_option: e => (e.option ? `Invalid value for argument '${e.option}': ${e.reason || 'not a value it takes'}` : "That command can't be run like that."),
  bot_offline: "That command's bot is offline right now.",
  bot_timeout: "That command's bot didn't answer in time.",
  provider_failed: "Rotur didn't confirm your account. Try again in a moment.",
  rotur_blocked: 'Rotur blocked this account.', rotur_parental: "This account's parental controls don't allow this.",
};
function text(e) {
  const t = TEXT[e?.code];
  return (typeof t === 'function' ? t(e.extra || {}) : t) || "That didn't work. Try again in a moment.";
}
// what joining can run into -> the reason their app knows, and what it means
const JOIN = { banned_from_server: 'banned', password_required: 'password_required', wrong_password: 'password_incorrect', invite_only: 'invite_required', invalid_invite: 'invite_invalid', not_on_allowlist: 'not_whitelisted' };
const REFUSED = {
  banned: 'You are banned from this server.', password_required: 'This server wants a password.', password_incorrect: "That isn't the server's password.", invite_required: 'This server only lets people in with an invite.',
  invite_invalid: "That invite doesn't work any more.", not_whitelisted: "Only people on this server's list can join it.",
};
module.exports = { text, JOIN, REFUSED };
