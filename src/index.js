#!/usr/bin/env node
'use strict';
// ember-server boot: config -> database -> claim code -> http + gateway.
const { env } = require('./compat');
const http = require('http');
const config = require('./config');
const db = require('./db');
const { App } = require('./http');
const { log } = require('./util');
const pkg = require('../package.json');

async function startServer({ dataDir, port, host = env('HOST'), restart } = {}) {
  config.init({ dataDir, port: port === undefined ? undefined : port || undefined });
  db.open();
  require('./communities').convertLegacyTypes(); // welcome / starboard channels are text channels now (PROTOCOL §6.1)
  require('./public-url').checkPublicUrl(); // a new EMBER_PUBLIC_URL (a hosted server moved): stored urls on the old origin follow
  const setup = require('./setup');
  const gateway = require('./gateway');
  const uploads = require('./uploads');
  setup.boot();
  require('./export').importOnBoot(); // a restored backup (EMBER_IMPORT_ON_BOOT)
  config.watch();

  const app = new App({ trustProxy: env('TRUST_PROXY') === '1' });
  require('./originchats').init(app);
  app.fallback((req, res, pathname) => require('./originchats').handleHttp(app, req, res, pathname)); // the servers' originChats addresses (PROTOCOL §21)
  app.fallback((req, res, pathname) => (pathname.startsWith('/uploads/') && (req.method === 'GET' || req.method === 'HEAD') ? uploads.serve(req, res) : false));
  app.fallback((req, res, pathname) => (pathname.startsWith('/emojis/') && (req.method === 'GET' || req.method === 'HEAD') ? uploads.serveEmoji(req, res, pathname) : false));
  const doRestart = restart || (() => {
    gateway.broadcastAll({ type: 'instance_restarting' });
    gateway.closeAll(4010, 'instance_restarting');
    setTimeout(() => process.exit(75), 300);
  });
  require('./routes/instance').register(app, { restart: doRestart });
  require('./login').register(app); // homeserver accounts and login (PROTOCOL §4a)
  require('./registration').register(app); // registration by invite / approval, account passwords (PROTOCOL §4a)
  require('./server-requests').register(app); // asking for a server (creation mode request, PROTOCOL §5a)
  require('./admin-import').register(app); // an admin imports a server for its owner (moving Nookara-hosted servers here)
  require('./payments').register(app); // paying with a linked Nookara account (PROTOCOL §19.0c)
  require('./branding').register(app); // the homeserver's look on its own pages (PROTOCOL §5e)
  require('./overwrites').register(app); // channel and category permission overwrites (PROTOCOL §6.5)
  require('./account-page').register(app); // the account page (GET /account)
  require('./device-login').register(app); // sign-in for apps without a redirect address (PROTOCOL §4a.1)
  require('./invite-page').register(app); // client-neutral invite links (GET /i/<slug>/<code>)
  require('./federation').register(app); // cross-homeserver sign-in and federation safety (PROTOCOL §4b)
  require('./social').register(app); // friends, DMs, profiles and keys between homeservers (PROTOCOL §4c)
  require('./account-flags').register(app); // warning flags admins put on accounts (PROTOCOL §4c.8)
  require('./routes/chat').register(app);
  require('./routes/messages').register(app);
  require('./routes/extras').register(app);
  require('./routes/moderation').register(app); // server settings, reports, timeouts, audit log, dashboard
  require('./routes/hooks').register(app);
  require('./routes/botapi').register(app);
  require('./routes/commands').register(app);
  require('./system-bots').register(app); // a server's system bot: commands that post as the server (PROTOCOL §14.4)
  require('./bridge').register(app); // Discord / Fluxer / CloudLink bridges (PROTOCOL §16, §17)
  require('./plugins').register(app);   // plugins and the dynamic channels they draw (PROTOCOL §18)
  await require('./youtube').init(); // optional yt-dlp player: detects the binary

  const server = http.createServer((req, res) => { app.handle(req, res); });
  server.requestTimeout = 0; // large uploads
  gateway.attach(server);
  const listen = h => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port === undefined ? config.port() : port, h, resolve); });
  // default: '::' = IPv4 and IPv6, so "localhost" works everywhere (Windows tries ::1 first); IPv4 only if the host has no IPv6
  if (host) await listen(host);
  else {
    try { await listen(host = '::'); }
    catch (e) { if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(e.code)) throw e; await listen(host = '0.0.0.0'); }
  }
  const actual = server.address().port;
  config.setPort(actual);
  require('./bridge').init(); // bridge tables, message hooks, the owner's bot gateways, CloudLink sockets
  require('./plugins').init();   // plugin tables, hooks, retention
  require('./profiles').start(); // keeps Nookara members' names / pictures current
  require('./push').start(); // push through a gateway (PROTOCOL §20)
  require('./voice-meter').start(); // voice minutes per server (PROTOCOL §19.0)
  require('./relay').start(); // Nookara relays (PROTOCOL §12): registers in the background once we are reachable
  require('./polls').start(); // ends the ones that ran out
  require('./captcha').start(); // (and the captchas)
  require('./interactions').start(); // clears "thinking" messages a restart left behind
  require('./audit').start(); // drops audit log entries past their retention, hourly
  require('./federation').start(); // follows the shared deny lists
  require('./social').start(); // DMs: tells the other homeservers about new messages (PROTOCOL §4c)
  uploads.startExpiry(); // deletes uploads past their expiry, every few minutes
  require('./chunked-uploads').start(); // (uploads sent in pieces: clears unfinished ones)
  require('./video').start(); // (videos being compressed: clears what a restart cut off)
  log(`ember-server ${pkg.version} listening on ${host}:${actual}`);
  log(`  public url: ${config.get().public_url}   accounts: ${config.mode()}${config.mode() === 'nookara' ? ` (${config.get().nookara_url})` : ''}   data: ${config.dir()}`);
  if (config.mode() === 'nookara' && !require('./managed').active()) log('  note: Nookara-only accounts mode is being phased out and will not be supported in a later version; set accounts_mode to "local" to host accounts here');

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    require('./profiles').stop();
    require('./relay').stop();
    require('./push').stop();
    require('./voice-meter').stop();
    require('./audit').stop();
    require('./federation').stop();
    require('./social').stop();
    require('./polls').stop();
    require('./captcha').stop();
    require('./interactions').stop();
    uploads.stopExpiry(); require('./chunked-uploads').stop();
    require('./bridge').shutdown();
    require('./plugins').shutdown();
    gateway.shutdown(1001, 'shutdown');
    require('./youtube').shutdown();
    config.unwatch();
    await new Promise(r => { server.close(() => r()); server.closeAllConnections?.(); });
    db.close();
  }
  return { server, port: actual, url: `http://127.0.0.1:${actual}`, close, setup, app };
}

if (require.main === module) {
  // headless setup: --accept-operator-terms accepts the Ember Server Operator Terms (https://nookara.cc/operator-terms), same as EMBER_ACCEPT_OPERATOR_TERMS=1
  if (process.argv.includes('--accept-operator-terms')) process.env.EMBER_ACCEPT_OPERATOR_TERMS = '1';
  startServer({ port: undefined }).then(inst => {
    const stop = async sig => {
      log(`${sig} received, shutting down`);
      setTimeout(() => process.exit(1), 8000).unref();
      await inst.close();
      process.exit(0);
    };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
  }).catch(e => { console.error('fatal:', e); process.exit(1); });
}

module.exports = { startServer };
