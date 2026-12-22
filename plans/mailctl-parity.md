# Mail parity for agents

Implemented on `plan/mailctl-parity` on 2026-12-22. Email only. Awaiting live acceptance and rollout.

## Verification record

- Merged main at 7722c46 with the roadmap at 6ecdc26. Implemented sections 1–5, including UTF-8 literal framing, optional thread excerpts and generated CLI draft keys. Kept the deferred items below out of scope.
- Type checking, Worker bundle dry run and all 955 tests in 51 files passed on Node 24. Tests include a scripted IMAP server and in-memory SQLite recovery after a draft response is lost and the parent moves.
- Before rollout, the configured Worker passed the read-only IMAP health check and returned three folders. It returned 404 for capabilities. Its supported operation set remains unknown. No production changes, live mail writes or client installs were made.
- Direct IMAP credentials were unavailable for the new header search probe. Before general rollout, exercise a known thread on a test deployment. Confirm exact matches, unchanged Seen flags and returned coverage within 40 discovery commands and 15 seconds. The time budget is checked between commands. If iCloud refuses header search, expect a partial result with gaps. Verify a disposable draft and reversible flag change only in an authorized mailbox. Roll out Worker before CLI.

Keep the Worker as the primary service. An agent on Linux should be able to find a conversation, understand the latest reply, file it or prepare one draft, even while the Mac is asleep. [MailCTL](https://github.com/viticci/mailctl) sets a useful standard for these workflows. Its [MacStories introduction](https://www.macstories.net/stories/introducing-three-new-apple-clis-and-mcp-servers-notesctl-mailctl-and-photoctl/) also describes features that depend on Apple Mail's local data. Keep those on the Mac.

## Review decisions

Gemini 4 Neon and Claude Opus 5.6 independently recommended keeping the proxy, reconciling the branches first and prioritizing safe draft retries, threads and UTF-8 search. Gemini highlighted terminal safety and searching all folders. Opus highlighted silent date clipping, ambiguous draft saves and host privileges. Move diagnostics up because they expose client and Worker mismatches. Defer general cross-folder search until we see how often a thread view leaves a gap.

## Opus 5.6 review decisions

Use an on-demand doctor, with no extra preflight on writes. Check the live Worker contract before rollout. Keep MAX_SEARCH_DAYS as a hard cap on searches and thread discovery, report gaps for older parents, and reject wholly out-of-window queries. Only From, Subject and Text repeat or support exclusions. To and Cc stay scalar. Keep flag updates idempotent without an extra verification read. Prioritize draft recovery before UI polish.

Claim the validated request before fetching a parent. Return the original message ID on replay even if the parent moved. Release on compose failure. Treat unconfirmed writes after upload starts as unknown even without a key, except for tagged rejections. Never prune interrupted claims as safe retries. Generate a CLI draft key and show it on errors. Test lost responses, moved parents and failed composition.

## Release 1 — Make the existing features dependable

### 1. Reconcile the two branches first (small)

At review time, main (7722c46) owns the imail CLI, skill, shared compose schema and REST send and draft routes. The roadmap branch (6ecdc26) owns the scope split, richer filters, single-message flags and other changes documented in the [previous roadmap](feature-gap-roadmap.md). A trial merge conflicts in README.md and src/rest.ts. Neither snapshot alone represents the target. The last deployment record does not establish today's live version.

- Integrate both histories on a review branch. Preserve main's bearer compose routes and shared validation, the roadmap's OAuth guards and its calendar and contacts changes. Inspect the automatic MCP merge too. Delete the contradictory list of “only accepted” search keys in the README.
- Test the actual CLI request builder against the Worker router with fake upstreams. Cover search, get, draft, reply, forward, send and archive. Verify that a read-only OAuth client cannot mutate and that the REST bearer still works. Run both branches' regression suites together.
- Add an authenticated, read-only capability report and `imail doctor --json`. Show version information, supported operations and actionable mismatches. Reuse health and mailbox checks. On older Workers report unknown capabilities. Never probe by writing or print credentials, addresses or message content. Distinguish an unreachable service from a missing feature.

**Exit test** — doctor reports an old Worker without attempting compose. A matched pair saves one fixture draft in a separate compose test. No diagnostic attempts an APPEND or SMTP submission.

### 2. Bring imail up to the Worker (small to medium)

- Expose the existing `setMailFlag` through a strict REST POST ending in `/flag`. Reuse the full mailbox, UIDVALIDITY and UID identity. Add `imail flag`, `unflag` and `mark-unread`. Preserve `mark-read`. Use explicit desired state, never toggle. Keep MCP's `set_mail_flag` under `mail:modify`.
- Expose To, Cc, exclusions, flagged, attachment presence and repeated alternatives in cli/commands.mjs. Compile to the existing structured fields. Add a CLI-only `--last-days 7` with documented UTC date semantics. Reject conflicting dates. Skip a second search language.
- Return effective date bounds and whether a requested range was clipped in src/core.ts. Keep the 90-day default. Explain that attachment filtering runs after paging and total counts candidates. An empty page with a cursor must still offer the next page. Keep human output concise and JSON stable.
- Escape terminal controls and Unicode direction overrides in human output, including filenames and errors. Escape unsafe characters in serialized JSON while preserving round-trip values. Test a misleading attachment name and a subject containing terminal escapes.
- Expose Reply-To and validated message identifiers on reads. Add a text character budget independent of the existing byte cap and distinguish shortened output from an incomplete source. Show suggested reply recipients separately. Keep recipients explicit on writes and never infer recipients from quoted text.

**Exit test** — find a flagged invoice from the last week even when the first page contains no attachments. Mark it unread without losing its flag. Show the effective window for a year-old query. Verify stale IDs fail and previews leave Seen unchanged.

### 3. Make draft retries safe (medium)

Today src/send-ledger.ts treats every APPEND error as failure. A disconnect after upload can leave a real draft. Fix this before adding more ways to compose.

- Add optional `requestId` to draft REST, MCP and CLI. In the existing SendLedger atomically claim a key per account, authenticated principal and operation (all static bearer clients share one principal) before APPEND. Compare a digest of stable inputs including recipients, Bcc, text and parent identity. Exclude generated timestamps and IDs. Keep only the digest, state and minimal result for a documented retry window (proposed 24 hours). Bound key length, entry count and retention.
- Same key and input returns the recorded outcome. Changed input conflicts. Concurrent requests share one claim. A definite refusal can be retried. After possible acceptance, report `unknown`, preserve the claim and direct the caller to check Drafts. Treat interrupted in-flight claims conservatively. Never re-append automatically. Report APPENDUID when available without granting new read access to Drafts.
- Keep existing SMTP duplicate and quota controls. Defer send request IDs until the draft pattern is proven. Distinguish server acknowledgement from independently verified state. A failed verification must not trigger a repeat write.

**Exit test** — simulate concurrent requests, changed payload, expiry, process interruption, tagged rejection and disconnect after upload. Exactly one APPEND occurs for retries within the window after possible acceptance. No body or raw key appears in logs.

## Release 2 — Read a conversation from one search hit

### 4. Bounded thread view (medium to large)

Start with a read-only iCloud probe on known test messages. Check UID SEARCH HEADER for Message-ID, References and In-Reply-To, including folded headers, cross-folder replies and near matches. Measure commands and elapsed time on the deployed Worker tier. Treat server matches as candidates and compare parsed IDs exactly.

- Add `get_mail_thread` under `mail:read`, a matching REST GET and `imail thread ID`. Start from the existing composite ID. Fetch headers with PEEK, follow parent references and find replies within allowed Inbox, Sent and Archive folders. Reuse one session where possible. Validate each selected mailbox's UIDVALIDITY. Never join by subject alone.
- Return oldest-first summaries, short optional excerpts and full IDs for individual reads. Collapse duplicate copies only when identity is reliable, retaining their folder IDs. Break cycles. Treat all headers and excerpts as untrusted. Keep the search window and folder policy. Start with three folders, 20 messages, two expansion rounds and a shared command, time and output budget tuned by the probe.
- Return searched folders, bounds and reasons for partial results. A missing ancestor, timeout or unsupported header search must never look like a complete conversation. If discovery is unreliable or expensive, ship the known parent chain with explicit gaps. Do not build a persistent mail index.

**Exit test** — one call from an inbox hit shows the user's sent reply and archived parent. Fixtures cover identical subjects from unrelated senders, duplicate IDs, loops, stale IDs, inaccessible folders, absent headers and exhausted budgets. Seen flags stay unchanged.

### 5. Italian search (medium, independent of threads)

The [existing probe](utf8-search.md) succeeded with synchronizing literals despite missing capability advertisements. Recommend reopening the previous decision if accented searches matter. Preserve the ASCII path. Implement byte-counted UTF-8 literals with continuation handling for all supported text filters, including alternatives and exclusions. Reject control characters. Test multiple literals, failed continuations, split packets and accented terms such as `perché`. Document observed word and prefix matching. Keep ASCII-only behavior if the transport work proves disproportionate.

## Stop here unless a real workflow needs more

| Candidate | Reopen when | Smallest worthwhile version |
| --- | --- | --- |
| Per-host access | Before distributing owner credentials to less-trusted machines | Revisit [token scoping](token-scoping.md). Prefer scoped OAuth where supported. The static bearer has every scope and mail:modify includes filing as well as drafts. Test denied actions on both interfaces. |
| Draft attachments | People repeatedly switch to Mail just to add a file | Opt-in draft only, one explicitly selected file, hard encoded and decoded size caps, allowed MIME types, safe filename and digest in the retry claim. Require mail:modify plus a new attachment permission for OAuth. No URLs, automatic forwarding, persistent staging or SMTP attachments. Start with CLI and REST if MCP needs experimental uploads. |
| More filing destinations | The same folder is requested repeatedly | Add configured aliases for allowed destinations, one message per action. Keep Trash behind its existing scope. Return the destination ID when known. |
| Batch operations | Measured round trips dominate triage | Start with bounded CLI iteration and per-ID results for idempotent flag changes. Stop on uncertain results. No bulk trash or send. |
| Cross-folder search | Thread lookup still leaves frequent manual searches | Fan out in the CLI with separate cursors, coverage and limits per folder. Avoid a new global pagination protocol. |

Keep the [previous exclusions](feature-gap-not-planned.md) for arbitrary mailbox management, permanent deletion, HTML composition and sending an existing draft. Leave Apple Intelligence categories, summaries, Remind Me, Mail rules and multi-account access to MailCTL. Leave templates to the caller. Skip background MCP jobs and a local cache unless measurements justify them.

## Release checks

- For each slice run `npm test`, `npm run typecheck` and `npm run check:bundle`. Use fake IMAP and SMTP for failure cases. Test refusals before upstream work, redacted errors, backwards compatibility and tool authorization. Update scripts/lib/verify.mjs when the tool set changes.
- Keep README, CLI help, imail skill, MCP instructions, scope descriptions and security notes aligned. Include one end-to-end example using a search result ID. Default to a draft when asked to prepare mail. Send only on explicit instruction.
- Roll out the Worker before clients. Check capabilities with old and new clients, verify read-only operations, then use a disposable draft and reversible flag change for authorized live acceptance. No external send is required. Record deployed revision, limits, timings and remaining gaps. Keep the prior Worker and CLI revisions available for rollback and make ledger changes additive.
