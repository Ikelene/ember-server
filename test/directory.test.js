'use strict';
// What the directory push sends (relay/directory.js): one listed server = the single entry, several = a row each, and a row that is taken off is named
const test = require('node:test');
const assert = require('node:assert');
const { tmpDir } = require('./helpers');
process.env.EMBER_DATA = tmpDir();

test('directory pushes: one entry, rows, rows taken off', async () => {
  const db = require('../src/db');
  const meta = new Map();
  db.metaGet = k => meta.get(k) ?? null; db.metaSet = (k, v) => { meta.set(k, v); };
  const config = require('../src/config');
  config.get = () => ({ public_url: 'https://chat.example', nookara_url: 'https://nookara.example', tags: [] }); config.publicUrl = () => 'https://chat.example';
  const C = require('../src/communities'), client = require('../src/relay/client');
  let list = [];
  const sent = [];
  C.listedCommunities = () => list; C.memberCount = () => 2; C.addressOf = c => c.slug + '@chat.example';
  client.registered = () => true;
  client.call = async (m, p, body) => { sent.push(body); return body.communities ? { communities: body.communities.map(c => ({ sid: c.sid, listed: c.listed })) } : { listed: body.listed }; };
  const D = require('../src/relay/directory');
  const s = sid => ({ sid, slug: sid, name: sid.toUpperCase(), invite_code: 'x' + sid });
  const rows = () => sent.at(-1).communities?.map(c => [c.sid, c.listed]);

  await D.push(); assert.equal(sent.length, 0); // never listed
  list = [s('a')]; await D.push();
  assert.equal(sent.at(-1).name, 'A'); assert.equal(rows(), undefined);
  list = [s('a'), s('b')]; await D.push();
  assert.deepEqual(rows(), [['a', true], ['b', true]]); assert.equal(D.status().listed, true);
  await D.push(); assert.equal(sent.length, 2); // nothing changed
  list = [s('a')]; await D.push();
  assert.deepEqual(rows(), [['a', true], ['b', false]]);
  await D.push(); assert.equal(sent.length, 3);
  list = []; await D.push();
  assert.deepEqual(sent.at(-1), { listed: false, communities: [{ sid: 'a', listed: false }] }); assert.equal(D.status().listed, false);
  await D.push(); assert.equal(sent.length, 4);
  list = [s('b')]; await D.push(); // Nookara has rows for this homeserver: it stays with them
  assert.deepEqual(rows(), [['b', true]]);
});
