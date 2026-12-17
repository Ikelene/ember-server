'use strict';
// Ember's bot slash commands in originChats' app (its slash_list and slash_call, PROTOCOL §21): the chat commands a member may
// use here, in its words, and a call run the way Ember's own / menu runs one (interactions.js), as that member. The bot answers as
// it always does; map.js marks the answer with who ran what (`interaction`), and events.js passes on the private ("only you can
// see this") answers.
const { err } = require('../util');
const T = require('./map');

const K = () => require('../commands');
const I = () => require('../interactions');
const str = v => (typeof v === 'string' ? v : '');

// an Ember option type -> theirs: str, int, float, bool, enum (str + choices), user. A channel is typed as its name. Roles,
// "a person or a role" and files have no box in their app: such an option is left out, and a command that needs one is too.
const TYPE = { 3: 'str', 4: 'int', 5: 'bool', 6: 'user', 7: 'str', 10: 'float' };
const SUB = 1, GROUP = 2;

function optionOut(o) {
  const type = TYPE[o.type];
  if (!type) return null;
  const choices = Array.isArray(o.choices) && o.choices.length ? [...new Set(o.choices.map(c => str(c.name) || String(c.value)))] : null;
  return { name: o.name, description: str(o.description) || o.name, type: choices ? 'enum' : type, required: !!o.required, choices };
}

// one command as their app lists it: a subcommand is its own entry, "name-sub" (or "name-group-sub"), since their app has no subcommands
function* entries(r, bot) {
  if (r.type !== 1) return; // (only chat commands: theirs are typed, not run on a person or a message)
  const walk = function* (opts, path, description) {
    const subs = opts.filter(o => o.type === SUB || o.type === GROUP);
    if (subs.length) { for (const s of subs) yield* walk(s.options || [], [...path, s.name], str(s.description) || description); return; }
    const options = [];
    for (const o of opts) {
      const v = optionOut(o);
      if (v) options.push(v);
      else if (o.required) return; // (it can't be run from their app)
    }
    yield {
      id: r.id, path, defs: opts,
      out: { name: [r.name, ...path].join('-'), description: description || r.name, options, whitelistRoles: null, blacklistRoles: null, ephemeral: false, registeredBy: bot },
    };
  };
  yield* walk(r.options || [], [], str(r.description));
}

// everything the member may run in that channel (or anywhere, with none)
function usable(s, me, ch = null) {
  const view = K().clientView(s.c, s.snap, me, ch);
  const bots = new Map(view.bots.map(b => [b.id, T.nameOf(b)]));
  const out = [];
  for (const r of view.commands) if (bots.has(r.bot)) for (const e of entries(r, bots.get(r.bot))) out.push(e);
  return out;
}
const list = (s, me, ch) => usable(s, me, ch).map(e => e.out);

// their args -> the values Ember's / menu sends: a person by their username here, a channel by its name, a choice by its name
function valuesIn(e, args, x, s) {
  const values = {};
  for (const [name, v] of Object.entries(args && typeof args === 'object' ? args : {})) {
    const d = e.defs.find(o => o.name === name);
    if (!d || v === null || v === undefined) continue;
    if (d.choices?.length) { const c = d.choices.find(c => str(c.name) === String(v) || String(c.value) === String(v)); values[name] = c ? c.value : v; continue; }
    if (d.type === 6) { values[name] = x.member(String(v), s).principal; continue; }
    if (d.type === 7) { const ch = s.channel(String(v), x.me.id); if (!ch) throw err('channel_not_found', 404); values[name] = ch.cid; continue; }
    values[name] = v;
  }
  return values;
}

// slash_use (or slash_call): { channel, command, username?: the bot that registered it, args } -> the interaction, which the bot then answers
async function call(x, p, s) {
  const ch = x.channel(p, s), want = str(p.command).trim(), by = str(p.username).toLowerCase();
  const e = usable(s, x.me, ch).find(e => e.out.name === want && (!by || e.out.registeredBy.toLowerCase() === by));
  if (!e) throw err('unknown_command', 404);
  const r = await I().invoke(x.me, s.c.sid, { type: 2, channel: ch.cid, command: e.id, path: e.path, values: valuesIn(e, p.args, x, s) });
  return { val: String(r.id) }; // (the call's id: the bot answers it with a message_new)
}

module.exports = { list, call, usable, _test: { entries, optionOut } };
