# UTF-8 search terms

**Implemented 2026-12-22** on the [MailCTL parity branch](mailctl-parity.md).
The original probe and design notes below describe the pre-implementation state.

**Probe (2026-10-28).** A read-only probe against `imap.mail.me.com` accepted
`SEARCH CHARSET UTF-8` and synchronizing UTF-8 literals, responding with
`+ go ahead`, and matched non-ASCII terms (`TEXT "perché"` matched 159
messages) while rejecting an unknown charset. The server advertises neither
`UTF8=ACCEPT` nor `LITERAL+`, and its search matches whole words and word
prefixes rather than substrings. The roadmap's gate named the advertisement;
behaviour is what matters, so the recommendation is to accept the probe and
implement literal framing. That needs the owner's go-ahead: search is
ASCII-only today and refuses non-ASCII values with `invalid_criteria`.

**What**: Allow non-ASCII `from`/`subject`/`text` search values in `/v1/search`
and `search_mail`, instead of rejecting them with `invalid_criteria`.

**Why deferred**: No current need (owner's mail traffic is ASCII), and it
requires implementing IMAP literal continuation handling, which today's
minimal client doesn't do.

**Sketch**:
- `src/imap.ts`: implement literal syntax for SEARCH string args
  (`{N}\r\n<N bytes>`) and handle the server's `+ ` continuation-request line
  before sending the literal bytes. Currently the client only builds
  quoted-string commands via `quoteImapString`.
- Send `SEARCH CHARSET UTF-8 ...` instead of plain `SEARCH`; confirm
  `imap.mail.me.com` accepts `UTF-8` charset (most servers do).
- `src/rest.ts` / `src/mcp.ts` / validation layer: remove the ASCII-only
  rejection for `from`/`subject`/`text`, encode the literal as UTF-8 bytes.
- Add parser tests for literal framing in `test/imap-parse.test.ts`.
- Update README "Limitations" section to drop the ASCII-only line.

**Effort**: M
