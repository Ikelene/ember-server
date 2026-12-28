'use strict';
const fs = require('fs');
const path = require('path');
const { DB_FILE, LEGACY_DB_FILE } = require('./compat');
// Node's built-in SQLite: no native addon to download or compile, on any platform. Still flagged experimental in
// Node 22/24, so drop that one warning instead of printing it on every start.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => (String(w?.message ?? w).includes('SQLite') ? undefined : emitWarning.call(process, w, ...rest));
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

let db = null;
const cache = new Map();
const stmt = sql => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };

const MIGRATIONS = [
  // v1: initial schema
  `
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
    username TEXT NOT NULL, display_name TEXT NOT NULL, pfp TEXT, velora_id TEXT, -- renamed to nookara_id in v21
    username_lc TEXT, password_hash TEXT, settings TEXT, banned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, last_login INTEGER
  );
  CREATE UNIQUE INDEX users_local_name ON users(username_lc) WHERE kind = 'local';
  CREATE TABLE sessions (
    hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scopes TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, last_used INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE jti_seen (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL);
  CREATE TABLE instance_admins (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
  CREATE TABLE auto_joined (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);

  CREATE TABLE communities (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    icon_url TEXT, banner_url TEXT, owner_id INTEGER NOT NULL REFERENCES users(id), invite_code TEXT NOT NULL UNIQUE,
    categories TEXT NOT NULL DEFAULT '[]', join_policy TEXT NOT NULL DEFAULT 'request',
    allow_uploads INTEGER NOT NULL DEFAULT 1, upload_max_mb INTEGER NOT NULL DEFAULT 25,
    listed INTEGER NOT NULL DEFAULT 0, allow_accent INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
  );
  CREATE TABLE members (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at INTEGER NOT NULL, PRIMARY KEY (community_id, user_id)
  );
  CREATE INDEX members_user ON members(user_id);
  CREATE TABLE bans (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    banned_by INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (community_id, user_id)
  );
  CREATE TABLE channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, cid TEXT NOT NULL UNIQUE, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name TEXT NOT NULL, topic TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
    locked INTEGER NOT NULL DEFAULT 0, icon TEXT, type TEXT NOT NULL DEFAULT 'text', config TEXT NOT NULL DEFAULT '{}',
    last_message_id INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE INDEX channels_community ON channels(community_id);
  CREATE TABLE roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT, rid TEXT NOT NULL UNIQUE, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name TEXT NOT NULL, color TEXT, icon_url TEXT, position INTEGER NOT NULL DEFAULT 0, permissions INTEGER NOT NULL DEFAULT 0,
    hoist INTEGER NOT NULL DEFAULT 0, mentionable INTEGER NOT NULL DEFAULT 0, is_default INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX roles_community ON roles(community_id);
  CREATE TABLE member_roles (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE, PRIMARY KEY (community_id, user_id, role_id)
  );
  CREATE TABLE channel_perms (
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    allow INTEGER NOT NULL DEFAULT 0, deny INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (channel_id, role_id)
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL, reply_to INTEGER, attachments TEXT,
    system INTEGER NOT NULL DEFAULT 0, sys_kind TEXT, subject_user_id INTEGER, subject_parts TEXT,
    mention_everyone INTEGER NOT NULL DEFAULT 0, mention_roles TEXT, author_name TEXT, author_avatar TEXT, embeds TEXT, bridge TEXT,
    pinned_at INTEGER, pinned_by INTEGER, created_at INTEGER NOT NULL, edited_at INTEGER,
    sig_kid TEXT, sig_sig TEXT, sig_ts INTEGER, sig_nonce TEXT, verified INTEGER
  );
  CREATE INDEX messages_channel ON messages(channel_id, id);
  CREATE TABLE reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (message_id, user_id, emoji)
  );
  CREATE TABLE read_state (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    last_read_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, channel_id)
  );
  CREATE TABLE emojis (
    id INTEGER PRIMARY KEY AUTOINCREMENT, eid TEXT NOT NULL UNIQUE, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name TEXT NOT NULL, animated INTEGER NOT NULL DEFAULT 0, file TEXT NOT NULL, created_by INTEGER, created_at INTEGER NOT NULL
  );
  CREATE TABLE invites (
    code TEXT PRIMARY KEY, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, created_by INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE join_requests (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (community_id, user_id)
  );
  CREATE TABLE notify (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, target TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'default',
    muted_until INTEGER, push INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, target)
  );
  CREATE TABLE uploads (
    path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, type TEXT NOT NULL,
    width INTEGER, height INTEGER, user_id INTEGER, created_at INTEGER NOT NULL
  );
  `,
  // v2: auto_join is gone (one community per instance)
  `DROP TABLE IF EXISTS auto_joined;`,
  // v3: webhooks, starboard, soundboard, link-preview cache, bot accounts
  `
  ALTER TABLE messages ADD COLUMN webhook_id INTEGER;
  CREATE TABLE webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, wid TEXT NOT NULL UNIQUE, token TEXT NOT NULL, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, name TEXT NOT NULL, avatar TEXT, created_by INTEGER, created_at INTEGER NOT NULL
  );
  CREATE INDEX webhooks_channel ON webhooks(channel_id);
  CREATE TABLE starboard (
    board_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    starred_at INTEGER NOT NULL, PRIMARY KEY (board_id, message_id)
  );
  CREATE INDEX starboard_at ON starboard(board_id, starred_at);
  CREATE TABLE sounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL UNIQUE, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name TEXT NOT NULL, emoji TEXT, volume INTEGER NOT NULL DEFAULT 100, duration_ms INTEGER NOT NULL DEFAULT 0, file TEXT NOT NULL, created_by INTEGER, created_at INTEGER NOT NULL
  );
  CREATE INDEX sounds_community ON sounds(community_id);
  CREATE TABLE unfurls (url_hash TEXT PRIMARY KEY, url TEXT NOT NULL, data TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE bots (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, owner_id INTEGER, token_hash TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '', public INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
  );
  `,
  // v4: Nookara relays (PROTOCOL §12): paid roles-shop purchases (Nookara's chat_role_purchases) and their pay requests
  `
  CREATE TABLE role_purchases (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE, price INTEGER NOT NULL, rcp TEXT UNIQUE, ref TEXT, created_at INTEGER NOT NULL,
    PRIMARY KEY (community_id, user_id, role_id)
  );
  CREATE TABLE role_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE, amount INTEGER NOT NULL, ref TEXT NOT NULL UNIQUE,
    pay_id TEXT, approve_url TEXT, status TEXT NOT NULL DEFAULT 'creating', error TEXT, expires_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX role_payments_open ON role_payments(status, expires_at);
  CREATE INDEX role_payments_user ON role_payments(user_id, role_id, status);
  `,
  // v5: per-role upload overrides and portable instance backups
  `ALTER TABLE roles ADD COLUMN upload_max_mb INTEGER;
  CREATE TABLE instance_backups (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, size INTEGER NOT NULL, by_principal TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
  );`,
  // v6: bot gallery (PROTOCOL §14.1): bots added from Nookara's gallery keep their gallery id, a verified flag and an active flag
  `ALTER TABLE bots ADD COLUMN gallery_id TEXT;
  ALTER TABLE bots ADD COLUMN gallery_test INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE bots ADD COLUMN gallery_verified INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE bots ADD COLUMN gallery_active INTEGER NOT NULL DEFAULT 1;
  CREATE UNIQUE INDEX bots_gallery ON bots(gallery_id) WHERE gallery_id IS NOT NULL;`,
  // v7: server settings (src/settings.js), AutoMod timeouts, reports, the audit log, upload expiry, a Nookara member's plan
  `ALTER TABLE communities ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE uploads ADD COLUMN expires_at INTEGER;
  CREATE INDEX uploads_expiry ON uploads(expires_at) WHERE expires_at IS NOT NULL;
  CREATE INDEX uploads_user ON uploads(user_id);
  ALTER TABLE users ADD COLUMN tier TEXT;
  CREATE TABLE timeouts (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    until INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', PRIMARY KEY (community_id, user_id)
  );
  CREATE TABLE reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL, target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    message_id INTEGER, channel_id INTEGER, snapshot TEXT, reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
    resolved_by INTEGER, resolved_at INTEGER, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
  );
  CREATE INDEX reports_status ON reports(community_id, status, id);
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    actor_id INTEGER, action TEXT NOT NULL, category TEXT NOT NULL, target_kind TEXT, target_id TEXT, target_name TEXT, details TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX audit_log_list ON audit_log(community_id, category, id);
  CREATE INDEX audit_log_age ON audit_log(created_at);`,
  // v4: Manage users: the last time each person connected, and the page (origin) each message was sent from
  `ALTER TABLE users ADD COLUMN last_connect INTEGER; ALTER TABLE messages ADD COLUMN via TEXT;`,
  // v9: bot slash commands + context menu commands, who may use them, and message components / interaction info
  `ALTER TABLE messages ADD COLUMN components TEXT;
  ALTER TABLE messages ADD COLUMN interaction TEXT;
  CREATE TABLE bot_commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    community_id INTEGER REFERENCES communities(id) ON DELETE CASCADE, type INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL,
    name_localizations TEXT, description TEXT NOT NULL DEFAULT '', description_localizations TEXT, options TEXT NOT NULL DEFAULT '[]',
    default_member_permissions TEXT, nsfw INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX bot_commands_name ON bot_commands(bot_id, IFNULL(community_id, 0), type, name);
  CREATE TABLE bot_command_perms (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, bot_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    command_id INTEGER NOT NULL DEFAULT 0, target_type INTEGER NOT NULL, target_id TEXT NOT NULL, allow INTEGER NOT NULL,
    PRIMARY KEY (community_id, bot_id, command_id, target_type, target_id)
  );`,
  // v10: aliases: a bot can post a message under another name and picture (the author stays the real bot)
  `ALTER TABLE messages ADD COLUMN alias_name TEXT; ALTER TABLE messages ADD COLUMN alias_avatar TEXT;`,
  // v11: Server settings > Insights: join / leave history (joins backfilled from members.joined_at; leaves start now) and
  // time indexes so the activity charts are range scans
  `CREATE TABLE member_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
  );
  CREATE INDEX member_events_at ON member_events(community_id, at);
  INSERT INTO member_events (community_id, user_id, kind, at) SELECT community_id, user_id, 'join', joined_at FROM members;
  INSERT OR REPLACE INTO meta (k, v) VALUES ('member_events_since', CAST(CAST(strftime('%s', 'now') AS INTEGER) * 1000 AS TEXT));
  CREATE INDEX messages_created ON messages(created_at, channel_id, user_id, system, webhook_id);
  CREATE INDEX reactions_created ON reactions(created_at, message_id, user_id);`,
  // v12: "Last online" on profiles: when someone's last gateway socket closed (backfilled from last_connect as a best guess)
  `ALTER TABLE users ADD COLUMN last_online INTEGER; UPDATE users SET last_online = last_connect WHERE last_connect IS NOT NULL;`,
  // v13: Nookara switched Ember off for this account (profiles endpoint `restricted`): refused over REST + the gateway until it is switched back on
  `ALTER TABLE users ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0;`,
  // v14: the registered Nookara app a session was signed in through (the token's `app` claim), for messages' `via`
  `ALTER TABLE sessions ADD COLUMN app TEXT;`,
  // v15: server stickers (like emojis but bigger, server-only) + the sticker a message was sent with
  `CREATE TABLE stickers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tid TEXT NOT NULL UNIQUE, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name TEXT NOT NULL, animated INTEGER NOT NULL DEFAULT 0, file TEXT NOT NULL, created_by INTEGER, created_at INTEGER NOT NULL
  );
  CREATE INDEX stickers_community ON stickers(community_id);
  ALTER TABLE messages ADD COLUMN sticker_id TEXT;`,
  // v16: where a cloned emoji / sticker was first seen (clonelock.js): JSON { type: 'server', name, host } | { type: 'user', user_id, username }
  `ALTER TABLE emojis ADD COLUMN origin TEXT;
  ALTER TABLE stickers ADD COLUMN origin TEXT;`,
  // v17: a member's nickname on one server (shown there instead of their display name)
  `ALTER TABLE members ADD COLUMN nick TEXT;`,
  // v18: Change nickname (8192) is a permission now; @everyone keeps what it could do before (set your own)
  `UPDATE roles SET permissions = permissions | 8192 WHERE is_default = 1;`,
  // v19: a member's profile on this server only (server-profile.js): JSON { pfp, banner, color, bio, pronouns }
  `ALTER TABLE members ADD COLUMN profile TEXT;`,
  // v20: a local account's own profile (account-profile.js): JSON { banner, color, bio, pronouns, sync } (name + picture are display_name / pfp)
  `ALTER TABLE users ADD COLUMN account_profile TEXT;`,
  // v21: Velora is Nookara now: the account id column and the relay state keys take the new name
  `ALTER TABLE users RENAME COLUMN velora_id TO nookara_id;
  UPDATE meta SET k = 'nookara_reg' WHERE k = 'velora_reg';
  UPDATE meta SET k = 'nookara_dir' WHERE k = 'velora_dir';`,
  // v22: many servers per homeserver: every server gets a slug (its address is slug@domain), and a backup belongs to one server
  d => {
    d.exec('ALTER TABLE communities ADD COLUMN slug TEXT; CREATE UNIQUE INDEX communities_slug ON communities(slug); ALTER TABLE instance_backups ADD COLUMN community_id INTEGER;');
    const slug = require('./slug'), taken = new Set(), set = d.prepare('UPDATE communities SET slug = ? WHERE id = ?');
    for (const c of d.prepare('SELECT id, name FROM communities ORDER BY id').all()) { const s = slug.derive(c.name, x => taken.has(x)); taken.add(s); set.run(s, c.id); }
    d.exec('UPDATE instance_backups SET community_id = (SELECT id FROM communities ORDER BY id LIMIT 1)');
  },
  // v23: homeserver login (PROTOCOL §4a): access tokens are sessions that expire and belong to a refresh family; refresh tokens
  // (stored hashed, rotated on use); the outside logins (OpenID Connect / OAuth 2.0) linked to an account
  // (safe to run again: a database wound back to an older version already has these)
  d => {
    const cols = d.prepare('PRAGMA table_info(sessions)').all().map(c => c.name);
    if (!cols.includes('expires_at')) d.exec('ALTER TABLE sessions ADD COLUMN expires_at INTEGER');
    if (!cols.includes('family')) d.exec('ALTER TABLE sessions ADD COLUMN family TEXT');
    d.exec(`CREATE INDEX IF NOT EXISTS sessions_family ON sessions(family);
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        hash TEXT PRIMARY KEY, family TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS refresh_tokens_family ON refresh_tokens(family);
      CREATE TABLE IF NOT EXISTS login_links (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, method_id TEXT NOT NULL, subject TEXT NOT NULL,
        email TEXT, email_verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (method_id, subject)
      );
      CREATE INDEX IF NOT EXISTS login_links_user ON login_links(user_id);`);
  },
  // v24: cross-homeserver sign-in (PROTOCOL §4b): accounts of other homeservers are users of kind 'remote' (principal
  // "id@domain", `domain` their homeserver); when each remote homeserver, registered domain and network was first seen
  d => {
    if (!d.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'domain')) d.exec('ALTER TABLE users ADD COLUMN domain TEXT');
    d.exec(`CREATE INDEX IF NOT EXISTS users_domain ON users(domain) WHERE domain IS NOT NULL;
      CREATE TABLE IF NOT EXISTS homeservers_seen (domain TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, origin TEXT, net TEXT, ips TEXT);
      CREATE TABLE IF NOT EXISTS homeserver_groups_seen (key TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);`);
  },
  // v25: limits per server (PROTOCOL §19): a homeserver admin's overrides, the tier a server paid for and its pay requests;
  // an upload belongs to the server it was sent to (older rows stay NULL: they count toward no server's storage)
  d => {
    if (!d.prepare('PRAGMA table_info(uploads)').all().some(c => c.name === 'community_id')) d.exec('ALTER TABLE uploads ADD COLUMN community_id INTEGER');
    d.exec(`CREATE INDEX IF NOT EXISTS uploads_community ON uploads(community_id) WHERE community_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS server_limits (
        community_id INTEGER PRIMARY KEY REFERENCES communities(id) ON DELETE CASCADE, overrides TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '', updated_by TEXT, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS server_tiers (
        community_id INTEGER PRIMARY KEY REFERENCES communities(id) ON DELETE CASCADE, tier TEXT NOT NULL, until INTEGER NOT NULL,
        receipt_jti TEXT, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tier_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, tier TEXT NOT NULL, amount INTEGER NOT NULL, period_weeks INTEGER NOT NULL,
        ref TEXT NOT NULL UNIQUE, pay_id TEXT, approve_url TEXT, rcp TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'creating', error TEXT,
        expires_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tier_payments_open ON tier_payments(status, expires_at);`);
  },
  // v26: push through a gateway (PROTOCOL §20): the devices of an account that want notifications
  `CREATE TABLE IF NOT EXISTS pushers (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, pushkey TEXT NOT NULL, app_id TEXT NOT NULL, gateway_url TEXT NOT NULL,
    device_name TEXT, show_preview INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_ok_at INTEGER, PRIMARY KEY (user_id, pushkey)
  );
  CREATE INDEX IF NOT EXISTS pushers_key ON pushers(pushkey);`,
  // v27: friends, DMs, profiles and keys between homeservers (PROTOCOL §4c). A DM is a community of kind 'dm' on the
  // homeserver of whoever started it; the other members' homeservers keep a pointer to it. `peer` and every other account
  // named here is a stable id, "id@domain". social_cache: what was fetched from other homeservers (profiles, keys)
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('communities', 'kind')) d.exec("ALTER TABLE communities ADD COLUMN kind TEXT NOT NULL DEFAULT 'server'");
    if (!has('users', 'profile_updated_at')) d.exec('ALTER TABLE users ADD COLUMN profile_updated_at INTEGER');
    d.exec(`CREATE TABLE IF NOT EXISTS friends (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, peer TEXT NOT NULL, state TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, peer)
      );
      CREATE INDEX IF NOT EXISTS friends_peer ON friends(peer);
      CREATE TABLE IF NOT EXISTS social_cache (kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (kind, id));
      CREATE TABLE IF NOT EXISTS account_keys (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kid TEXT NOT NULL, kind TEXT NOT NULL, alg TEXT NOT NULL, public_key TEXT NOT NULL,
        created_at INTEGER NOT NULL, signed_by TEXT, sig TEXT, PRIMARY KEY (user_id, kid)
      );
      CREATE TABLE IF NOT EXISTS dm_pointers (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, dm_id TEXT NOT NULL, host_domain TEXT NOT NULL, host_origin TEXT NOT NULL,
        name TEXT, members_json TEXT NOT NULL DEFAULT '[]', last_message_id TEXT, unread INTEGER NOT NULL DEFAULT 0, mention INTEGER NOT NULL DEFAULT 0,
        extra_json TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, dm_id)
      );
      CREATE INDEX IF NOT EXISTS communities_kind ON communities(kind);`);
  },
  // v28: end-to-end encrypted DMs (PROTOCOL §4d). Home role: an account's public keys and signed client list
  // (e2ee_accounts), its keys locked with a passphrase and a recovery code (e2ee_backups), device link requests (e2ee_links).
  // Host role: messages.enc is the sealed envelope of a DM message (body stays ''), uploads.sealed marks bytes kept untouched.
  // dm_reports: messages of this homeserver's accounts that someone reported, with the one key that opens each
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('messages', 'enc')) d.exec('ALTER TABLE messages ADD COLUMN enc TEXT');
    if (!has('uploads', 'sealed')) d.exec('ALTER TABLE uploads ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0');
    d.exec(`CREATE TABLE IF NOT EXISTS e2ee_accounts (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, kid TEXT NOT NULL, enc_pub TEXT NOT NULL, sig_pub TEXT NOT NULL,
        clients_doc TEXT, clients_sig TEXT, past TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS e2ee_backups (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, type TEXT, salt TEXT NOT NULL, params TEXT,
        blob_iv TEXT NOT NULL, blob_ct TEXT NOT NULL, auth_hash TEXT NOT NULL, fails INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind)
      );
      CREATE TABLE IF NOT EXISTS e2ee_links (
        code_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, enc_pub TEXT NOT NULL, sig_pub TEXT,
        label TEXT, app TEXT, state TEXT NOT NULL DEFAULT 'waiting', sealed TEXT, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS e2ee_links_user ON e2ee_links(user_id);
      CREATE TABLE IF NOT EXISTS dm_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT, reporter TEXT NOT NULL, sender_id INTEGER REFERENCES users(id) ON DELETE SET NULL, sender TEXT NOT NULL,
        dm TEXT NOT NULL, message_id TEXT NOT NULL, envelope TEXT NOT NULL, revealed_key TEXT NOT NULL, edit_of TEXT NOT NULL DEFAULT '0',
        reason TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', context TEXT, status TEXT NOT NULL DEFAULT 'open', note TEXT NOT NULL DEFAULT '',
        handled_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (reporter, dm, message_id)
      );
      CREATE INDEX IF NOT EXISTS dm_reports_status ON dm_reports(status, id);`);
  },
  // v29: the outbox of server-to-server calls nobody waits for (PROTOCOL §4c.1): kept until they are answered or given up,
  // so a restart loses none. then_name / ctx: the handler that hears the answer (social/s2s.js after()); key: a newer call
  // with the same key replaces one still waiting (presence)
  `CREATE TABLE IF NOT EXISTS s2s_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL, key TEXT, then_name TEXT, ctx TEXT,
    tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS s2s_outbox_domain ON s2s_outbox(domain, id);`,
  // v30: sign-in codes (a minute) and the answer a racing second refresh gets (30 s) survive a restart (PROTOCOL §4a).
  // oauth_grace.sealed: the new tokens, encrypted with a key only the old refresh token gives
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL, exp INTEGER NOT NULL, family TEXT
  );
  CREATE TABLE IF NOT EXISTS oauth_grace (hash TEXT PRIMARY KEY, sealed TEXT NOT NULL, exp INTEGER NOT NULL);`,
  // v31: registration by invite and by approval (PROTOCOL §4a, registration.js): the codes admins make, an account that waits
  // for an admin (users.approval = 'pending') and the code it was made with
  d => {
    const has = c => d.prepare('PRAGMA table_info(users)').all().some(x => x.name === c);
    if (!has('approval')) d.exec('ALTER TABLE users ADD COLUMN approval TEXT');
    if (!has('registered_with')) d.exec('ALTER TABLE users ADD COLUMN registered_with TEXT');
    d.exec(`CREATE TABLE IF NOT EXISTS registration_invites (
        code TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS users_approval ON users(approval) WHERE approval IS NOT NULL;`);
  },
  // v32: asking for a server (creation mode `request`, server-requests.js)
  `CREATE TABLE IF NOT EXISTS server_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, slug TEXT,
    description TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
    created_at INTEGER NOT NULL, decided_at INTEGER, decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL, sid TEXT
  );
  CREATE INDEX IF NOT EXISTS server_requests_status ON server_requests(status, id);
  CREATE INDEX IF NOT EXISTS server_requests_user ON server_requests(user_id, status);`,
  // v33: voice minutes per server and calendar month (UTC), for its `voice_minutes` limit (voice-meter.js, PROTOCOL §19.0)
  `CREATE TABLE IF NOT EXISTS voice_usage (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, period TEXT NOT NULL, ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (community_id, period)
  );`,
  // v34: who added a wrap to a sealed DM message after it was sent (social/dms.js rewrap): only they may replace it
  `CREATE TABLE IF NOT EXISTS dm_rewraps (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, kid TEXT NOT NULL, author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL, PRIMARY KEY (message_id, kid)
  );`,
  // v35: paying with a linked Nookara account (payments.js): the Nookara account an account of any kind pays from, and on a
  // tier payment the account that pays (its receipt must name it)
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('users', 'payment_nookara_id')) d.exec('ALTER TABLE users ADD COLUMN payment_nookara_id TEXT');
    if (!has('users', 'payment_linked_at')) d.exec('ALTER TABLE users ADD COLUMN payment_linked_at INTEGER');
    if (!has('tier_payments', 'payer_nookara_id')) d.exec('ALTER TABLE tier_payments ADD COLUMN payer_nookara_id TEXT');
  },
  // v36: full channel permission overwrites (perms.js, PROTOCOL §6.5): for roles and single members, on a channel or on a
  // category (channels with perms_synced = 1 use their category's), with every channel permission. The old per-role see / send /
  // attach settings (channel_perms) move over as role overwrites of their channel, which stops following its category. Every
  // @everyone gets the new member permissions (reactions, link previews, history, outside emojis, voice) so nothing changes for
  // anyone; roles with Manage messages get Pin messages; on voice channels an old send allow / deny also covers the voice ones
  d => {
    d.exec(`CREATE TABLE IF NOT EXISTS perm_overwrites (
      id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
      channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE, category TEXT,
      target_type TEXT NOT NULL, target_id INTEGER NOT NULL, allow INTEGER NOT NULL DEFAULT 0, deny INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS perm_overwrites_channel ON perm_overwrites(channel_id, target_type, target_id) WHERE channel_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS perm_overwrites_category ON perm_overwrites(community_id, category, target_type, target_id) WHERE category IS NOT NULL;
    CREATE INDEX IF NOT EXISTS perm_overwrites_community ON perm_overwrites(community_id);`);
    if (!d.prepare('PRAGMA table_info(channels)').all().some(x => x.name === 'perms_synced')) d.exec('ALTER TABLE channels ADD COLUMN perms_synced INTEGER NOT NULL DEFAULT 1');
    if (!d.prepare('PRAGMA table_info(messages)').all().some(x => x.name === 'suppress_embeds')) d.exec('ALTER TABLE messages ADD COLUMN suppress_embeds INTEGER'); // (its author may not embed links there)
    const SEND = 1, VOICE = (1 << 21) | (1 << 22) | (1 << 23) | (1 << 24) | (1 << 25), MANAGE_MESSAGES = 64, PIN = 1 << 20;
    const MEMBER = (1 << 16) | (1 << 17) | (1 << 18) | (1 << 19) | VOICE;
    if (d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_perms'").get()) {
      const ins = d.prepare("INSERT OR REPLACE INTO perm_overwrites (community_id, channel_id, target_type, target_id, allow, deny) VALUES (?, ?, 'role', ?, ?, ?)");
      for (const o of d.prepare('SELECT cp.*, ch.community_id, ch.type FROM channel_perms cp JOIN channels ch ON ch.id = cp.channel_id').all()) {
        const voice = o.type === 'voice', allow = Number(o.allow) | (voice && (o.allow & SEND) ? VOICE : 0), deny = Number(o.deny) | (voice && (o.deny & SEND) ? VOICE : 0);
        ins.run(o.community_id, o.channel_id, o.role_id, allow, deny);
        d.prepare('UPDATE channels SET perms_synced = 0 WHERE id = ?').run(o.channel_id);
      }
      d.exec('DROP TABLE channel_perms');
    }
    d.prepare('UPDATE roles SET permissions = permissions | ? WHERE is_default = 1').run(MEMBER & ~VOICE);
    // (joining voice used to need Send messages: an @everyone without it does not get the voice ones either; other roles with
    // Send messages give them, as Send did)
    d.prepare('UPDATE roles SET permissions = permissions | ? WHERE (permissions & ?) <> 0').run(VOICE, SEND);
    d.prepare('UPDATE roles SET permissions = permissions | ? WHERE (permissions & ?) <> 0').run(PIN, MANAGE_MESSAGES);
  },
  // v37: more than one valid token per bot (bots.js fromHeader): a bot moved here from several servers keeps each one's token
  `CREATE TABLE IF NOT EXISTS bot_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS bot_tokens_user ON bot_tokens(user_id);`,
  // v38: a signed message that moved here keeps the payload it was signed as (moved-signatures.js, PROTOCOL §8 "Moved messages")
  d => { if (!d.prepare('PRAGMA table_info(messages)').all().some(x => x.name === 'sig_orig')) d.exec('ALTER TABLE messages ADD COLUMN sig_orig TEXT'); },
  // v39: warning flags homeserver admins put on accounts (account-flags.js, PROTOCOL §4c.8), keyed by the full id so an
  // account of any homeserver can have one, and the homeserver's own audit log (what is not about one community)
  `CREATE TABLE IF NOT EXISTS account_flags (account_id TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT, reason TEXT NOT NULL DEFAULT '', set_by INTEGER, set_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS homeserver_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER, action TEXT NOT NULL, target_kind TEXT, target_id TEXT, target_name TEXT, details TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS homeserver_audit_action ON homeserver_audit(action, id);`,
  // v40: custom profile fields (profile-fields.js, PROTOCOL §4c.9), and which app a device sign-in was for (device-login.js,
  // §4a.1): kept with the refresh token so every access token it gives says so too
  d => {
    d.exec(`CREATE TABLE IF NOT EXISTS profile_fields (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, key)
    );`);
    if (!d.prepare('PRAGMA table_info(refresh_tokens)').all().some(x => x.name === 'app')) d.exec('ALTER TABLE refresh_tokens ADD COLUMN app TEXT');
  },
  // v41: forums (forums.js, PROTOCOL §6.8): a post is a channel with a parent. Dynamic channels (plugins/, §18) take over from game
  // channels: what the Minecraft plugin's screens kept in the config becomes the plugin's own state. Logs channels become text
  // channels only managers post in (webhooks still do); one with a CloudLink bridge stays open as it was
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('channels', 'parent_id')) d.exec('ALTER TABLE channels ADD COLUMN parent_id INTEGER REFERENCES channels(id) ON DELETE CASCADE');
    if (!has('channels', 'post')) d.exec('ALTER TABLE channels ADD COLUMN post TEXT');
    if (!has('messages', 'app')) d.exec('ALTER TABLE messages ADD COLUMN app TEXT');
    d.exec(`CREATE INDEX IF NOT EXISTS channels_parent ON channels(parent_id, last_message_id) WHERE parent_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS dynamic_views (channel_id INTEGER PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE, plugin TEXT NOT NULL, view TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);`);
    const cfgOf = s => { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } };
    for (const ch of d.prepare("SELECT id, type, locked, config FROM channels WHERE type IN ('logs', 'game')").all()) {
      const cfg = cfgOf(ch.config);
      if (ch.type === 'logs') d.prepare("UPDATE channels SET type = 'text', locked = ? WHERE id = ?").run(cfg.mode === 'cloudlink' ? ch.locked : 1, ch.id);
      else d.prepare("UPDATE channels SET type = 'dynamic', config = ? WHERE id = ?").run(JSON.stringify(require('./plugins/convert').fromGame(cfg)), ch.id);
    }
  },
  // v42: polls (polls.js, PROTOCOL §6.9). poll_ends is only there while a poll has an end coming
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('messages', 'poll')) d.exec('ALTER TABLE messages ADD COLUMN poll TEXT');
    if (!has('messages', 'poll_ends')) d.exec('ALTER TABLE messages ADD COLUMN poll_ends INTEGER');
    d.exec(`CREATE INDEX IF NOT EXISTS messages_poll_ends ON messages(poll_ends) WHERE poll_ends IS NOT NULL;
    CREATE TABLE IF NOT EXISTS poll_votes (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      answer INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (message_id, user_id, answer)
    );`);
  },
  // v43: captchas (captcha.js, PROTOCOL §6.10). captcha_ends is only there while a captcha has an end coming
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('messages', 'captcha')) d.exec('ALTER TABLE messages ADD COLUMN captcha TEXT');
    if (!has('messages', 'captcha_ends')) d.exec('ALTER TABLE messages ADD COLUMN captcha_ends INTEGER');
    d.exec(`CREATE INDEX IF NOT EXISTS messages_captcha_ends ON messages(captcha_ends) WHERE captcha_ends IS NOT NULL;
    CREATE TABLE IF NOT EXISTS captcha_solves (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, PRIMARY KEY (message_id, user_id)
    );`);
  },
  // v44: system bots (system-bots.js, PROTOCOL §14.4). A bots row with system_sid set is the one system bot of that community: it has no
  // members row, and its permissions are exactly the server permission bits in system_perms
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('bots', 'system_sid')) d.exec('ALTER TABLE bots ADD COLUMN system_sid INTEGER REFERENCES communities(id) ON DELETE CASCADE');
    if (!has('bots', 'system_perms')) d.exec('ALTER TABLE bots ADD COLUMN system_perms INTEGER NOT NULL DEFAULT 0');
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS bots_system ON bots(system_sid) WHERE system_sid IS NOT NULL');
  },
  // v45: server tags (server-tags.js, PROTOCOL §6.11): 1-6 letters a server shows on its members' Nookara profiles. tag_revoked =
  // Nookara staff took the server's tags away (it learns that from Nookara's answer to its push, relay/servertags.js)
  d => {
    const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    if (!has('communities', 'tag')) d.exec('ALTER TABLE communities ADD COLUMN tag TEXT');
    if (!has('communities', 'tag_revoked')) d.exec('ALTER TABLE communities ADD COLUMN tag_revoked INTEGER NOT NULL DEFAULT 0');
  },
  // v46: emojis of other servers / personal emojis used as reactions here: their name and picture, as the first person who used one
  // sent them (PROTOCOL §6 Reactions). Keyed per server so one server's copy can't change another's.
  `CREATE TABLE IF NOT EXISTS reaction_emojis (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE, eid TEXT NOT NULL, name TEXT NOT NULL,
    url TEXT NOT NULL, animated INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (community_id, eid)
  );`,
  // v47: slowmode (PROTOCOL §6.13): seconds a member waits between two messages in a channel, 0 = off
  d => {
    if (!d.prepare('PRAGMA table_info(channels)').all().some(x => x.name === 'slowmode')) d.exec('ALTER TABLE channels ADD COLUMN slowmode INTEGER NOT NULL DEFAULT 0');
  },
];

// the database used to be bonfire.db: take it over (with its WAL / shared-memory files) when there is no ember.db yet
function adoptLegacyFile(dir) {
  const now = path.join(dir, DB_FILE), old = path.join(dir, LEGACY_DB_FILE);
  if (fs.existsSync(now) || !fs.existsSync(old)) return;
  for (const ext of ['-wal', '-shm']) if (fs.existsSync(old + ext)) fs.renameSync(old + ext, now + ext);
  fs.renameSync(old, now);
  console.log(`[db] renamed ${LEGACY_DB_FILE} to ${DB_FILE}`);
}

// Before migrating a database that has data (an update: git pull + docker compose up), a consistent copy of it goes to
// DATA_DIR/backups/ember.db.pre-v<from>-to-v<to>-<time> (VACUUM INTO: safe with the WAL live). The newest 3 are kept. If the
// copy fails, nothing is migrated and the server does not start; EMBER_SKIP_MIGRATION_BACKUP=1 migrates without one.
const KEEP_MIGRATION_BACKUPS = 3;
function backupBeforeMigrating(from, to) {
  if (['1', 'true', 'yes'].includes(String(process.env.EMBER_SKIP_MIGRATION_BACKUP || '').toLowerCase())) { console.warn(`[db] migrating v${from} -> v${to} WITHOUT a backup (EMBER_SKIP_MIGRATION_BACKUP)`); return null; }
  const dir = path.join(config.dir(), 'backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${DB_FILE}.pre-v${from}-to-v${to}-${stamp}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (e) {
    try { fs.rmSync(file, { force: true }); } catch { /* none */ }
    close();
    throw Object.assign(new Error(`Could not back up the database before updating it (v${from} -> v${to}): ${e.message}. Nothing was changed. Free some disk space or fix ${dir}, or start with EMBER_SKIP_MIGRATION_BACKUP=1 to update without a backup.`), { code: 'migration_backup_failed' });
  }
  console.log(`[db] backed up the database before updating it (v${from} -> v${to}): ${file}`);
  const old = fs.readdirSync(dir).filter(f => f.startsWith(`${DB_FILE}.pre-v`)).sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs || b.localeCompare(a));
  for (const f of old.slice(KEEP_MIGRATION_BACKUPS)) { try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* still there */ } }
  return file;
}
let lastMigrationBackup = null;

function open() {
  close();
  adoptLegacyFile(config.dir()); // (bonfire.db becomes ember.db first: the backup is of the database that will be migrated)
  db = new DatabaseSync(path.join(config.dir(), DB_FILE));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
  const have = db.prepare('PRAGMA user_version').get().user_version;
  lastMigrationBackup = null;
  if (have > 0 && have < MIGRATIONS.length) lastMigrationBackup = backupBeforeMigrating(have, MIGRATIONS.length); // (a new, empty database has nothing to keep)
  for (let v = have; v < MIGRATIONS.length; v++) tx(() => { const m = MIGRATIONS[v]; if (typeof m === 'function') m(db); else db.exec(m); db.exec(`PRAGMA user_version = ${v + 1}`); });
  return db;
}
function close() { if (db) { try { db.close(); } catch { /* closed */ } } db = null; cache.clear(); depth = 0; }

const get = (sql, ...p) => stmt(sql).get(...p);
const all = (sql, ...p) => stmt(sql).all(...p);
const run = (sql, ...p) => stmt(sql).run(...p);
// nested calls become savepoints, so a helper that opens its own transaction can run inside another
let depth = 0;
function tx(fn) {
  const sp = `sp${depth}`;
  db.exec(depth ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
  depth++;
  try {
    const out = fn();
    depth--;
    db.exec(depth ? `RELEASE ${sp}` : 'COMMIT');
    return out;
  } catch (e) {
    depth--;
    db.exec(depth ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK');
    throw e;
  }
}
const inList = ids => ids.map(() => '?').join(',');
const metaGet = k => get('SELECT v FROM meta WHERE k = ?', k)?.v ?? null;
const metaSet = (k, v) => run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
const metaDel = k => run('DELETE FROM meta WHERE k = ?', k);

module.exports = { open, close, lastMigrationBackup: () => lastMigrationBackup, migrationCount: () => MIGRATIONS.length, get, all, run, tx, inList, metaGet, metaSet, metaDel, raw: () => db };
