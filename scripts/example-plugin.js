#!/usr/bin/env node
'use strict';
// An Ember plugin in one file (PROTOCOL §18). Node 22+, no dependencies.
//   node example-plugin.js --url http://localhost:4100 --key example-plugin.pem
// Make a Dynamic channel in Ember, pick this plugin when it shows up, and it draws a setup page there. What you choose turns the
// channel into a status page, a page with every part there is, or a chat, for everyone who has it open and without a reload.
//
// As a library: const { EmberPlugin } = require('./example-plugin')
const crypto = require('crypto');
const fs = require('fs');
const { EventEmitter } = require('events');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// who a key is: its id, and the code people compare it by (it's in the plugin's console and in Ember's list)
function identity(spki) {
  const h = crypto.createHash('sha256').update(spki).digest(), n = h.readUInt32BE(8) >>> 2;
  let t = '';
  for (let i = 5; i >= 0; i--) t += CROCKFORD[(n >>> (i * 5)) & 31];
  return { iid: 'g' + h.toString('hex').slice(0, 16), tag: `${t.slice(0, 3)}-${t.slice(3)}` };
}
// the plugin's key: from a PEM file (made on the first start). Keep the file: a new key is a new plugin
function keypair(file) {
  let priv;
  if (file && fs.existsSync(file)) priv = crypto.createPrivateKey(fs.readFileSync(file));
  else {
    priv = crypto.generateKeyPairSync('ed25519').privateKey;
    if (file) fs.writeFileSync(file, priv.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  }
  const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return { priv, spki, ...identity(spki) };
}
const gatewayUrl = u => { const x = new URL(u); x.protocol = x.protocol.replace('http', 'ws'); if (!x.pathname.endsWith('/plugin-gateway')) x.pathname = x.pathname.replace(/\/$/, '') + '/plugin-gateway'; x.search = '?v=2'; return x.href; };

// o: { url, app: { id, name, icon, version }, name, about, keyFile?, icon? (a PNG Buffer), listing? ('private': only found by its code), reconnect? }
// events: ready(d), channel(ch) (a channel to draw: at the start, and when one is picked), detached(cid), message(m), messageEdit(m),
//   messageDelete(m), linked(d), unlinked(d), problem(e), closed({ code, reason }), frame(op, d)
// onAction(a): someone pressed something. Return { toast?, errors?, view?, reset?, ok? } (or nothing)
class EmberPlugin extends EventEmitter {
  constructor(o) {
    super();
    this.o = { reconnect: true, ...o };
    Object.assign(this, { key: keypair(o.keyFile), channels: new Map(), calls: new Map(), nextId: 0, wait: 1000, onAction: o.onAction || (() => {}) });
    this.iid = this.key.iid; this.tag = this.key.tag;
  }
  // resolves when the homeserver let it in; later drops reconnect by themselves
  connect() {
    return new Promise((resolve, reject) => {
      const sock = this.sock = new WebSocket(gatewayUrl(this.o.url));
      sock.onmessage = ev => { try { this._frame(JSON.parse(ev.data), resolve); } catch (e) { this.emit('problem', e); } };
      sock.onerror = () => {};
      sock.onclose = ev => {
        clearInterval(this.beat);
        this.isReady = false;
        for (const c of this.calls.values()) c.reject(new Error('closed'));
        this.calls.clear();
        this.emit('closed', { code: ev.code, reason: ev.reason });
        reject(Object.assign(new Error(`closed ${ev.code} ${ev.reason}`), { code: ev.code }));
        // 4003 bad key, 4004 banned, 4006 replaced, 4007 version, 4009 bad app: trying again changes nothing
        if (this.o.reconnect && !this.stopped && ![4003, 4004, 4006, 4007, 4009].includes(ev.code)) { setTimeout(() => { if (!this.stopped) this.connect().catch(() => {}); }, this.wait); this.wait = Math.min(this.wait * 2, 60000); }
      };
    });
  }
  _frame({ op, d = {}, id }, ready) {
    this.emit('frame', op, d);
    if (id !== undefined && this.calls.has(id)) {
      const c = this.calls.get(id);
      this.calls.delete(id);
      if (op === 'error') c.reject(Object.assign(new Error(d.message), { code: d.code, path: d.path })); else c.resolve(d);
      return;
    }
    if (op === 'hello') {
      const sig = crypto.sign(null, Buffer.from(`bonfire-gw-v1|${d.nonce}|${this.iid}`), this.key.priv).toString('base64');
      const { app, name, about, listing, icon } = this.o;
      this.send('identify', { v: 2, key: this.key.spki.toString('base64'), sig, app, name, about, listing, icon_sha256: icon ? crypto.createHash('sha256').update(icon).digest('hex') : undefined });
      this.every = d.heartbeat_ms;
    } else if (op === 'ready') {
      this.isReady = true; this.wait = 1000; this.linked = d.linked;
      this.beat = setInterval(() => this.send('heartbeat', {}), this.every);
      if (d.icon_needed) this.send('icon', { png: this.o.icon.toString('base64') });
      this.channels = new Map(d.channels.map(c => [c.cid, c]));
      ready(d);
      this.emit('ready', d);
      for (const c of this.channels.values()) this.emit('channel', c);
    } else if (op === 'channel.attached') { this.channels.set(d.cid, d); this.emit('channel', d); }
    else if (op === 'channel.updated') Object.assign(this.channels.get(d.cid) || {}, { name: d.name, topic: d.topic });
    else if (op === 'channel.detached') { this.channels.delete(d.channel); this.emit('detached', d.channel); }
    else if (op === 'action') this._action(d);
    else if (op === 'message') this.emit('message', d);
    else if (op === 'message.edit') this.emit('messageEdit', d);
    else if (op === 'message.delete') this.emit('messageDelete', d);
    else if (op === 'linked') { this.linked = d; this.emit('linked', d); }
    else if (op === 'unlinked') { this.linked = null; this.emit('unlinked', d); }
    else if (op === 'error') this.emit('problem', Object.assign(new Error(d.message), d));
  }
  async _action(a) {
    let r;
    try { r = (await this.onAction({ ...a, channel: this.channels.get(a.channel) || { cid: a.channel } })) || {}; }
    catch (e) { this.emit('problem', e); r = { ok: false, toast: 'Something went wrong in the plugin.' }; }
    this.send('action.result', { req: a.req, ok: !r.errors, ...r });
  }
  send(op, d, id) { if (this.sock?.readyState !== 1) return false; this.sock.send(JSON.stringify(id === undefined ? { op, d } : { op, d, id })); return true; }
  // a frame that gets an answer
  call(op, d) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => { this.calls.set(id, { resolve, reject }); if (!this.send(op, d, id)) { this.calls.delete(id); reject(new Error('not connected')); } });
  }
  // draw a channel (for one person: user = their id, view null takes it away again)
  show(cid, view, user) { return this.call('view.set', { channel: cid, view, user }); }
  // what to remember about a channel (kept on the homeserver, at most 8 KB)
  remember(cid, state) { const c = this.channels.get(cid); if (c) c.state = state; return this.call('channel.state', { channel: cid, state }); }
  // { author: { name, avatar, color, badges }, text, style, icon, tone, reply_to, ui } -> { id }
  say(cid, message) { return this.call('message.send', { ...message, channel: cid }); }
  editMessage(id, patch) { return this.call('message.edit', { ...patch, id }); }
  deleteMessage(id) { return this.call('message.delete', { id }); }
  log(id, lines) { return this.send('log.append', { id, lines: lines.map(l => (typeof l === 'string' ? { text: l } : l)) }); }
  link(code) { const id = ++this.nextId; return new Promise((resolve, reject) => { this.calls.set(id, { resolve, reject }); this.send('link', { code }, id); }); }
  close() { this.stopped = true; this.send('offline', {}); try { this.sock.close(1000); } catch { /* gone */ } }
}
module.exports = { EmberPlugin, keypair, identity };

// ---------------------------------------------------------------- the example itself
const started = Date.now();
const votes = { tea: 3, coffee: 5 };
const setupView = (s = {}) => ({
  mode: 'ui', access: 'managers', title: 'Example plugin', body: [
    { type: 'heading', text: 'Set this channel up', level: 1 },
    { type: 'text', tone: 'muted', text: 'This page is drawn by the plugin. Only people who can manage the server see it.' },
    { type: 'form', id: 'setup', children: [
      { type: 'radio', id: 'kind', label: 'What should it show?', required: true, value: s.kind, options: [
        { value: 'status', label: 'A status page', hint: 'Numbers, a list, a little vote' }, { value: 'parts', label: 'Every part there is', hint: 'To try them out' }, { value: 'chat', label: 'A chat', hint: 'The plugin answers in it' }] },
      { type: 'input', id: 'greeting', label: 'Greeting', placeholder: 'Hello there!', value: s.greeting, max_length: 60 },
      { type: 'button', id: 'save', label: 'Save', style: 'primary', icon: 'check' },
    ] },
  ],
});
const VIEWS = {
  status: s => ({
    mode: 'ui', settings: true, title: 'Status', body: [
      { type: 'card', title: s.greeting || 'Example server', subtitle: 'example.net', icon: 'server', badges: [{ text: 'Online', tone: 'success' }], children: [
        { type: 'code', text: 'play.example.net' },
        { type: 'fields', items: [{ label: 'Votes', value: String(votes.tea + votes.coffee), icon: 'users' }, { label: 'Version', value: [{ text: '1.', color: '#ffaa00', b: true }, { text: '0' }] }] },
        { type: 'time', at: started, style: 'duration', label: 'Up for', icon: 'clock' },
      ] },
      { type: 'heading', text: 'Tea or coffee?' },
      ...Object.entries(votes).map(([k, v]) => ({ type: 'progress', label: k, value: v, max: votes.tea + votes.coffee, tone: 'accent' })),
      { type: 'row', children: [{ type: 'button', id: 'vote.tea', label: 'Tea', icon: 'coffee' }, { type: 'button', id: 'vote.coffee', label: 'Coffee', icon: 'coffee', style: 'primary' }, { type: 'button', label: 'Website', url: 'https://example.net', style: 'link' }] },
      { type: 'button', id: 'reset', only: 'managers', label: 'Reset the votes', style: 'danger', icon: 'trash-2', confirm: { title: 'Reset the votes?', text: 'Everyone starts again from nothing.', button: 'Reset' } },
    ],
  }),
  parts: () => ({
    mode: 'ui', settings: true, title: 'Every part', body: [
      { type: 'notice', tone: 'warning', title: 'Notice', text: 'This is only an example.' },
      { type: 'grid', columns: 2, children: [
        { type: 'card', title: 'Text', children: [{ type: 'text', text: [{ text: 'bold ', b: true }, { text: 'red ', color: '#ff5555' }, { text: 'code', code: true }, { text: ' and a ' }, { text: 'link', link: 'https://example.net' }] }, { type: 'text', size: 'small', tone: 'muted', text: 'small and quiet' }, { type: 'row', children: ['neutral', 'accent', 'success', 'warning', 'danger'].map(t => ({ type: 'badge', text: t, tone: t })) }] },
        { type: 'card', title: 'List', children: [{ type: 'list', id: 'pick', items: [{ value: 'a', title: 'Apple', text: 'Press it', icon: 'star' }, { value: 'b', title: 'Banana', badges: ['new'], icon: 'heart' }] }] },
      ] },
      { type: 'form', id: 'all', children: [
        { type: 'input', id: 'name', label: 'Name', required: true, min_length: 2, max_length: 20 }, { type: 'input', id: 'bio', label: 'About you', multiline: true, max_length: 200 },
        { type: 'number', id: 'age', label: 'Number', min: 1, max: 99 }, { type: 'slider', id: 'loud', label: 'Slider', min: 0, max: 10, value: 4 }, { type: 'toggle', id: 'on', label: 'Toggle', hint: 'On or off', value: true },
        { type: 'select', id: 'colour', label: 'Select', placeholder: 'Pick one', options: ['red', 'green', 'blue'] }, { type: 'checkboxes', id: 'days', label: 'Checkboxes', options: ['mon', 'tue', 'wed'], max: 2 },
        { type: 'button', id: 'send', label: 'Send', style: 'primary', icon: 'send' },
      ] },
      { type: 'divider' }, { type: 'log', id: 'events', empty: 'Nothing happened yet' },
    ],
  }),
  chat: s => ({
    mode: 'chat', settings: true, placeholder: 'Say something to the plugin', notice: { tone: 'accent', text: s.greeting || 'The plugin answers here' },
    header: [{ type: 'row', justify: 'between', children: [{ type: 'badge', text: 'Connected', tone: 'success', icon: 'wifi' }, { type: 'button', id: 'wave', label: 'Wave', icon: 'sparkles' }] }],
  }),
};
function main() {
  const opt = k => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const p = new EmberPlugin({ url: opt('url') || 'http://localhost:4100', keyFile: opt('key') || 'example-plugin.pem', app: { id: 'example', name: 'Example', icon: 'puzzle', version: '1.0' }, name: 'Example plugin', about: 'Shows what a plugin can do' });
  const draw = ch => p.show(ch.cid, VIEWS[ch.state.kind] ? VIEWS[ch.state.kind](ch.state) : setupView()).catch(e => console.error('view', e.path || '', e.message));
  const all = kind => { for (const ch of p.channels.values()) if (ch.state.kind === kind) draw(ch); };
  const bot = { name: 'Example', color: '#7cc4ff', badges: [{ text: 'PLUGIN', tone: 'accent' }] };
  p.on('ready', d => console.log(`connected. The code next to it in Ember: ${p.tag}`, d.linked ? `(linked to ${d.linked.server_name})` : ''));
  p.on('channel', draw);
  p.on('problem', e => console.error('problem', e.path || '', e.message));
  p.on('closed', c => console.log('closed', c.code, c.reason));
  p.on('message', m => p.say(m.channel, { author: bot, text: `${m.author.display_name} said "${m.text.slice(0, 100)}"`, reply_to: m.id, ui: [{ type: 'row', children: [{ type: 'button', id: 'like', label: 'Nice', icon: 'thumbs-up' }] }] }));
  p.onAction = async a => {
    const { channel: ch, id, values: v, user } = a;
    p.log('events', [{ label: 'INFO', tone: 'muted', text: `${user.username} used ${id} ${JSON.stringify(v)}` }]);
    if (id === '$settings') return { view: { ...setupView(ch.state), title: 'Settings' } }; // a page for this person only, over the channel
    if (id === 'save') { await p.remember(ch.cid, { kind: v.kind, greeting: v.greeting }); await draw(p.channels.get(ch.cid)); return { view: null, toast: 'Saved' }; }
    if (id.startsWith('vote.')) { votes[id.slice(5)]++; all('status'); return { toast: 'Thanks!' }; }
    if (id === 'reset') { votes.tea = votes.coffee = 0; all('status'); return {}; }
    if (id === 'send') return v.name.toLowerCase() === 'admin' ? { errors: { name: 'That name is taken.' } } : { toast: `Got it, ${v.name}`, reset: true };
    if (id === 'pick') return { toast: `You picked ${a.value}` };
    if (id === 'wave') { await p.say(ch.cid, { style: 'event', icon: 'sparkles', tone: 'accent', author: { name: user.display_name, avatar: user.avatar }, text: 'waved' }); return {}; }
    if (id === 'like') { await p.editMessage(a.message, { ui: [{ type: 'badge', text: `${user.display_name} liked this`, icon: 'heart', tone: 'success' }] }); return {}; }
  };
  p.connect().catch(e => console.error(e.message));
  process.on('SIGINT', () => { p.close(); setTimeout(() => process.exit(0), 200); });
}
if (require.main === module) main();
