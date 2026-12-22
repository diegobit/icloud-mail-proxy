import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "../cli/commands.mjs";
import { configure, execute } from "../cli/client.mjs";

let dir, fetchMock;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "imail-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("ICLOUD_MAIL_URL", "");
  vi.stubEnv("ICLOUD_MAIL_TOKEN", "");
  fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  configure("https://proxy.test", "secret\n");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("searches by POST and round-trips composite IDs", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ mailbox: "A/B", uidValidity: 12, uid: 3 }] }));
  const req = command(["search", "two", "words", "--folder", "A/B", "--before-uid", "4", "--unseen", "--json"]);
  const { messages: [{ id }] } = await execute(req);
  expect(fetchMock).toHaveBeenCalledWith(new URL("https://proxy.test/v1/search"), expect.objectContaining({
    method: "POST", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer secret" }),
  }));
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ mailbox: "A/B", text: "two words", beforeUid: 4, unseen: true });
  expect(command(["get", id]).path).toBe("/v1/messages/A%2FB/12/3");
  for (const cmd of ["mark-read", "trash", "archive", "restore"]) {
    expect(command([cmd, id])).toEqual({ path: "/v1/messages/" + id + "/" + (cmd === "mark-read" ? "read" : cmd), method: "POST" });
  }
});

it("keeps attachments private and refuses overwrites", async () => {
  const output = join(dir, "file");
  const req = command(["attachment", "INBOX/1/2", "0", "--output", output]);
  fetchMock.mockImplementation(() => new Response(new Uint8Array([0, 255])));
  await execute(req);
  expect([...readFileSync(output)]).toEqual([0, 255]);
  expect(statSync(output).mode & 0o777).toBe(0o600);
  await expect(execute(req)).rejects.toMatchObject({ code: "EEXIST" });
});

it("requires explicit recipients and separates drafts from immediate delivery", () => {
  const args = ["--to", "a@b.org", "--to", "c@d.org", "--body", "-"];
  const id = "Sent%20Messages/10/20";
  const ref = { mailbox: "Sent Messages", uidValidity: 10, uid: 20 };
  const draft = command(["draft", "--forward-of", id, ...args], () => "text");
  expect(draft).toMatchObject({ path: "/v1/drafts", body: { forwardOf: ref, text: "text", to: ["a@b.org", "c@d.org"] } });
  expect(command(["reply", id, ...args], () => "reply")).toMatchObject({ path: "/v1/send", body: { inReplyTo: ref } });
  expect(() => command(["reply", id, "--body", "hi"])).toThrow();
  expect(() => command(["draft", "--allow-duplicate", ...args])).toThrow();
  expect(() => command(["trash", "../1/2"])).toThrow();
});

it("preserves event IDs, fields and strong ETags", async () => {
  const etag = '"C=1"';
  const base = ["A/B", "abc", "--etag", etag];
  expect(command(["calendar", "create", "Work", "--start", "2026-01-01", "--end", "2026-01-02", "--summary", "Holiday"]))
    .toMatchObject({ method: "POST", body: { summary: "Holiday" } });
  expect(command(["calendar", "update", ...base, "--location", ""])).toMatchObject({ method: "PUT", body: { location: null, etag } });
  await execute(command(["calendar", "delete", ...base]));
  expect(fetchMock).toHaveBeenCalledWith(new URL("https://proxy.test/v1/calendars/A%2FB/events/abc"),
    expect.objectContaining({ method: "DELETE", headers: expect.objectContaining({ "If-Match": etag }) }));
  expect(() => command(["calendar", "delete", "Work", "id"])).toThrow();
});

it("binds saved tokens to one origin and never retries ambiguous writes", async () => {
  expect(statSync(join(dir, "imail/config.json")).mode & 0o777).toBe(0o600);
  expect(() => configure("http://proxy.test", "secret")).toThrow();
  vi.stubEnv("ICLOUD_MAIL_URL", "https://other.test");
  await expect(execute(command(["status"]))).rejects.toThrow("No token");
  expect(fetchMock).not.toHaveBeenCalled();
  vi.stubEnv("ICLOUD_MAIL_URL", "");
  fetchMock.mockRejectedValueOnce(new Error("timeout"));
  await expect(execute(command(["send", "--to", "a@b.org", "--body", "hi"]))).rejects.toThrow("unknown");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("reports an old Worker using only authenticated reads", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ok:true}))
    .mockResolvedValueOnce(Response.json({mailboxes:["private"]}))
    .mockResolvedValueOnce(Response.json({error:{code:"not_found"}},{status:404}));
  const report = await execute(command(["doctor"]));
  expect(report).toMatchObject({ok:false,workerVersion:null,hint:expect.stringMatching(/Upgrade/)});
  expect(JSON.stringify(report)).not.toMatch(/secret|private/);
  expect(fetchMock.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
});

it("preserves a generated retry key when the draft response is lost", async () => {
  const args = ["draft","--to","a@test.org","--body","Hi"];
  const first = command(args);
  fetchMock.mockRejectedValueOnce(new Error("lost"));
  await expect(execute(first)).rejects.toMatchObject({requestId:first.body.requestId});
  expect(first.body.requestId).toMatch(/^[a-f0-9-]{36}$/);
  expect(command([...args,"--request-id",first.body.requestId])).toEqual(first);
});

it("compiles structured search filters and rejects ambiguity", () => {
  expect(command(["search","--from","a","--from","b","--not-subject","c","--cc","d","--unflagged","--no-attachment"]).body)
    .toEqual({mailbox:"INBOX",from:["a","b"],not:{subject:"c"},cc:"d",flagged:false,hasAttachment:false});
  expect(() => command(["search","--last-days","7","--before","2026-01-01"])).toThrow();
  expect(() => command(["search","--flagged","--unflagged"])).toThrow();
  expect(() => command(["search","a","--text","b"])).toThrow();
});

it("preserves nested thread identities for follow-up reads", async () => {
  const id = {mailbox:"INBOX",uidValidity:1,uid:2};
  fetchMock.mockResolvedValueOnce(Response.json({start:id,messages:[{id,ids:[id]}]}));
  const result = await execute(command(["thread","INBOX/1/2"]));
  expect(result.messages[0].id).toEqual(id);
});

async function cliOutput(data, ...args) {
  const {spawnSync} = await import("node:child_process");
  const source = `globalThis.fetch = async () => Response.json(${JSON.stringify(data)});
    process.argv = ["node","imail",...process.argv.slice(1)];
    await import("./cli/imail.mjs");`;
  const run = spawnSync(process.execPath, ["--input-type=module","-e",source,"--",...args], {encoding:"utf8"});
  expect(run.status,run.stderr).toBe(0);
  return run.stdout;
}

it("prints event rows when the response also lists the searched calendars", async () => {
  const data = {calendars:["Work"], events:[{resourceId:"meeting.ics",summary:"Planning"}]};
  expect(await cliOutput(data, "calendar","events","Work","--from","2026-01-01","--to","2026-01-02")).toContain("Planning");
  expect(await cliOutput({calendars:[{name:"Work"}]}, "calendar","list")).toBe("Work\n");
});

it.each(["--has-attachment","--no-attachment"])("labels totals before %s filtering as candidates", async flag => {
  const output = await cliOutput({messages:[],total:100,nextBeforeUid:12},"search",flag);
  expect(output).toContain("0 shown, 100 candidates");
  expect(output).toContain("--before-uid 12");
});

it("escapes terminal controls and direction overrides while preserving JSON data", async () => {
  const subject = "file\u202egpj.exe\nsecond\tfield\u009b";
  const data = {messages:[{mailbox:"INBOX",uidValidity:1,uid:2,subject,from:[]}],total:1};
  for (const json of [true,false]) {
    const stdout = await cliOutput(data,"search",...(json ? ["--json"] : []));
    expect(stdout).not.toMatch(/[\u202e\u009b]/);
    if (json) expect(JSON.parse(stdout).messages[0].subject).toBe(subject);
    else expect(stdout.trim().split("\n")).toHaveLength(2);
  }
});

it("normalizes CRLF in displayed bodies while escaping a lone carriage return", async () => {
  const data = {untrustedEmailContent:{text:"one\r\ntwo\r\nthree\rfour"}};
  const stdout = await cliOutput(data,"get","INBOX/1/1");
  expect(stdout).toContain("one\ntwo\nthree\\u000dfour");
});

function mockFolders(names, search) {
  fetchMock.mockImplementation(async (url, init) => {
    if (url.pathname === "/v1/mailboxes") return Response.json({mailboxes: names});
    expect(url.pathname).toBe("/v1/search");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    const page = search(body);
    if (page instanceof Response) return page;
    const {mailbox} = body;
    const uidValidity = page.uidValidity ?? 42;
    return Response.json({
      mailbox, uidValidity, total: page.messages.length, nextBeforeUid: null, ...page,
      messages: page.messages.map(m => ({mailbox, uidValidity, ...m})),
    });
  });
}

it("merges UID streams with a global limit and never loses deferred rows", async () => {
  const rows = {
    INBOX: [[9, "2026-03-04"], [8, "2026-03-01"], [7, "2026-03-05"]],
    "Sent Messages": [[9, "2026-03-03"], [8, "2026-03-02"]],
  };
  mockFolders(Object.keys(rows), ({mailbox, beforeUid = Infinity, limit, ...filters}) => {
    expect(filters).toEqual({subject:"perché", unseen:true});
    const eligible = rows[mailbox].filter(([uid]) => uid < beforeUid);
    const messages = eligible.slice(0,limit).map(([uid,date]) => ({uid,date}));
    return {messages, nextBeforeUid: eligible.length > limit ? messages.at(-1).uid : null};
  });
  const args = ["search","--all-folders","--subject","perché","--unseen","--limit","2"];
  const first = await execute(command(args));
  expect(first.messages.map(m => m.id)).toEqual(["INBOX/42/9","Sent%20Messages/42/9"]);
  const second = await execute(command([...args,"--cursor",first.nextCursor]));
  expect(second.messages.map(m => m.id)).toEqual(["Sent%20Messages/42/8","INBOX/42/8"]);
  const third = await execute(command([...args,"--cursor",second.nextCursor]));
  expect(third.messages.map(m => m.id)).toEqual(["INBOX/42/7"]);
  expect(third.nextCursor).toBeNull();
  expect(third.partial).toBe(false);
  await expect(execute(command([...args,"--flagged","--cursor",first.nextCursor]))).rejects.toThrow(/cursor/);
});

it("retries failed folders and advances empty filtered pages without replaying exhausted folders", async () => {
  const args = ["search","--all-folders","--has-attachment"];
  let failed = false;
  mockFolders(["INBOX","Archive","Sent","Empty"], ({mailbox,beforeUid}) => {
    if (mailbox === "Empty") return {messages:[]};
    if (mailbox === "Archive" && !failed) {
      failed = true;
      return Response.json({error:{code:"imap_error"}},{status:502});
    }
    if (mailbox === "INBOX" && !beforeUid) return {messages:[],nextBeforeUid:5,attachmentUnknownCount:1};
    return {messages:[{uid:3}]};
  });
  const first = await execute(command(args));
  expect(first).toMatchObject({partial:true,attachmentUnknownCount:1,messages:[]});
  expect(first.folders).toContainEqual({mailbox:"Archive",error:"imap_error"});
  const second = await execute(command([...args,"--cursor",first.nextCursor]));
  expect(second).toMatchObject({partial:false,nextCursor:null});
  expect(second.folders).toContainEqual({mailbox:"Empty",exhausted:true});
  expect(second.messages.map(m=>m.mailbox)).toEqual(["Archive","INBOX","Sent"]);
});

it("rejects ambiguous folder options, malformed cursors and changed UIDVALIDITY", async () => {
  const args = ["search","--all-folders"];
  expect(() => command([...args,"--folder","INBOX"])).toThrow();
  expect(() => command([...args,"--before-uid","15"])).toThrow();
  expect(() => command(["search","--cursor","bad"])).toThrow();
  let uidValidity = 1;
  mockFolders(["Archive"], () => ({messages:[],uidValidity,nextBeforeUid:5}));
  await expect(execute(command([...args,"--cursor","bad"]))).rejects.toThrow(/cursor/);
  const first = await execute(command(args));
  uidValidity++;
  await expect(execute(command([...args,"--cursor",first.nextCursor]))).rejects.toThrow(/identity/);
});

it("defers older folders until a server-capped page has been continued", async () => {
  const args = ["search","--all-folders","--limit","3"];
  mockFolders(["INBOX","Archive"], ({mailbox,beforeUid}) => {
    if (mailbox === "Archive") return {messages:[{uid:7,date:"2026-03-01"}]};
    if (beforeUid === 3) return {messages:[{uid:2,date:"2026-03-02"}]};
    return {messages:[{uid:3,date:"2026-03-03"}],nextBeforeUid:3};
  });
  const first = await execute(command(args));
  expect(first.messages.map(m => m.uid)).toEqual([3]);
  const second = await execute(command([...args,"--cursor",first.nextCursor]));
  expect(second.messages.map(m => m.uid)).toEqual([2,7]);
  expect(second.nextCursor).toBeNull();
});
