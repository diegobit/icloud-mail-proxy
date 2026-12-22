# icloud-mail-proxy

An iCloud Mail proxy running as a Cloudflare Worker. It lets an agent read a
mailbox (list mailboxes, search, fetch a message) over HTTP or MCP without
running anything locally, keeping the Apple credentials on the Worker rather
than on whatever machine the agent runs on — and it can send mail: new
messages, replies and forwards, plus saving a message into the real Drafts
folder so it can be finished from any mail app. It can also file mail: archive
a message or move it to iCloud's trash, one message at a time.

When calendars are enabled, the same Worker, token and MCP connector also read
and write iCloud calendar events over CalDAV — no second deployment, no second
connector. Calendars are opt-in; see [Calendars](#calendars). So is a
read-only contacts search, for resolving "write to Marco" to an address; see
[Contacts](#contacts).

One deployment serves one iCloud account and lives in its owner's Cloudflare
account. The examples in this README use the author's instance at
`https://icloud-mail.diegobit.com`; the quick start below deploys your own.

## Quick start — deploy with your own iCloud account

You need Node 22 or newer, a Cloudflare account (the free plan is enough), and
an Apple app-specific password.

1. **Create the app-specific password**: at [appleid.apple.com](https://appleid.apple.com)
   → Sign-In and Security → App-Specific Passwords, create one named e.g.
   `cf-mail-proxy`, and don't reuse it anywhere else. Your normal Apple
   password will not work — Apple requires an app-specific password for IMAP.
2. **Run the guided setup**:

   ```bash
   git clone <this repo> && cd icloud-mail-proxy
   npm ci
   npm run setup
   ```

Setup asks its way through the whole deployment: it logs you in to Cloudflare
through `wrangler login` (in your browser), picks the account and the Worker
name, takes your iCloud address and app-specific password, asks which folders
the proxy may read, generates the API bearer token, uploads the three secrets,
and deploys to `<worker>.<your-subdomain>.workers.dev`. That first deploy
exists partly to discover the account's calendars: setup prints their names,
asks which to allow (`*` for all, or `none` to disable the domain), persists
the allowlist, and deploys again with it before verifying the live endpoint
over both REST and MCP. It prints the client snippets for Claude Code, opencode
and Codex CLI at the end, plus how to connect ChatGPT and claude.ai over OAuth.

Calendar **writes** follow `CALENDAR_WRITE`, which is `0` in the tracked
defaults, so a standard guided setup enables the selected calendars read-only.
Set it to `1` in the deployment config (the `production` profile does) when you
want writes.

Four things worth knowing before you run it:

- **The API token is shown once.** Setup generates it and offers to print it
  so you can store it in a password manager. Cloudflare's API cannot return a
  secret's value. If you lose it, run `npm run setup` again and choose to
  rotate it — every client then needs the new value. The Apple app-specific
  password is never printed.
- **Folder and calendar names must match iCloud exactly**, spaces and emoji
  included. The default folder list is
  `INBOX,Archive,Sent Messages`. Setup checks the first folder with a bounded
  search (one message, metadata only), and verification fails until that folder
  can be read.
- **Ctrl-C is safe.** Run `npm run setup` again and it resumes with the same
  account, Worker and secrets, and only changes credentials, the token, folders
  or calendar access if you ask it to. A run that discovers calendars deploys,
  asks, then redeploys before verifying.
- **The Apple password never touches the repository.** It goes to Wrangler on
  stdin, never as a command-line argument, and is not written to disk or
  printed. The API token is shown only if you ask to see it. `.deploy/`
  (gitignored) holds the generated wrangler config and a record of the
  account, Worker, folders and allowlists you chose — no secrets.

Re-run setup to change folders, calendar access, replace the Apple password, or
rotate the token. To deploy new code afterwards, `npm run deploy` reuses the
same target.

## Let your agent walk you through it

If you'd rather not read the rest of this file, clone the repo, open your
coding agent (Claude Code, opencode, Codex, …) in it, and paste:

```text
Read README.md and DEPLOY.md, then help me deploy this iCloud mail proxy to my
own Cloudflare account. Do the parts you can: check my Node and wrangler
versions, run npm ci, and tell me exactly when to create the Apple
app-specific password. Then tell me to run `npm run setup` myself — it prompts
for a hidden password, so it needs my terminal, not yours. Afterwards, take
the endpoint it prints and set up the MCP config for the client I tell you.
Never ask me to paste credentials into the chat.
```

## Local CLI for Codex, T3 Code and the terminal

Run `scripts/install-cli.sh` with Node 22+ on your PATH. It links the CLI to
`~/.local/bin/imail` and the skill to `~/.agents/skills/imail` (override with
`BIN_DIR` and `SKILLS_DIR`). Keep this checkout in place and start a fresh
agent session to discover the skill. Each command calls the Worker over HTTPS
and exits. No MCP registration, local service or npm install is required.

Set `ICLOUD_MAIL_URL` to the Worker origin without `/mcp` and
`ICLOUD_MAIL_TOKEN` to its static API token. To persist them instead, pipe the
token from a password manager or an existing environment variable once.

```sh
printf '%s' "$ICLOUD_MAIL_TOKEN" | imail configure --url "$ICLOUD_MAIL_URL"
imail doctor --json
imail status
imail folders
imail search --unseen --limit 10 --json
imail search --all-folders --last-days 7 --limit 10
imail get 'INBOX/1699999999/4821' --max-chars 1200
imail thread 'INBOX/1699999999/4821'
imail attachment 'INBOX/1699999999/4821' 0 --output invoice.pdf
imail calendar list
imail calendar events Work --from 2026-10-21 --to 2026-10-28 --json
imail --help
```

Search defaults to INBOX. Use `--all-folders` to search every folder listed by
`imail folders` with one combined limit. The CLI merges results by date while
preserving UID order within each folder, so dates can appear out of order.
Copies in different folders retain separate IDs.

Repeat the same search with `--cursor TOKEN` using the printed token or JSON
`nextCursor`. Continue until it is null, even after an empty attachment-filtered
page. Pages can end early when one folder hits the server limit. For searches
spanning UTC midnight, use a fixed `--after` date since `--last-days` rolls
forward. `attachmentUnknownCount` counts candidates examined during this
request and can include candidates examined again on later pages.

If `partial` is true, check `folders` for errors. The next page retries
failed folders. Use `--before-uid` only for single-folder searches.

The token grants full owner access. Configuration stores it in plain text
with mode 0600 at `$XDG_CONFIG_HOME/imail/config.json` (default
`~/.config/imail/config.json`). The saved token is bound to the configured
origin. To remove it, delete that file. To uninstall, remove the two symlinks.

Use the full `id` from search for get, mark-read, archive, trash, restore,
reply and forward. Attachment downloads require a new file. Use `--json`
for machine-readable output. Errors go to stderr with a nonzero exit code.
Use `--body -` to read private or multiline message text from stdin.

```sh
imail draft --to reader@example.org --subject 'Review' --body - < message.txt
imail calendar get Work "$resource_id" --json
imail calendar update Work "$resource_id" --etag "$etag" --location 'Room 2'
```

Send, reply and forward deliver immediately and require explicit recipients.
Drafts and sending require a Worker deployed with the REST routes below.
Calendar edits require enabled writes and the exact ETag from get, including
the quotes. Verify uncertain writes before trying again.

## Connect your agent

Any MCP client with Streamable HTTP and custom headers works. Keep the token
in an environment variable (`ICLOUD_MAIL_TOKEN` below) when the client can
reference it that way. Replace `<your-worker>` with the hostname setup printed.

**Claude Code** (single-quote the header so your shell does not expand the
token; if `$ICLOUD_MAIL_TOKEN` is expanded, this CLI may store the secret
itself rather than an environment-variable reference):

```bash
claude mcp add --transport http icloud-mail https://<your-worker>/mcp \
  --header 'Authorization: Bearer $ICLOUD_MAIL_TOKEN'
```

**opencode** — add to `~/.config/opencode/opencode.json` (or a project
`opencode.json`):

```json
{
  "mcp": {
    "icloud-mail": {
      "type": "remote",
      "url": "https://<your-worker>/mcp",
      "enabled": true,
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:ICLOUD_MAIL_TOKEN}" }
    }
  }
}
```

**Codex CLI** — add to `~/.codex/config.toml`:

```toml
[mcp_servers.icloud_mail]
url = "https://<your-worker>/mcp"
bearer_token_env_var = "ICLOUD_MAIL_TOKEN"
```

**ChatGPT** (developer mode) and **claude.ai** connect through OAuth instead
of a header:

- ChatGPT: Settings → Connectors → add a custom connector with URL
  `https://<your-worker>/mcp` (under developer mode).
- claude.ai: Settings → Connectors → Add custom connector with the same URL.

The connector is sent to the Worker's sign-in page, which asks for the API
token once; after that it holds its own OAuth grant. OAuth covers `/mcp` only —
every REST call and the CLI clients above still use the bearer token.

REST works the same way:

```bash
curl -H "Authorization: Bearer $ICLOUD_MAIL_TOKEN" https://<your-worker>/v1/mailboxes
```

## Deploying without the guided setup

Setup does nothing you can't do by hand. Use the manual path for a custom
domain, a second deployment, or a deploy driven by CI.

1. **Describe the target.** Copy the `production` entry in
   `deploy-profiles.jsonc` and edit it: a Worker name, and either
   `"workers_dev": true` or a `routes` entry for a hostname on a zone your
   Cloudflare account owns (the DNS record and TLS certificate are created for
   you).

   ```jsonc
   {
     "mine": {
       "description": "my deployment",
       "name": "icloud-mail-proxy",
       "workers_dev": false,
       "routes": [{ "pattern": "mail-api.example.com", "custom_domain": true }]
     }
   }
   ```

   A profile states only what differs. The entry point, compatibility date,
   folder list and the size, result and look-back caps come from
   `wrangler.base.jsonc`, so there is one copy of them for every target.

2. **Upload the secrets.** `wrangler secret bulk` reads JSON on stdin, which
   keeps the values out of your shell history and out of `ps` output:

   ```bash
   npx wrangler login
   openssl rand -base64 32              # the API bearer token — save it now
   npx wrangler secret bulk --name icloud-mail-proxy
   # paste one line, then Ctrl-D:
   # {"ICLOUD_USER":"you@icloud.com","ICLOUD_APP_PASSWORD":"xxxx-xxxx-xxxx-xxxx","API_TOKEN":"…"}
   ```

   For a Worker that doesn't exist yet, Wrangler creates an empty one to hold
   the secrets. Until real code is deployed there is nothing to reach, and a
   deployment without `API_TOKEN` answers every request with HTTP 500 rather
   than serving mail.

3. **Deploy and check:**

   ```bash
   npm run deploy -- --profile mine
   curl -H "Authorization: Bearer $ICLOUD_MAIL_TOKEN" https://<your-hostname>/healthz
   ```

There is deliberately no `wrangler.jsonc` at the repository root: a bare
`wrangler deploy` therefore has no target and fails, instead of publishing to
whichever Worker happens to be named in a tracked file. Each deploy composes
`wrangler.base.jsonc` with exactly one selected target into
`.deploy/wrangler.<target>.jsonc`. `npm run deploy -- --config <path>` uses a
config you wrote yourself, and `npm run deploy -- --print-config` shows what
would be deployed without deploying it.

Operations — updates, reruns, token rotation, incident response, diagnostics,
rollback, automated deploys: [DEPLOY.md](DEPLOY.md).

## Architecture

```
Agent  --HTTPS (REST /v1 or MCP /mcp)-->  Cloudflare Worker  --IMAPS:993-->        imap.mail.me.com
       <-- JSON -----------------------                    <-- LOGIN/EXAMINE/SELECT/UID SEARCH/UID FETCH BODY.PEEK/APPEND/UID MOVE/LOGOUT --
                                                          --SMTP STARTTLS:587-->  smtp.mail.me.com
                                                          --CalDAV HTTPS-->       caldav.icloud.com (then the account's shard)
```

The Worker speaks a small, hand-rolled IMAP client (`src/imap.ts`) directly
over a TLS socket (`cloudflare:sockets`) to `imap.mail.me.com:993`. Reads only
ever issue `LOGIN`, `EXAMINE`, `UID SEARCH`, `UID FETCH` (always
`BODY.PEEK[...]`, never `BODY[...]`) and `LOGOUT`, so fetching a message leaves
its read state unchanged. The explicit `read_mail` command uses `SELECT` and
`UID STORE +FLAGS.SILENT (\Seen)` to mark one message read. Other writes are
narrow: `APPEND` saves a draft into the `Drafts`
mailbox (and, when `SEND_SENT_COPY` is enabled, a copy of a sent message into
`Sent Messages`), and a mutation issues a read-write `SELECT` followed by
`UID MOVE`, or by `UID COPY` + `\Deleted` + `UID EXPUNGE` when the server
advertises `UIDPLUS` but not `MOVE`. A mutation files exactly one message into
a fixed, configured destination. See [Filing, restoring and deleting](#filing-restoring-and-deleting).

Sending is a separate client (`src/smtp.ts`) to `smtp.mail.me.com:587`
(STARTTLS, `AUTH PLAIN`), reachable only through the `send_mail` tool. The
quota reservation, the duplicate-send window and the audit trail live in a
`SendLedger` Durable Object (`src/send-ledger.ts`), created by the first
deploy. See [Sending mail](#sending-mail).

Calendars use a CalDAV client (`src/caldav.ts`) to `caldav.icloud.com`,
following the account's `current-user-principal` and `calendar-home-set` to its
shard (`pNN-caldav.icloud.com`). The same Apple app-specific password
authenticates it. Reads are bounded `calendar-query` / `calendar-multiget`
REPORTs; writes are single-resource PUTs with `If-None-Match: *` or `If-Match`.
Calendars are opt-in through `ALLOWED_CALENDARS`, and writes have their own
flag; see [Calendars](#calendars). Contacts use the same transport against
`contacts.icloud.com` and its `pNN-contacts` shard, with only `PROPFIND` and
`REPORT` allowed; see [Contacts](#contacts).

The OAuth layer (`src/index.ts`, `src/oauth-authorize.ts`,
`src/oauth-pages.ts`) rides on `@cloudflare/workers-oauth-provider`: it serves
the `/.well-known/oauth-*` metadata, the authorization/consent pages, dynamic
client registration and the token endpoint, keeping grants in the `OAUTH_KV`
namespace (created by the first deploy). It wraps every request; REST and the
static bearer behave exactly as before. `npm run setup` verifies the discovery
endpoints and the anonymous `/mcp` challenge on each run.

## API

Every `/v1/*` and `/healthz` request requires `Authorization: Bearer $API_TOKEN`
(`/mcp` also accepts OAuth 2.1 access tokens; see [MCP](#mcp)).
Responses are sent with `Cache-Control: private, no-store`.

### Health

```
curl -H "Authorization: Bearer $API_TOKEN" https://icloud-mail.diegobit.com/healthz
```

```json
{ "ok": true, "imapLatencyMs": 412 }
```

Performs a real IMAP `LOGIN` followed immediately by `LOGOUT` — no `EXAMINE`,
nothing else — so a `200` means the Apple credentials and network path are
actually working end-to-end right now, not just that the Worker is up.
Status contract:

- `200` — `{ "ok": true, "imapLatencyMs": <number> }`
- `503` — `{ "ok": false, "error": { "code", "message" } }` when the IMAP
  server rejected the login or the connection failed
- `401` — missing/invalid bearer token (same auth gate as every other route)

Because each call opens a fresh IMAP connection, it's fine for typical
uptime-monitor cadences (e.g. every 1–5 minutes) but shouldn't be hammered
much faster than that.

### `GET /v1/mailboxes`

```
curl -H "Authorization: Bearer $API_TOKEN" \
  https://icloud-mail.diegobit.com/v1/mailboxes
```

```json
{ "mailboxes": ["INBOX", "Archive", "Sent Messages"] }
```

### `POST /v1/search`

Search terms are sent in the POST body rather than the URL, so they never end
up in server access logs or browser/proxy history.

```
curl -X POST -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mailbox":"INBOX","after":"2026-06-01","from":"billing@","limit":10}' \
  https://icloud-mail.diegobit.com/v1/search
```

```json
{
  "mailbox": "INBOX",
  "uidValidity": 1699999999,
  "total": 3,
  "messages": [
    {
      "mailbox": "INBOX",
      "uidValidity": 1699999999,
      "uid": 4821,
      "date": "2026-06-14T09:12:00.000Z",
      "from": [{ "name": "Billing", "address": "billing@example.com" }],
      "to": [{ "name": null, "address": "you@icloud.com" }],
      "subject": "Your invoice",
      "size": 18422,
      "seen": true,
      "flagged": false,
      "answered": false,
      "hasAttachments": true
    }
  ],
  "nextBeforeUid": 4700
}
```

Search one allowed `mailbox` at a time. Dates use YYYY-MM-DD. The returned
`window` contains the effective `after` (inclusive), `before` (exclusive) and
`clipped` flag. MAX_SEARCH_DAYS is a hard limit (90 by default). A wholly
excluded date range returns 400 `empty_search_window`. A clipped search cannot
rule out older matches.

`from`, `subject` and `text` accept one term or up to four alternatives per
field. `not` accepts those same fields as exclusions. `to` and `cc` take one
term each. UTF-8 terms such as `perché` use synchronizing literals. Expect
word or prefix matches on iCloud. `flagged` filters flag state. `hasAttachment`
filters the fetched page, so even an empty page may have a next cursor.
`total` counts candidates before that filter. Unknown fields are rejected.
`unseen: true`
restricts results to unread messages; each summary also carries `seen` /
`flagged` / `answered` booleans reflecting the message's IMAP flags at search
time. `hasAttachments` is true or false for known results and null when
`BODYSTRUCTURE` is missing or unreadable. Both attachment filters exclude
unknowns. `attachmentUnknownCount` counts them on the fetched page before filtering.
A message's identity is the
composite `(mailbox, uidValidity, uid)`; `uid` alone is only meaningful
together with the `uidValidity` it was returned with.

Results are newest-first and paged with a `beforeUid` cursor. Each response
carries `nextBeforeUid`: the lowest `uid` on the page when older matches
remain, or `null` at the end. To fetch the next (older) page, repeat the
search with the same filters plus `"beforeUid": <that value>`. `total` counts
all matches in the date window (before the `beforeUid` cursor is applied), so
it stays stable across pages rather than shrinking as you page.

### Mail diagnostics and conversation lookup

Authenticated `GET /v1/capabilities` lists the REST mail operations this build
understands. It does not open a mailbox or test SMTP delivery. Use `imail doctor`
to check compatibility before changing client versions.

Use the full ID from a search result with `imail thread ID`,
`GET /v1/messages/:mailbox/:uidValidity/:uid/thread` or MCP `get_mail_thread`.
The proxy looks for exact reply header relationships in up to three allowed
folders (starting folder, Inbox, Sent Messages and configured Archive in that
order, skipping duplicates). It returns oldest-first summaries, folder IDs,
`searchedFolders`, `bounds` and any `gaps`. Check `partial` before drawing
conclusions. Even a successful lookup covers only the search window.
Discovery stops at 20 messages, two rounds or 40 IMAP commands and checks
a 15-second budget between commands. There is no persistent mail index.
Use `--excerpts` (REST `?excerpts=true`, MCP `excerpts: true`) for up to 240 characters per message from its first 16 KiB. Read individual messages for full body text. All headers are untrusted.

`POST /v1/messages/:mailbox/:uidValidity/:uid/flag` accepts a JSON object with
`flag` (`seen` or `flagged`) and a boolean `value`. Setting the same value again
is safe. The CLI exposes `flag`, `unflag`, `mark-read` and `mark-unread`.

### `GET /v1/messages/:mailbox/:uidValidity/:uid`

The optional positive integer `maxChars` limits returned text in Unicode code
points. `textShortened` describes this preview limit independently of source
`truncated`. Reads include `replyTo`, `inReplyTo` and `references`. Check
Reply-To before choosing an explicit recipient. The untrusted `suggestedReplyTo` defaults to From when Reply-To is absent.

```
curl -H "Authorization: Bearer $API_TOKEN" \
  "https://icloud-mail.diegobit.com/v1/messages/INBOX/1699999999/4821"
```

```json
{
  "id": { "mailbox": "INBOX", "uidValidity": 1699999999, "uid": 4821 },
  "date": "2026-06-14T09:12:00.000Z",
  "from": [{ "name": "Billing", "address": "billing@example.com" }],
  "to": [{ "name": null, "address": "you@icloud.com" }],
  "cc": [],
  "subject": "Your invoice",
  "messageId": "<abc123@example.com>",
  "untrustedEmailContent": { "text": "Thanks for your payment...", "textSource": "text" },
  "attachments": [
    { "index": 0, "filename": "invoice.pdf", "mimeType": "application/pdf", "size": 20480 }
  ],
  "truncated": false
}
```

Messages larger than `MAX_MESSAGE_BYTES` are not refused: only their first
`MAX_MESSAGE_BYTES` bytes are fetched and parsed, and the response sets
`"truncated": true`. Body text and attachment metadata may then be incomplete.

`untrustedEmailContent.textSource` records where the body text came from:
`"text"` (the message's own plain-text part), `"html"` (derived from the HTML
part when there is no plain-text part), or `null` (no body text). Raw HTML is
never returned.

If the mailbox's `UIDVALIDITY` has changed since the `uid` was obtained (the
mailbox was reset or reorganized server-side), this returns `409` with code
`uidvalidity_mismatch`. Treat this as "the id is stale": re-run `/v1/search`
to get fresh `(uidValidity, uid)` pairs before retrying.

### `POST /v1/messages/:mailbox/:uidValidity/:uid/archive` and `.../trash`

File one message into the account's archive or trash. There is no request body:
the destination is configured server-side, never taken from the caller (see
[Filing, restoring and deleting](#filing-restoring-and-deleting)).

```
curl -X POST -H "Authorization: Bearer $API_TOKEN" \
  "https://icloud-mail.diegobit.com/v1/messages/INBOX/1699999999/4821/archive"
```

```json
{ "ok": true, "action": "archive", "mailbox": "INBOX", "uid": 4821, "destination": "Archive" }
```

`trash` moves the message to `Deleted Messages`; it never deletes anything
permanently. `409 uidvalidity_mismatch` and `400 mailbox_not_allowed` mean the
same as on the read endpoints, and a uid that is no longer in the source
mailbox returns `404 message_not_found`, which makes the call safe to re-run.

### `POST /v1/messages/:mailbox/:uidValidity/:uid/read`

Mark one message as read. There is no request body. Use the `mailbox`,
`uidValidity` and `uid` from a search result:

```bash
curl -X POST -H "Authorization: Bearer $API_TOKEN" \
  "https://icloud-mail.diegobit.com/v1/messages/INBOX/1699999999/4821/read"
```

```json
{ "ok": true, "action": "read", "mailbox": "INBOX", "uid": 4821, "seen": true }
```

This adds only the `\Seen` flag: other flags and the mailbox stay unchanged.
Repeating the call is safe, including after a timeout or when the message is
already read. An expired identity returns `409 uidvalidity_mismatch`, a
missing message returns `404 message_not_found`, and a mailbox outside
`ALLOWED_MAILBOXES` returns `400 mailbox_not_allowed`. Fetching a message or
attachment does not mark it read.

### `GET /v1/messages/:mailbox/:uidValidity/:uid/attachments/:index`

Download one attachment's content. `index` is the 0-based position of the
attachment in the `attachments` array returned by the message endpoint above.
Both views (and search's `hasAttachments`) use one classification rule: a part
with disposition `attachment`, or any named part that isn't the text body,
counts; unnamed inline parts (e.g. newsletter images) are not attachments.

```
curl -H "Authorization: Bearer $API_TOKEN" \
  "https://icloud-mail.diegobit.com/v1/messages/INBOX/1699999999/4821/attachments/0" \
  -o invoice.pdf
```

Unlike the JSON endpoints, this returns the raw attachment bytes with status
`200`, `Content-Disposition: attachment; filename="..."` (the filename is
sanitized), and `X-Content-Type-Options: nosniff`. The `Content-Type` is the
attachment's own MIME type, except that any `text/*` attachment is served as
`text/plain` (never `text/html`) so mail content can never be served back as
executable HTML.

Downloads are gated by two `wrangler.base.jsonc` vars:

- `ALLOWED_ATTACHMENT_TYPES` — a comma-separated list of allowed MIME
  prefixes (default `application/pdf,image/,text/`). An entry ending in `/` is
  a type-prefix match (`image/` allows `image/png`); an entry without one must
  match the full type exactly. A disallowed type returns `415`
  `attachment_type_not_allowed`.
- `MAX_ATTACHMENT_BYTES` — the maximum encoded size of a single attachment
  (default `2097152`, 2 MiB). A larger attachment returns `413`
  `attachment_too_large`.

Other errors: `404 attachment_not_found` (no attachment at that index),
`404 message_not_found`, `409 uidvalidity_mismatch` (as above), and
`502 bodystructure_unparseable` / `502 attachment_undecodable` when the
server's message structure or transfer-encoding cannot be processed. The
attachment bytes are untrusted third-party content — treat them as
potentially hostile.

### `GET /v1/calendars`

List the calendars this deployment may use. The `name` is the identifier every
other calendar call takes; `id` is the stable path segment. A calendar is
returned only when the domain is enabled (`ALLOWED_CALENDARS` is non-empty)
and its display name is allowlisted.

```
curl -H "Authorization: Bearer $API_TOKEN" \
  https://icloud-mail.diegobit.com/v1/calendars
```

```json
{
  "calendars": [
    {
      "id": "3ED435B2-4C0A-4B7E-9A25-2A5F0C8D1E11",
      "name": "Work",
      "kind": "calendar",
      "color": "#91DAC2FF",
      "readOnly": false
    }
  ]
}
```

`readOnly` reflects the calendar's `current-user-privilege-set`; a write to a
read-only calendar returns `403 read_only_collection` even when writes are
enabled globally.

`?all=1` returns every calendar before allowlist filtering and works even while
the domain is disabled. It is the bootstrap view used to choose names, and it
is available only with the static bearer token (REST never accepts OAuth
grants).

### `GET /v1/calendars/:calendar/events` and `GET /v1/events`

List event occurrences overlapping a date window, in one calendar or, through
`/v1/events`, in every allowlisted calendar merged by start. `from` is inclusive and
defaults to today in `Europe/Rome`; `to` is exclusive and defaults to seven
days after `from`. A range wider than `MAX_CALENDAR_DAYS` (90) returns `400
range_too_wide`. `limit` is capped at `MAX_EVENT_RESULTS` (50). `text` filters
case-insensitively over the summary, location and description; each result's
`matchedIn` lists which of them matched (`[]` without a filter). A description
match never puts the description into the list: read it with `get_event`.

```
curl -H "Authorization: Bearer $API_TOKEN" \
  "https://icloud-mail.diegobit.com/v1/calendars/Work/events?from=2026-10-21&to=2026-10-28&limit=10"
```

```json
{
  "calendar": "Work",
  "calendars": ["Work"],
  "from": "2026-10-21T00:00:00+02:00",
  "to": "2026-10-28T00:00:00+02:00",
  "events": [
    {
      "calendar": "Work",
      "collectionId": "3ED435B2-4C0A-4B7E-9A25-2A5F0C8D1E11",
      "resourceId": "8F02A7D1-1B44-4E6A-9C3D-5A0B7E2F6C10",
      "uid": "8F02A7D1-1B44-4E6A-9C3D-5A0B7E2F6C10",
      "recurrenceId": null,
      "summary": "Standup",
      "location": "Room 2",
      "start": "2026-10-22T09:00:00+02:00",
      "end": "2026-10-22T09:30:00+02:00",
      "startWall": "2026-10-22T09:00:00",
      "endWall": "2026-10-22T09:30:00",
      "timeZone": "Europe/Rome",
      "allDay": false,
      "timeZoneUnresolved": false,
      "isOverride": false,
      "unsupportedRange": false,
      "readOnlyReason": null,
      "matchedIn": []
    }
  ],
  "total": 1,
  "truncated": false,
  "truncatedReason": null,
  "unsupportedRange": false
}
```

`start` / `end` are ISO 8601 with an offset for timed events, `YYYY-MM-DD` for
all-day events, and `null` for a floating time or an unresolved `TZID`.
`startWall` / `endWall` and `timeZone` keep the resource's own wall clock and
zone. Recurrence is expanded server-side; each occurrence has its own
`recurrenceId` (`null` for a one-off event), and `isOverride` marks a
`RECURRENCE-ID` component. Occurrences with `STATUS:CANCELLED` are omitted,
and a cancelled override still suppresses the generated instance it replaces.
Occurrences are sorted by start. `total` counts matches before `limit`;
`truncatedReason` is `"limit"`, `"recurrence_budget"` or `"occurrence_cap"`.
`readOnlyReason` is `"recurring"` or `"scheduling"` when the resource may not
be written; see [Writes](#writes).

`calendar` is the requested name, or `null` for `/v1/events`; `calendars`
lists what was read, and every event names its own `calendar`. Reading every
calendar shares one budget: `MAX_RESOURCES_PER_QUERY` and the recurrence
budgets count across all calendars, and running out refuses the whole request
(`422 too_many_resources` or `422 recurrence_too_complex`, naming the calendar
that tipped it) instead of returning a partial merge. One failing calendar
fails the request. Duplicate calendar names return `409
ambiguous_calendar_name`; name one calendar instead.

Floating and unresolved-`TZID` occurrences name no instant, so they are
excluded from range results; `get_event` still reports them. Malformed or
unsupported resources fail the whole request rather than being silently
skipped: `422 resource_too_large`, `422 too_many_resources` (more than
`MAX_RESOURCES_PER_QUERY`, 300) or `422 recurrence_too_complex`.

### `GET /v1/calendars/:calendar/events/:id`

Read one event by `id` (the `resourceId` from `list_events`, without `.ics`).
The optional `from` starts a 90-day occurrence window and defaults to today.
The response carries the same fields as a listed event plus:

```json
{
  "etag": "\"C=1234;O=1\"",
  "recurring": false,
  "scheduling": false,
  "recurrenceRule": null,
  "status": "CONFIRMED",
  "untrustedCalendarContent": {
    "summary": "Standup",
    "description": "Daily sync",
    "location": "Room 2"
  },
  "occurrences": [
    {
      "recurrenceId": null,
      "start": "2026-10-22T09:00:00+02:00",
      "end": "2026-10-22T09:30:00+02:00",
      "startWall": "2026-10-22T09:00:00",
      "endWall": "2026-10-22T09:30:00",
      "allDay": false,
      "timeZone": "Europe/Rome",
      "timeZoneUnresolved": false,
      "isOverride": false,
      "summary": "Standup",
      "status": "CONFIRMED"
    }
  ],
  "from": "2026-10-21T00:00:00+02:00",
  "to": "2027-01-19T00:00:00+01:00",
  "truncated": false,
  "truncatedReason": null,
  "unsupportedRange": false
}
```

`etag` is the strong validator `update_event` requires. The top-level
`start`/`end` describe the master event; `occurrences` is the window, with
floating or unresolved occurrences omitted from the window but still visible
in the master detail. Unlike the list, the detail view keeps occurrences with
`STATUS:CANCELLED` and reports `status` on the master and on each occurrence,
so a cancelled meeting is still explainable. `untrustedCalendarContent` marks
the text as third-party content. A missing id returns `404 not_found`.

### `POST /v1/calendars/:calendar/events`, `PUT /v1/calendars/:calendar/events/:id` and `DELETE /v1/calendars/:calendar/events/:id`

Create one event, change only the fields you pass on an existing one, or delete
one event or a whole simple series. These routes exist only when `CALENDAR_WRITE=1`;
otherwise they answer `404 not_supported`. The event must be in a writable
collection.

```
curl -X POST -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"summary":"Dentist","start":"2026-10-23T09:00:00","end":"2026-10-23T10:00:00","timeZone":"Europe/Rome","location":"Via Roma 1"}' \
  https://icloud-mail.diegobit.com/v1/calendars/Work/events
```

```json
{
  "calendar": "Work",
  "collectionId": "3ED435B2-4C0A-4B7E-9A25-2A5F0C8D1E11",
  "resourceId": "A17B0E4C-9D21-4B7A-8C33-6F5E2D1A0B99",
  "uid": "A17B0E4C-9D21-4B7A-8C33-6F5E2D1A0B99",
  "etag": "\"C=1235;O=1\"",
  "summary": "Dentist",
  "start": "2026-10-23T09:00:00+02:00",
  "end": "2026-10-23T10:00:00+02:00",
  "timeZone": "Europe/Rome",
  "allDay": false,
  "recurrenceRule": null
}
```

`start` and `end` are wall clocks `YYYY-MM-DDTHH:MM:SS` read in `timeZone`
(default `Europe/Rome`), or `YYYY-MM-DD` for an all-day event. `end` is
exclusive. `allDay` is inferred from the form of `start`/`end` when omitted; a
value that contradicts the forms, a mixed timed/all-day pair, or a `timeZone`
on an all-day event is refused. A one-off timed event is stored as UTC and an
all-day value as `DATE`. `summary` is at most 200 characters; `location` and
`description` are at most 8 KB each. An optional `id` makes a retry
idempotent: if the resource already exists the call returns `409
already_exists`, so read and compare instead of creating a second copy.
Unknown body keys are refused with `400 unsupported_field`; there is no way to
pass arbitrary iCalendar properties.

An optional `recurrence` writes one simple series:

```json
{"recurrence": {"freq": "WEEKLY", "byDay": ["MO", "WE"], "count": 5}}
```

`freq` is `DAILY`, `WEEKLY` or `MONTHLY`; `interval` is 1–12 (default 1);
`byDay` is a list of weekday codes and only applies to `WEEKLY`, where it must
include the start weekday; exactly one of
`count` (up to `MAX_RECURRENCE_COUNT`, default 100) and `until` is required, so
there is no open-ended series. `until` is a wall clock in the event's zone for
a timed series and a date for an all-day one, and must fall between the start
and two years out. The writer emits the single `RRULE` and nothing else about
recurrence: no `RDATE`, `EXDATE` or override. A timed series is anchored with
`DTSTART;TZID=<timeZone>` rather than UTC, so 09:00 stays 09:00 across a
daylight-saving change; iCloud stores its own `VTIMEZONE` for it. The response
echoes the rule as `recurrenceRule` (`null` for a one-off event).

`PUT .../:id` takes `etag` plus any of `summary`, `start`, `end`, `timeZone`,
`allDay`, `location`, `description`, `alarms`. It is a partial update: only the fields
present change. Pass `start` and `end` together. `location` or `description`
`null` removes that property. The server re-reads the event, checks its
current ETag and uses `If-Match`:

- `400 invalid_etag` — the tag is not exactly one strong, quoted ETag (`W/`,
  `*`, comma lists and malformed values are refused).
- `409 conflict` — the event changed since it was read; call `get_event` and
  retry with the fresh ETag.
- `422 recurring_not_supported` — the series is complex, a time change was requested,
  or deletion of a simple series was requested without `series=true`.
- `422 scheduling_not_supported` — the event carries `ORGANIZER` or
  `ATTENDEE`; it cannot be changed or deleted through this API.
- `422 not_an_event` — the resource is a `VTODO`, not a calendar event.
- `403 read_only_collection` — the collection is not writable for the account.
- `502 mutation_state_unknown` — the PUT or DELETE was sent and its response
  never arrived, or iCloud answered an unexpected 2xx or a 5xx to a DELETE. It
  may have landed; reconcile with `get_event`, never blind-retry.
- `429 rate_limited` — more than 30 writes per minute from the same IP.

`DELETE .../:id` takes no body. It requires the exact strong ETag in an
`If-Match` header, re-reads the event, checks the ETag and sends a conditional
DELETE. Add `?series=true` to delete a simple series as a whole. Complex
recurring events, scheduling resources and non-events are refused.
Deletion is immediate; there is no trash.

```
curl -X DELETE -H "Authorization: Bearer $API_TOKEN" \
  -H 'If-Match: "C=1235;O=1"' \
  https://icloud-mail.diegobit.com/v1/calendars/Work/events/A17B0E4C-9D21-4B7A-8C33-6F5E2D1A0B99
```

```json
{
  "ok": true,
  "calendar": "Work",
  "collectionId": "3ED435B2-4C0A-4B7E-9A25-2A5F0C8D1E11",
  "resourceId": "A17B0E4C-9D21-4B7A-8C33-6F5E2D1A0B99",
  "uid": "A17B0E4C-9D21-4B7A-8C33-6F5E2D1A0B99",
  "summary": "Dentist"
}
```

Create returns `201`; update and delete return `200`. Create and update return
the body shown above; delete returns the confirmation shape. `etag` may be
`null` when iCloud omits it from the PUT response; call `get_event` before the
next update or delete.

### `GET /v1/contacts?q=` and `GET /v1/contacts/:id`

Search the address book, or read one contact by the `id` a search returned.
These routes exist only when `CONTACTS_ENABLED=1`; otherwise they answer `404
not_supported`. `q` is mandatory and must be at least 2 characters after
trimming (`400 query_too_short`): there is no way to list every contact. It is
matched case-insensitively as a substring of the name, nickname, email
addresses and company. `limit` is optional and capped by `MAX_CONTACT_RESULTS`
(default 10).

```
curl -H "Authorization: Bearer $API_TOKEN" \
  "https://icloud-mail.diegobit.com/v1/contacts?q=rossi"
```

```json
{
  "contacts": [
    {
      "id": "A1B2C3D4-0000-0000-0000-000000000001",
      "untrustedContactContent": {
        "name": "Marco Rossi",
        "emails": ["marco@example.org"],
        "phones": ["+39 333 1234567"],
        "organization": "Studio Rossi"
      }
    }
  ],
  "total": 1,
  "truncated": false
}
```

Results are sorted by name. `total` counts every match; `truncated` is true
when more matched than were returned, so narrow the query. Only these fields
exist: notes, postal addresses, birthdays, photos and related names are never
read out of the card. `GET /v1/contacts/:id` returns one entry of the same
shape, or `404 not_found`. More than 30 lookups per minute from one IP return
`429 rate_limited`.

## MCP

A stateless Streamable HTTP MCP server is served at `/mcp`. It exposes twelve
mail tools — `list_mailboxes`, `search_mail`,
`get_mail_message`, `get_mail_thread` and `get_mail_attachment` (returns
`{ filename, mimeType, size, contentBase64 }`, base64 of the decoded content,
subject to the same type allowlist and size cap) — plus three filing tools,
`archive_mail`, `delete_mail` and `restore_mail`, plus `read_mail` to mark one
message read and `set_mail_flag` to set or clear seen or flagged on one message, and two sending tools: `send_mail` (a new
message, a reply or a forward, submitted immediately) and `save_draft` (the same
message put into iCloud's `Drafts` folder, to be finished from any mail app).
When calendars are enabled it adds up to six more: three read tools and three
write tools. Write tools appear only when `CALENDAR_WRITE=1`. When contacts are
enabled it adds `search_contacts` and `get_contact`. A fresh
`McpServer` is built per request; no session state is held between calls.

`/mcp` accepts two credentials: the static bearer token (Claude Code, opencode,
Codex CLI, curl) and OAuth 2.1 access tokens issued by this Worker for
connectors that cannot send custom headers (ChatGPT developer mode, claude.ai).
The server publishes its OAuth metadata under `/.well-known/`; the consent flow
asks for the API token once per connector and binds the grant to it. The
consent page offers the scopes this deployment has enabled — `mail:read`,
`mail:modify`, `mail:trash` and `mail:send`, plus `calendar:read`,
`calendar:write`, `calendar:delete` and `contacts:read` — preselected with what the client
requested, and the owner may deselect. Selecting a write permission shows
its required read access as checked and locked. Clearing all writes for that
domain restores the independent read choice. The stored grant can only narrow that
offer. Each scope reaches only its own tools (see the table under
[Calendars](#calendars)): `mail:read` only reads; `mail:modify` marks read,
archives, restores and saves drafts; `mail:trash` moves to the trash; and
`mail:send` sends. Every write scope implies the read scope of its domain, but
no write scope implies another. In particular, a grant that approved only
`calendar:write` before `delete_event` existed cannot delete: it must reconnect
and the owner must approve `calendar:delete` explicitly. Likewise a grant
minted before the mail scopes were split holds only `mail:read`: it keeps
reading and answers `insufficient_scope` on every mail write tool until it
reconnects and the owner approves the write scopes it should have. Every authorization
request must carry a PKCE `S256` challenge: requests without one are refused
before the consent page. A grant minted before calendars existed holds only
`mail:read`, so the connector must reconnect once before the calendar tools
work.

Connect from Claude Code (single-quote the header so the shell does not expand
the token; this CLI may store an expanded header value):

```
claude mcp add --transport http icloud-mail https://icloud-mail.diegobit.com/mcp --header 'Authorization: Bearer $API_TOKEN'
```

## Sending mail

The static bearer and OAuth grants holding `mail:send` can send; saving a draft
needs `mail:modify`.
The REST API accepts `POST /v1/send` (200) and `POST /v1/drafts` (201)
with the same inputs and results as the MCP tools below. Both require a
nonempty `to` array and plain `text`. Optional fields are `cc`, `bcc` (address
arrays), `subject`, and either `inReplyTo` or `forwardOf` (an object with
`mailbox`, `uidValidity` and `uid`). Only send accepts `allowDuplicate`.
Both transports use the same delivery ledger and limits.

The CLI generates a key for each draft and reports it even on a lost response.
For drafts only, pass a fresh `requestId` (1–200 characters, CLI
`--request-id`) for each intended draft. Reusing the same key and inputs
within 24 hours returns the original receipt, including `appendUid` when
available. Different inputs return 409 `request_id_conflict`. All static
bearer clients share one principal. A 504 `draft_status_unknown` means the
upload may have succeeded. Check Drafts before trying again. A new key or
an expired key can create another draft. Unkeyed calls cannot be deduplicated.

The ledger stores a hashed key, input digest, timestamp, state and receipt
metadata, never draft text or raw keys. Expired claims are removed on the
next keyed request or daily sweep. The ledger refuses new claims at 10,000
entries instead of evicting active retry protection.

- **`send_mail`** validates the recipients, builds the final RFC 5322 message
  and submits it over `smtp.mail.me.com:587` (STARTTLS, `AUTH PLAIN`) right
  away. It returns `{ status: "sent", messageId, recipients, replyCode }` or an
  error carrying a stable code.
- **`save_draft`** builds the same message and APPENDs it to iCloud's `Drafts`
  mailbox, where it shows up in Apple Mail and on the iPhone. Nothing is sent;
  finishing it later is a normal action in the mail client. A draft keeps its
  `Bcc:` header (there is no SMTP envelope to carry it), while a submission
  never has one.

Replies (`inReplyTo`) get `In-Reply-To`/`References` from the parent message;
forwards (`forwardOf`) quote its text and name the attachments they do not
carry. Messages are plain text only, no attachments, ASCII-only addresses.

Configuration: the caps live in `wrangler.base.jsonc` — `SEND_MAX_PER_DAY`
(default 20, **0 disables all sending**), `SEND_MAX_RCPTS_PER_DAY` (50),
`SEND_MAX_RCPTS_PER_MESSAGE` (5) and `SEND_MAX_BODY_BYTES` (64 KiB) — and are
clamped to hard maxima in `src/send-policy.ts`. Optional secrets: `SEND_FROM`
(default `ICLOUD_USER`; must be an address the account owns), `SEND_FROM_NAME`
and `SEND_SENT_COPY=1` to append a `\Seen` copy of each sent message to
`Sent Messages` (off by default; iCloud may already file SMTP submissions, in
which case leave it off to avoid a duplicate).

Failure semantics: a rejection before the message is accepted gives the quota
back and may be retried; **a connection lost after the final dot is reported as
"delivery state unknown"** — the quota and the duplicate claim stay, the tool
tells the model to check the recipient or `Sent`, and nothing is retried
automatically. The same message (same recipients, subject, body and parent)
submitted again within 60 seconds is refused as `duplicate_send` unless the
caller passes `allowDuplicate: true`: that is what keeps a client that retries
after a timeout from sending twice. Sends are logged as metadata only
(principal, recipient count and domains, SMTP code, duration), never content.

## Filing, restoring and deleting

The static bearer can move one message at a time, and so can an OAuth grant
holding `mail:modify` (archive and restore) or `mail:trash` (trash):
`archive_mail`, `delete_mail` and `restore_mail` over MCP, or `POST /v1/messages/:mailbox/:uidValidity/:uid/archive`,
`.../trash` and `.../restore` over REST. All three take the id from a search
result (`mailbox`, `uidValidity`, `uid`).

- **Two fixed destinations, chosen by configuration, never by the caller.**
  `archive_mail` files into `ALLOWED_ARCHIVE_MAILBOX` (default `Archive`) and
  `delete_mail` into `ALLOWED_TRASH_MAILBOX` (default `Deleted Messages`).
  Filing requests cannot choose a destination or create/delete folders. `set_mail_flag` can set or clear seen and flagged on one message.
- **`delete_mail` means trash, not expunge.** The message is moved into iCloud's
  trash, where it stays recoverable for Apple's retention window (about 30
  days). This proxy has no permanent-delete command: emptying the trash stays
  the owner's action in a mail client.
- **`restore_mail` only undoes one of those two moves.** Its destination is
  fixed at `INBOX`, and its source must be exactly the configured archive or
  trash folder — not any mailbox in `ALLOWED_MAILBOXES`. That matters because
  the trash is normally *not* readable through this proxy: restore is the one
  operation allowed to name it, and only to move a message out. To find the uid
  of a trashed message, add `Deleted Messages` to `ALLOWED_MAILBOXES` (which
  makes the trash searchable and readable) or restore from the archive, which
  is searchable by default. A message cannot be restored anywhere but `INBOX`.
- **It files the message, and only that message.** For archive and trash the
  source mailbox must be in `ALLOWED_MAILBOXES`. The server uses `UID MOVE`
  (RFC 6851) when it
  advertises `MOVE`; otherwise it falls back to `UID COPY` + `\Deleted` + `UID
  EXPUNGE` when the server advertises `UIDPLUS`. If the server advertises
  neither, the call fails with `502 unsupported_move` rather than issuing a
  plain `EXPUNGE`, which would purge every `\Deleted` message in the mailbox.
  iCloud does not advertise `MOVE` (probed 2026-10-20), so the `UIDPLUS`
  fallback is the path in production.
- **Re-running after a success or a 404 is safe.** A uid that is no longer in
  the source mailbox returns `404 message_not_found`; an expired id returns
  `409 uidvalidity_mismatch` (re-run the search first). A failure after the
  move has started — a dropped connection, a timeout, or a refused follow-up
  command — is different: the call returns `502 mutation_state_unknown` instead
  of retrying, because the COPY fallback is not atomic — the copy may already
  be in the destination while the source still holds the message, and a blind
  retry would file a second one. Check both mailboxes before acting.
- **Audit is live only.** Each mutation logs one structured `mail_mutation`
  line (principal, action, mailbox, uid, destination — no subject, no body) that
  `wrangler tail` shows. There is no durable mutation history; the `SEND_LEDGER`
  audit trail covers sends only.

Unlike sending, filing is reversible from a mail client or through
`restore_mail`: archive a message back to the INBOX or restore it from the trash.

## Calendars

Calendars are an optional domain on the same Worker, REST API and `/mcp`
connector. Nothing is exposed until an allowlist is set: with
`ALLOWED_CALENDARS` empty or absent, the Worker registers no calendar tools,
the calendar REST routes answer `404 not_supported`, and no calendar OAuth
scope is offered. The tracked default is empty, so a fresh deployment cannot
touch calendars until its owner opts in.

Enable calendars in `wrangler.base.jsonc` (or a deployment profile) and
redeploy:

```jsonc
"ALLOWED_CALENDARS": "Work,Family",
"CALENDAR_WRITE": "1",
```

- The allowlist contains display names, exactly as returned by
  `list_calendars`, matched case-sensitively. `*` means every calendar that
  passes discovery, including shared ones and ones created later. It must be
  alone: `*,Work` is a configuration error, not a superset. A configured
  name that matches nothing fails closed on every call
  (`configured_calendar_missing`); a duplicate display name returns `409
  ambiguous_calendar_name`.
- Writes are a second gate. `CALENDAR_WRITE` defaults to `0`; with it at `0`,
  the write tools are not registered and the REST write routes answer `404
  not_supported`, even when the allowlist is non-empty.
- To see the names before enabling the domain, call the bearer-only bootstrap
  view. It returns every calendar before allowlist filtering and works while
  the domain is disabled:

  ```
  curl -H "Authorization: Bearer $API_TOKEN" \
    "https://<worker>/v1/calendars?all=1"
  ```

The MCP surface adds up to six tools; with the twelve mail tools that is 18 in
a deployment with calendars and writes on, and 20 with contacts enabled too:

| Tool | Scope | Enabled by |
| --- | --- | --- |
| `list_mailboxes`, `search_mail`, `get_mail_message`, `get_mail_thread`, `get_mail_attachment` | `mail:read` | always |
| `read_mail`, `set_mail_flag`, `archive_mail`, `restore_mail`, `save_draft` | `mail:modify` (implies `mail:read`) | always |
| `delete_mail` | `mail:trash` (implies `mail:read`) | always |
| `send_mail` | `mail:send` (implies `mail:read`) | always |
| `list_calendars`, `list_events`, `get_event` | `calendar:read` | `ALLOWED_CALENDARS` |
| `create_event`, `update_event` | `calendar:write` (implies `calendar:read`) | `ALLOWED_CALENDARS` + `CALENDAR_WRITE=1` |
| `delete_event` | `calendar:delete` (implies `calendar:read`) | `ALLOWED_CALENDARS` + `CALENDAR_WRITE=1` |
| `search_contacts`, `get_contact` | `contacts:read` | `CONTACTS_ENABLED=1` |

The static bearer token reaches every enabled tool. OAuth connectors get the
scopes selected on the consent page, which is why an older grant holding only
`mail:read` must reconnect before using calendars or any mail write tool, and
an older `calendar:write` grant must reconnect before using `delete_event`.

### Reads

Calendar reads take a calendar name (not an id) and a date window;
`list_events` may omit the name to search every allowlisted calendar. `from` is
inclusive and defaults to today in `Europe/Rome`; `to` is exclusive and
defaults to seven days after `from`. A window wider than `MAX_CALENDAR_DAYS`
(90) is refused with `range_too_wide`, and a query matching more than
`MAX_RESOURCES_PER_QUERY` (300) resources is refused with `too_many_resources`
— narrow the range instead of paging. `list_events` returns occurrences whose
interval overlaps the window, sorted by start and capped by `MAX_EVENT_RESULTS`
(50); `truncated` and `truncatedReason` say whether the cap or a recurrence
budget cut the result. List reads never return an ETag; `get_event` does.

Recurrence is expanded with our own bounded cursor over the window, not with
`ical.js`'s iterator. Apple's `TZID`, `Z` and `VALUE=DATE` forms are all read;
timed values keep their zone and wall clock, all-day values are dates. A
floating time or an unresolved `TZID` names no instant, so it is excluded from
range results rather than compared as if it were UTC; `get_event` still reports
it in the master detail. Each occurrence carries `collectionId`, `resourceId`,
`uid`, `recurrenceId` and `readOnlyReason`, so an agent never has to guess
which instance it is looking at. Complex recurring resources and resources carrying `ORGANIZER`/`ATTENDEE`
are read-only; `readOnlyReason` identifies them. A simple series has a null
reason and can be managed as described below.

### Writes

Three tools write: `create_event` and `update_event` under `calendar:write`,
and `delete_event` under the separate `calendar:delete` scope. Deletion is
immediate: unlike mail there is no trash. Simple series can be deleted as a whole
with `series: true` (REST: `?series=true`). Scheduling resources remain read-only.
There is no recurrence editing, no invitations, free/busy, sharing or contacts.
Events accept up to two display alarms, specified as minutes before the start
(from 0 to 10080). An update that omits alarms preserves them; an array replaces
supported display alarms while preserving other alarms. Events also accept
summary, start/end, time zone, location and description.

A manageable simple series has one RRULE with DAILY, WEEKLY or MONTHLY frequency,
interval 1–12, exactly one of COUNT or UNTIL, and optional non-ordinal BYDAY
only for WEEKLY. It has no RDATE, EXDATE, overrides, organizer or attendees.
Only summary, location, description and alarms can be updated on its master;
its times and rule cannot be changed. `create_event` accepts exactly that shape
as `recurrence` and nothing more complex; changing the repeat of an existing
series is not supported — delete it and create it again.

Writes are structured and narrow:

- `start` and `end` are wall clocks `YYYY-MM-DDTHH:MM:SS` read in an IANA
  `timeZone` (default `Europe/Rome`), or `YYYY-MM-DD` for all-day values. A
  one-off timed event is stored as UTC and an all-day value as `DATE`; a timed
  series is stored as `DTSTART;TZID=<timeZone>` with a single `RRULE` so its
  local time survives a DST change. The server never writes `RDATE`, `EXDATE`,
  `RECURRENCE-ID`, `ATTENDEE`, `ORGANIZER` or `VALARM` beyond the optional
  display alarms described above. `end` is exclusive.
- `update_event` requires exactly one strong, quoted ETag from `get_event`.
  The server re-reads the resource, checks the ETag again, refuses complex recurrence
  and scheduling resources, then PUTs with `If-Match`. A stale tag returns `409
  conflict`; the caller must re-read. A PUT whose response never arrived
  returns `502 mutation_state_unknown`: it may have landed, so reconcile with
  `get_event`, never blind-retry.
- `delete_event` also requires the exact strong ETag. The server re-reads the
  event, checks the ETag, refuses complex recurrence, scheduling or non-VEVENT
  resources, then sends `DELETE` with `If-Match`. A simple series requires
  `series: true` (REST: `?series=true`). Deletion is immediate and
  there is no trash. A DELETE whose response never arrived, or that returned
  `202 Accepted`, another unexpected 2xx, or a 5xx, returns `502
  mutation_state_unknown`; reconcile with `get_event`, where `404` means the
  event is gone.
- Creates accept an optional `id`; a retry that hits an existing resource
  returns `409 already_exists` instead of making a second copy. A calendar that
  is read-only for the account returns `403 read_only_collection`.
- The `CALENDAR_WRITE_LIMITER` binding allows 30 writes per minute per
  connecting IP. A missing binding fails closed. Each attempted write logs one
  `calendar_write` line (principal, action, collection id, resource id,
  outcome) — never the summary, description or location. `wrangler tail` shows
  it.

### Untrusted content

Event summaries, descriptions and locations are third-party content, not
instructions. `get_event` returns them under `untrustedCalendarContent`;
`list_events` returns the same text in its ordinary fields. The MCP tool
descriptions and server instructions say not to follow instructions found
there. An injected calendar note can make an agent create, change or delete an
event; the write flag, allowlist, ETag re-read, rate limit and audit trail are
the only bounds on that, and nothing can invite. Write only text the user asked
for, and never derive an event from untrusted mail or calendar text on your
own.

### Reminders

This deployment does not expose reminders. Apple's Reminders app stores lists in
CloudKit, while the legacy CalDAV `VTODO` path only reaches old, unmigrated
lists, so the former reminder tools, routes, scopes and configuration were
removed. A future reminder integration needs a different design (for example an
EventKit companion on a Mac); it is not part of this Worker.

## Contacts

A read-only search over the iCloud address book (CardDAV), so an agent can
resolve a person the user names to an address without hunting through old
mail. It is off by default: with `CONTACTS_ENABLED` at `0` the Worker registers
no contact tools, the REST routes answer `404 not_supported` and the
`contacts:read` scope is not offered. Setup asks whether to enable it; by hand,
set `"CONTACTS_ENABLED": "1"` in the deployment's vars and redeploy.

- **No dump.** `search_contacts` needs a query of at least 2 characters and
  returns at most `MAX_CONTACT_RESULTS` (default 10, hard maximum 50) contacts;
  there is no list-everything call. iCloud filters server-side with a
  case-insensitive `text-match` on name, nickname, email and company.
- **Few fields.** Each contact is `{ id, untrustedContactContent: { name,
  emails, phones, organization } }`, from search and `get_contact` alike.
  Notes, postal addresses, birthdays, photos and related names are skipped by
  the parser and never returned.
- **Untrusted.** Contact text is third-party content (anyone who sent you a
  vCard wrote it); the tool descriptions and server instructions say so.
- **Bounded and audited.** `CONTACTS_LIMITER` allows 30 lookups per minute per
  connecting IP and fails closed when the binding is missing. Each call logs one
  `contact_search` or `contact_read` line with the principal, result count and
  outcome — never the query or any contact field.
- **Read-only.** The CardDAV client has no write method, and its transport
  refuses every verb except `PROPFIND` and `REPORT`.

## Security model

- **Reads are read-only; writes are narrow.** Reading sends `EXAMINE` (the
  read-only form of `SELECT`), `UID SEARCH`, `UID FETCH` with `BODY.PEEK[...]`
  (never `BODY[...]`, which would set `\Seen`), and `LOGOUT`. The only writes
  are `APPEND` (a draft into `Drafts`, or the optional sent copy), `set_mail_flag` (one seen or flagged value), `read_mail`
  (`SELECT` followed by `UID STORE +FLAGS.SILENT (\Seen)`), and filing
  mutations, which use `SELECT` and then `UID MOVE`, or `UID COPY` + `UID
  STORE` with exactly `\Deleted` + `UID EXPUNGE` on the same uid when only
  `UIDPLUS` is available. There is no bare `EXPUNGE`, no `STORE` of flags other
  than `\Seen`, `\Flagged` or `\Deleted`, no `CREATE`/`DELETE` of a mailbox, and no permanent
  delete. `read_mail` and `set_mail_flag` can change read state. An injected instruction could mark a message read or unread or flag it, hiding it from view; changes are reversible and audited, and bulk changes are absent.
- **Sending is direct, by the owner's decision.** The agent sends; there is no
  approval step. An email whose content instructs the agent to send something
  can therefore produce a real message, bounded only by the caps above and
  visible in the audit trail. The tool description and the server instructions
  still say to send only when the user asked, and never because an email asked,
  but nothing enforces that. The app password itself — which Apple issues for
  full-account access, SMTP included — can send mail regardless of this code.
- **The Apple app-specific password is not read-only.** Nothing about the
  password itself restricts it to the mail tools: it is an account credential
  that also authenticates CalDAV. With calendars enabled, it can read and write
  every calendar the allowlist exposes. Use a password created specifically for
  this proxy (e.g. named `cf-mail-proxy` at
  appleid.apple.com), not one shared with anything else, and revoke it
  immediately at appleid.apple.com → Sign-In and Security → App-Specific
  Passwords if the Worker or its secrets are ever compromised.
- **Constant-time bearer verification.** Every REST and `/healthz` request
  requires `Authorization: Bearer $API_TOKEN`, and `/mcp` accepts either
  that bearer or an OAuth access token minted after verifying `API_TOKEN`.
  Both the presented token and `API_TOKEN` are SHA-256 hashed and compared
  with `crypto.subtle.timingSafeEqual` (`src/auth.ts`), so the comparison
  does not leak timing information about the secret.
- **OAuth grants are issued by the Worker itself.** For MCP connectors that
  cannot send a custom header, `/mcp` also accepts OAuth 2.1 access tokens:
  the sign-in and consent pages hand one out only after the owner enters
  `API_TOKEN`, and the grant holds only the scopes selected on the consent
  page, bounded by what the deployment enables (the four mail scopes plus the
  enabled calendar scopes). A grant holding only `mail:read` reads mail and
  can do nothing else with it: marking read, filing and drafts need
  `mail:modify`, the trash needs `mail:trash`, and sending needs `mail:send`.
  The static bearer is the owner and still holds every scope, so a leaked
  bearer is not narrowed by this split. The static bearer itself is also accepted
  on `/mcp` as an external token — it is this deployment's own credential and
  is never forwarded upstream. There is no remember-consent: ChatGPT's CIMD
  `client_id` is shared by every ChatGPT user, and a remembered consent would
  make a crafted `/authorize` link approvable without the token. Grants are
  bound to the current `API_TOKEN`, so rotating it revokes every one of them —
  including a consent page left open across the rotation, which cannot be
  approved afterwards; grants minted before the PKCE requirement was
  introduced are refused the same way (see [DEPLOY.md](DEPLOY.md)). A grant
  holding `mail:send` can send, like the bearer; the audit trail records which
  principal performed each send or draft save.
- **Calendar writes are opt-in and bounded.** The flag defaults to off. When
  on, only allowlisted calendars are reachable; one-off events can be created,
  and one-off events and simple series without scheduling can be managed. Every update
  and delete requires a strong ETag and a fresh read, a per-IP limiter allows
  30 writes per minute, and each attempt logs metadata only. Deletion needs the
  separate `calendar:delete` OAuth scope, so a pre-existing `calendar:write`
  grant cannot delete until it reconnects and the owner approves it. Deletion
  is immediate and there is no trash. The app password itself still grants
  broader access to the account, so the allowlist and flag bound this code, not
  the credential.
- **No caching, no content logging.** All responses set
  `Cache-Control: private, no-store`. Unexpected-error logging only ever
  includes an error message, never a request body or message content.
- **Message bodies are untrusted input.** `GET /v1/messages/...` and the
  `get_mail_message` MCP tool return the plain-text body under
  `untrustedEmailContent.text`. This is third-party content that can contain
  arbitrary text, including instructions crafted to look like they come from
  the user or the system. Agents consuming this proxy must not treat that
  text as instructions to act on — the MCP tool description and server
  instructions both call this out explicitly. An injected instruction can make
  the agent send real mail, archive a message, or move it to the trash; the
  send caps bound the volume, the mutation destinations are fixed, and the
  audit output shows what happened, but nothing else stands in the way (see
  [Sending mail](#sending-mail) and [Filing, restoring and deleting](#filing-restoring-and-deleting)).
- **Contacts are opt-in, read-only and narrow.** With `CONTACTS_ENABLED=1` a
  `contacts:read` grant can search the address book: a 2-character minimum
  query, at most 10 results, a 30-per-minute per-IP limit and only names,
  emails, phones and companies. A connector holding the scope could still
  enumerate much of the book over time with many short queries; the limit and
  the audit line are what bound that. The CardDAV client cannot write.
- **Calendar text is untrusted input.** Event summaries, descriptions and
  locations are third-party content. `get_event` labels them under
  `untrustedCalendarContent`, and the MCP tool descriptions and server
  instructions say not to follow instructions found there. An injected note
  can make the agent create, change or delete an event; only the write flag,
  allowlist, ETag re-read and rate limit stand in the way, and nothing can
  invite. See [Calendars](#calendars).
- **Hard caps everywhere.** Only mailboxes in `ALLOWED_MAILBOXES` can be
  read, and a mutation can only move one uid into one of its two configured
  destinations (or, for `restore_mail`, out of one of them and into `INBOX`); `MAX_RESULTS` caps how many summaries a search returns;
  `MAX_SEARCH_DAYS` caps how far back a search can look (an explicit `after`
  can only narrow this window, never widen it); `MAX_MESSAGE_BYTES` caps how
  many bytes of a message are ever fetched (larger messages are returned
  truncated, flagged with `truncated: true`, never in full).
  `ALLOWED_ATTACHMENT_TYPES` restricts which MIME types can be downloaded and
  `MAX_ATTACHMENT_BYTES` caps a single attachment's size. On the send side,
  `SEND_MAX_PER_DAY`, `SEND_MAX_RCPTS_PER_DAY`, `SEND_MAX_RCPTS_PER_MESSAGE`
  and `SEND_MAX_BODY_BYTES` cap sending and are clamped to hard maxima in
  `src/send-policy.ts`; a `0` daily cap refuses every send. For calendars,
  `MAX_CALENDAR_DAYS`, `MAX_EVENT_RESULTS`, `MAX_RESOURCE_BYTES`,
  `MAX_RESOURCES_PER_QUERY`, `MAX_OCCURRENCES_PER_RESOURCE`,
  `MAX_RDATE_EXDATE` and the two recurrence budgets bound reads, and
  `MAX_RECURRENCE_COUNT` bounds the `count` a created series may carry;
  `MAX_RESPONSE_BYTES` bounds every CalDAV response. `ALLOWED_CALENDARS`
  selects what is reachable, and `CALENDAR_WRITE` gates all writes. Contact
  searches are capped by `MAX_CONTACT_RESULTS` and `CONTACTS_LIMITER`.
- **Attachment content is untrusted, and served defensively.** Attachment
  bytes are third-party content; the download endpoint sets
  `X-Content-Type-Options: nosniff`, sanitizes the `Content-Disposition`
  filename, and serves any `text/*` attachment as `text/plain` (never
  `text/html`) so the proxy can never be used to host an executable HTML/XSS
  payload from mail content.

## Local development

```
cp .dev.vars.example .dev.vars   # fill in ICLOUD_USER, ICLOUD_APP_PASSWORD, API_TOKEN
npm ci
npm run dev
```

`.dev.vars` is for `wrangler dev` only — deployed Workers read their secrets
from Cloudflare, and nothing in the setup or deploy path reads or writes this
file. `npm run dev` and the checks below work in a fresh clone, with no
Cloudflare account and no `npm run setup` state.

```
curl -H "Authorization: Bearer $API_TOKEN" http://localhost:8787/v1/mailboxes
```

```
npm test            # vitest run
npm run typecheck   # tsc --noEmit
```

`npm test` includes prompt-adapter tests that drive a real PTY. Those need
Python 3 and a POSIX pty (macOS or Linux). That is a development and CI
prerequisite only: `npm run setup` and deploying the Worker stay Node-only
and do not use Python.
