# originChats and Nookara / Ember, how it all fits together

hi Mist! this is how our two apps talk to each other. there are two halves:

1. **OC app -> Ember servers.** people in the normal OC app join our servers with their Rotur account. works with your app as it is right now, no changes needed
2. **Nookara accounts -> OC servers.** people with a Nookara account join your servers from Ember. already live

"Ember" is our chat app, "Ember server" is the thing that hosts the servers (like your `originChats/server`), and chat.nookara.cc is the one we run. anyone can host their own.

---

## 1. OC app -> Ember servers

### the short version

its the same idea as your [bridge](https://git.rotur.dev/originchats/bridge). Ember server speaks the OC protocol itself, so your app thinks its just another OC server.

| | your bridge | ours |
|---|---|---|
| whats on the other side | a Discord or Spacebar guild | an Ember server |
| how it runs | its own server, with a bot | built into Ember server, nothing extra to run |
| how messages get posted | webhooks that look like the person | as the person, they are a real member with real roles and perms |
| sign in | Rotur validator | Rotur validator, same kind of key |
| addresses | one per guild | one per server |
| people from the other side | `name~discord host` | `name~home`, like `nat~nookara.cc` |

its off by default. whoever runs the homeserver turns it on, and each server can still say no to people from rotur.dev.

### addresses

every Ember server gets its own OC address. on ours its:

```
oc-<server name>.nookara.cc
https://originchats.com/invite/oc-<server name>.nookara.cc
```

people who host their own without extra domains get `their.host/oc/<server name>` instead. adding that by hand in your app works, invite links don't (see the wishlist at the bottom).

normal web requests that work on an address:

| | |
|---|---|
| `GET /info` | name, icon, banner, owner, member count and online count |
| `GET /invite/<code>/check` | if an invite code still works |
| `GET /emojis/<number>` | a custom emoji |
| `GET /stickers/<number>` | a sticker |
| `GET /avatar/<name>` | someones picture |
| `POST /attachments/upload` | uploading a file, see below |

### signing in

we send this as soon as you connect (shortened):

```json
{ "cmd": "handshake", "val": {
  "validator_key": "originChats-https://oc-cove.nookara.cc-<32 random characters>",
  "auth_mode": "rotur",
  "capabilities": ["message_new", "..."],
  "access_control": { "mode": "open", "has_password": false },
  "attachments": { "enabled": true, "max_size": 26214400 },
  "limits": { "post_content": 4000 },
  "server": { "name": "Cove", "icon": null, "banner": null, "url": "oc-cove.nookara.cc", "owner": {} }
} }
```

the key is different for every connection, and has the address in it, so a validator made for one server can't be used on another one. then its the normal thing:

```json
{ "cmd": "auth", "validator": "...", "server_password": "only if it has one", "invite_code": "only if you have one" }
{ "cmd": "auth", "session": "the session_token from last time" }
```

you get `auth_success`, then `ready` with `user`, `session_token`, `channels`, `unreads` and `local_upload_token`. if that person isn't in the server yet, signing in joins it.

how our join settings map to yours:

| Ember | `mode` |
|---|---|
| anyone | `open` |
| password | `password` |
| invite only | `invite` |
| ask to join | `application` |
| list of people | `whitelist` |

if it doesn't work you get `auth_error` with `val` (text for the person), `mode`, and most of the time a `reason`: `banned`, `kicked`, `password_required`, `password_incorrect`, `invite_required`, `invite_invalid`, `not_whitelisted`, `application_required`, `application_pending` or `session_expired`.

for `application_required` send `{ "cmd": "application_submit", "message": "..." }`. if a mod accepts while they're still connected, they get `auth_success` and `ready` right away.

### names

- Rotur people keep their normal name and id
- everyone else is `name~home`, and their id is `<id>~<home>`. so `nat~nookara.cc`, `jake~chat.example.org`
- everyone has a `home_server` like `https://nookara.cc`, so your home server icon shows up
- everyone who isn't Rotur has `cracked: true` and a `profile` link on the server's own address, same format as the ones your servers already use. it has `display_name`, `pfp`, `banner`, `bio`, `pronouns` and `created`. your app doesn't draw the `banner` yet (see the wishlist)
- `nickname` is their display name, or just their name without the `~home` part, so your member list stays clean
- channels go by name in OC, but Ember can have two with the same name. the newer one gets a bit of its id on the end, like `general-4f2a`. `display_name` is always the real name

### what works

- **reading:** `channels_get` `channel_get` `roles_list` `emoji_list` `sticker_list` `messages_get` `messages_around` `message_get` `messages_batch` `messages_pinned` `messages_search` `pings_get` `unreads_get` `unreads_ack`
- **chatting:** `message_new` `message_edit` `message_delete` `message_pin` `message_unpin` `reaction_add` `reaction_remove` (`message_react_add` and `message_react_remove` too) `typing`
- **people:** `users_list` `users_online` `user_roles_get` `user_update` (nickname only) `user_leave` `status_get` `status_set`
- **mods:** `user_kick` `user_ban` `user_unban` `users_banned` `user_timeout` `report_create`
- **other:** `capabilities` `access_mode_get` `ping`

live stuff comes as the usual packets: `message_new`, `message_edit`, `message_delete`, `message_pin`, `message_unpin`, `reaction_add`, `reaction_remove`, `typing`, `user_join`, `user_leave`, `user_connect`, `user_disconnect`, `user_status`, `user_update`, `user_roles_set`, `channels_get`, `roles_list`, `emoji_list`, `sticker_list`, `server_update`, `unreads_update` and `rate_limit`.

`listener` is sent back on every answer. for things that change something, the event is the answer, you don't get it twice. sending the same `request_id` again doesn't post the message twice.

perms are worked out for whoever is asking. if you can send in a channel, its `send` is `["user"]`, if you can't its `["!user"]`.

### custom emojis and stickers

same format as yours: `<emoji:oc-cove.nookara.cc/4886718345>` and `<sticker:oc-cove.nookara.cc/4886718345>`. the pictures are at `https://<server>/emojis/<number>` and `https://<server>/stickers/<number>`.

our ids are normally like `e0123456789`, but your app only reads numbers, so we drop the first letter and turn the rest from hex into a number. you don't have to do anything with that, just treat it as an id.

### pictures

your app loads pictures through wsrv.nl, and wsrv.nl blocks every `.cc` domain. so nothing from nookara.cc would show. your app does load straight from servers the person added, so we send our pictures with the server's own address:

- `https://oc-cove.nookara.cc/uploads/...` for files on that homeserver
- `https://oc-cove.nookara.cc/picture/cdn.nookara.cc/...` sends you to the real one, only works for pictures on nookara.cc

### uploads

```
POST https://<address>/attachments/upload
local_upload_token = from ready
channel            = channel name
file               = the file
```

you get `{ "attachment": { "id", "name", "mime_type", "size", "url", "expires_at", "permanent" } }` back, and put it in `attachments` on `message_new`.

### what doesn't work yet

threads, voice, polls, slash commands, webhooks, and editing the server (channels, roles, emojis) from OC. we don't list those in `capabilities`. DMs aren't in this either.

---

## 2. Nookara accounts -> OC servers

this uses the home server thing you already have.

1. Ember connects to the OC server and gets the `validator_key` from the handshake
2. Ember checks that the key is for that server, then asks Nookara for a validator
3. Ember sends `{ "cmd": "auth", "home_server": "nookara.cc", "validator": "..." }`
4. the OC server reads `https://nookara.cc/.well-known/originchats` and checks the validator there
5. they're in, as `<id>~nookara.cc`

**what an OC server needs:** the version with home servers, and `nookara.cc` not blocked. thats it.

validators last 2 minutes and only work for that exact key. keys have to look like `originChats-https://<server>-<random>`, we say no to ones without an `https://` address since those would work anywhere.

things Ember hides on OC servers because they can't work there: push notifications, paid roles, signed messages and DMs. files are uploaded to Nookara and sent as a link.

---

## wishlist for OC

none of this is needed, everything above works without it. in order of how nice it would be:

1. **`nookara.cc` in `TRUSTED_DOMAINS`** (`src/lib/media/media-utils.ts`). one line, and Nookara people's pictures and links load everywhere in OC, not just on our servers
2. **banners on profile cards.** your app already gets the banner from our `profile` link and hands it to the card, but `bannerImageSrc` in rotur/ui (`src/profile/ProfileBits.tsx`) drops it for everyone with `cracked: true`. changing `if (user.cracked) return null;` to `if (user.cracked) return srcOverride || null;` should do it
3. **opening our invite links in OC.** if someone pastes a link to an Ember server, OC could offer to add it. we'd have to give you a way to look up the OC address from the link, which doesn't exist yet, so tell us if you want it
4. **addresses with a port or a path** (`chat.example.org/oc/cove`) in invite links, `<emoji:...>` and `<sticker:...>`. right now only a plain domain works there. this is for people who host their own Ember server and only have one domain
5. **emoji and sticker ids that aren't just numbers.** then nobody has to convert ids
6. **Ember servers in your discover page**, if you want them there

you don't need a special version of the app for any of this. the normal one already works.

## where the code is

- OC app -> Ember: `src/originchats/` in this repo. `map.js` translates, `conn.js` is one connection, `commands.js` is what the app can ask, `events.js` is what we send
- tests with examples of nearly everything: `test/originchats.test.js`
- the longer technical version: `PROTOCOL.md` §21
