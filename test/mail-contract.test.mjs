import { afterEach, expect, it, vi } from "vitest";
import { command } from "../cli/commands.mjs";
import { ImapSession } from "../src/imap";
import { handleRest } from "../src/rest";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const raw = new TextEncoder().encode([
    "From: Sender <sender@example.org>", "Reply-To: reply@example.org",
    "Message-ID: <child@example.org>", "References: <first@example.org>",
    "In-Reply-To: <first@example.org>", "Content-Type: text/plain; charset=utf-8", "", "a😀b",
  ].join("\r\n"));
  const session = {
    select: async () => ({ uidValidity: 1 }), examine: async () => ({ uidValidity: 1 }),
    fetchSize: async () => raw.length, fetchRaw: async () => raw,
    uidSearch: vi.fn().mockResolvedValue([1, 2]),
    fetchEnvelopes: async () => [{uid: 2, flags: [], headerBytes: raw, bodyStructure: null}],
    uidSetFlag: vi.fn(), uidMove: vi.fn(), logout: vi.fn(),
  };
  const open = vi.spyOn(ImapSession, "open").mockResolvedValue(session);
  const send = vi.fn().mockResolvedValue({status:"sent",replyCode:250});
  const saveDraft = vi.fn().mockResolvedValue({status:"saved",messageId:"<saved@test>"});
  const env = {
    ICLOUD_USER:"owner@example.org", ALLOWED_MAILBOXES:"INBOX,Archive", MAX_SEARCH_DAYS:"90",
    SEND_MAX_PER_DAY:"20", SEND_MAX_RCPTS_PER_DAY:"50", SEND_MAX_RCPTS_PER_MESSAGE:"5",
    SEND_MAX_BODY_BYTES:"65536", SEND_LEDGER:{idFromName:()=> "id", get:()=>({send, saveDraft})},
  };
  async function run(...args) {
    const {path, query, method, body} = command(args);
    const url = new URL(path, "https://proxy.test");
    for (const [k,v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    return handleRest(new Request(url, {method, body: JSON.stringify(body)}), env);
  }
  return {run, session, open, send, saveDraft};
}

it("reports limited search coverage even when attachment filtering empties the page", async () => {
  const {run, open} = fixture();
  expect((await run("search", "--before", "2000-01-01")).status).toBe(400);
  expect(open).not.toHaveBeenCalled();
  const response = await run("search", "--has-attachment", "--limit", "1", "--after", "2000-01-01");
  expect(await response.json()).toMatchObject({ window:{clipped:true}, messages:[], total:2, nextBeforeUid:2 });
});

it("limits text by code point and exposes reply metadata", async () => {
  const {run} = fixture();
  const response = await run("get","INBOX/1/2","--max-chars","2");
  expect(await response.json()).toMatchObject({
    untrustedEmailContent:{text:"a😀"}, textShortened:true, truncated:false,
    replyTo:[{address:"reply@example.org"}], inReplyTo:"<first@example.org>", references:["<first@example.org>"],
  });
});

it("uses the CLI identity and changes only the requested flag", async () => {
  const {run, session} = fixture();
  expect((await run("flag", "INBOX/2/2")).status).toBe(409);
  expect(session.uidSetFlag).not.toHaveBeenCalled();
  expect((await run("mark-unread", "INBOX/1/2")).status).toBe(200);
  expect(session.uidSetFlag).toHaveBeenCalledWith(2,"seen",false);
  expect((await run("archive","INBOX/1/2")).status).toBe(200);
  expect(session.uidMove).toHaveBeenCalledWith(2,"Archive");
});

it("keeps CLI draft, reply, forward and send on their intended routes", async () => {
  const {run, send, saveDraft} = fixture();
  const args = ["--to","reader@example.org","--body","Hi"];
  expect((await run("draft",...args,"--request-id","key")).status).toBe(201);
  expect(saveDraft).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  for (const op of ["reply","forward"]) expect((await run(op,"INBOX/1/2",...args)).status).toBe(200);
  expect((await run("send",...args)).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(3);
});

it("excludes unknown attachment states from both filters and reports incomplete coverage", async () => {
  const {run, session} = fixture();
  const structures = [
    '("application" "pdf" ("name") NIL NIL "base64" 12)',
    '("application" "pdf" NIL NIL NIL "base64" 12 NIL "broken")',
    null, "()", "(broken)", '("text" "plain" NIL NIL NIL "7bit" 42 1',
    '("text" "plain" NIL NIL NIL "7bit" 42 1)',
    '("application" "pdf" ("name" "test.pdf") NIL NIL "base64" 24)',
  ];
  session.uidSearch.mockResolvedValue(structures.map((_, i) => i+1));
  session.fetchEnvelopes = async () => structures.map((bodyStructure, i) => ({
    uid:i+1, flags:[], headerBytes:new Uint8Array(), bodyStructure,
  }));
  for (const [filters, expected] of [
    [[], [true, false, null, null, null, null, null, null]],
    [["--has-attachment"], [true]],
    [["--no-attachment"], [false]],
  ]) {
    const page = await (await run("search", ...filters)).json();
    expect(page.messages.map(m => m.hasAttachments)).toEqual(expected);
    expect(page.attachmentUnknownCount).toBe(6);
    expect(page.total).toBe(8);
  }
});
