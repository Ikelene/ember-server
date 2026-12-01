'use strict';
// Import a Discord / Fluxer server prepared on Nookara (PROTOCOL §12.6): the person hands the instance a one-time ticket,
// the instance downloads the export bundle with a signed request and feeds it to the normal zip importer.
const { ERR, relayPath } = require('../compat');
const C = require('../communities');
const exp = require('../export');
const client = require('./client');
const { err } = require('../util');

const MAX_BUNDLE = 256 * 1024 * 1024;
const MAP = { // Nookara's answer -> what the client is told
  ticket_invalid: [404, 'The import ticket is not valid.'],
  ticket_wrong_instance: [403, 'This ticket was made for a different instance url.'],
  not_ready: [409, 'Nookara is still building the import. Try again in a moment.'],
  ticket_expired: [410, 'The ticket was already used or has expired. Run the import on Nookara again.'],
  import_failed: [410, 'The import failed on Nookara. Run it again.'],
  bundle_missing: [410, 'The import file is gone. Run the import on Nookara again.'],
};

// into: an existing server's sid, whose channels the import replaces (its owner / admins)
async function importFromNookara(me, ticket, into = null) {
  const target = into ? exp.importTarget(me, into) : null;
  if (!target) C.assertMayCreate(me); // 403 before contacting Nookara
  if (typeof ticket !== 'string' || !/^bit_[A-Za-z0-9_-]{43}$/.test(ticket)) throw err('ticket_invalid', 400);
  if (!client.enabled()) throw err(ERR.off, 503, { message: 'Nookara relays are switched off on this instance (nookara_registration: "off").' });
  if (!client.registered()) throw err(ERR.notRegistered, 503, { message: 'This instance is not registered with Nookara yet.', retry: true });
  let buf;
  try { buf = await client.call('GET', relayPath(`/import/bundle?ticket=${ticket}`), undefined, { binary: true, timeout: 10 * 60 * 1000, maxBytes: MAX_BUNDLE }); } catch (e) {
    const m = MAP[e.code];
    if (m) throw err(e.code, m[0], { message: m[1], ...(e.code === 'not_ready' ? { retry: true } : {}) });
    if (e.status === 429) throw err('rate_limited', 429, { retry: true, retry_after: e.extra?.retry_after });
    throw err(ERR.downloadFailed, 502, { message: 'Could not download the import from Nookara.', detail: e.code || null });
  }
  const c = exp.importCommunity(me, buf, undefined, target ? { into: exp.importTarget(me, into) } : {}); // (checks again: the rules may have changed meanwhile)
  return { sid: c.sid };
}
module.exports = { importFromNookara };
