'use strict';
// Fluxer over IPv4 (src/bridge/platform.js pfetch): Fluxer blocks some hosting IPv6 ranges, so its REST, discovery and gateway
// go over IPv4. Redirects are followed (fluxer.app/.well-known/fluxer -> api.fluxer.app), redirect: 'error' refuses them,
// EMBER_FLUXER_IPV4=0 turns it off, and when discovery can't be read the endpoints from before are kept.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const PL = require('../src/bridge/platform');

let fail = false;
const hits = [];
const srv = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  if (req.url === '/.well-known/fluxer') { res.writeHead(308, { Location: '/api/.well-known/fluxer' }); return res.end(); }
  if (req.url === '/api/.well-known/fluxer') {
    if (fail) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('blocked'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ endpoints: { api_public: `${base}/api/`, gateway: 'wss://gw.example' } }));
  }
  if (req.url === '/api/echo') {
    let b = ''; req.on('data', c => { b += c; });
    return req.on('end', () => { res.writeHead(201, { 'Content-Type': 'application/json', 'X-Seen': req.headers['x-test'] || '' }); res.end(JSON.stringify({ method: req.method, body: b })); });
  }
  if (req.url === '/api/none') { res.writeHead(204); return res.end(); }
  res.writeHead(404); res.end();
});
let base;
test.before(async () => { await new Promise(r => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`; });
test.after(() => { srv.close(); PL._test.reset(); });

test('Fluxer goes over IPv4 by default, Discord does not; EMBER_FLUXER_IPV4=0 turns it off', () => {
  assert.equal(PL.useV4('fluxer'), true);
  assert.equal(PL.useV4('discord'), false);
  process.env.EMBER_FLUXER_IPV4 = '0';
  try { assert.equal(PL.useV4('fluxer'), false); } finally { delete process.env.EMBER_FLUXER_IPV4; }
});

test('pfetch: redirects followed, status / headers / body kept, POST body sent, 204 empty, redirect: error refuses', async () => {
  const r = await PL.pfetch('fluxer', `${base}/.well-known/fluxer`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).endpoints.gateway, 'wss://gw.example');
  const e = await PL.pfetch('fluxer', `${base}/api/echo`, { method: 'POST', headers: { 'X-Test': 'hi', 'Content-Type': 'application/json' }, body: JSON.stringify({ a: 1 }) });
  assert.equal(e.status, 201); assert.equal(e.ok, true); assert.equal(e.headers.get('x-seen'), 'hi');
  assert.deepEqual(await e.json(), { method: 'POST', body: '{"a":1}' });
  const n = await PL.pfetch('fluxer', `${base}/api/none`);
  assert.equal(n.status, 204); assert.equal(await n.text(), '');
  await assert.rejects(PL.pfetch('fluxer', `${base}/.well-known/fluxer`, { redirect: 'error' }), /redirected/);
});

test('discovery: read through the redirect, and kept when it later fails', async () => {
  PL._test.set('fluxer', { api: null, gateway: null, discovery: `${base}/.well-known/fluxer` });
  const v = await PL.endpoints('fluxer');
  assert.deepEqual(v, { api: `${base}/api`, gateway: 'wss://gw.example' });
  // an hour later Fluxer says "blocked": the endpoints from before are still used
  fail = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 3700e3;
  try { assert.deepEqual(await PL.endpoints('fluxer'), v); } finally { Date.now = realNow; }
  // with nothing from before, the failure shows
  PL._test.set('fluxer', {});
  await assert.rejects(PL.endpoints('fluxer'), /discovery -> 403/);
});
