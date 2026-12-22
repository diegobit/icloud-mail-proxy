// Exercise the real ledger SQL and composition against local in-memory SQLite.
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { ImapError, ImapSession } from "../src/imap";
import { SendLedger } from "../src/send-ledger";
import { saveDraftFromTool } from "../src/send";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(ctx, env) { Object.assign(this, { ctx, env }); }
  },
}));

afterEach(() => vi.restoreAllMocks());

function setup() {
  const db = new DatabaseSync(":memory:");
  const ctx = {
    storage: {
      sql: { exec(query, ...args) {
        const rows = db.prepare(query).all(...args);
        return {toArray: () => rows};
      }},
      getAlarm: async () => 1,
    },
    blockConcurrencyWhile: fn => fn(),
  };
  const env = {
    ICLOUD_USER: "owner@example.org", ALLOWED_MAILBOXES: "INBOX",
    SEND_MAX_PER_DAY:"20", SEND_MAX_RCPTS_PER_DAY:"50", SEND_MAX_RCPTS_PER_MESSAGE:"5",
    SEND_MAX_BODY_BYTES:"65536", SEND_LEDGER: {idFromName: () => "id", get: () => ledger},
  };
  const ledger = new SendLedger(ctx, env);
  const session = {
    examine: vi.fn().mockResolvedValue({uidValidity: 1}),
    fetchSize: vi.fn().mockResolvedValue(100),
    fetchRaw: async () => new TextEncoder().encode("Message-ID: <parent@test>\r\nSubject: Hello\r\n\r\nHi"),
    append: vi.fn().mockResolvedValue({ uidValidity: 5, uid: 3 }), logout: vi.fn(),
  };
  vi.spyOn(ImapSession,"open").mockResolvedValue(session);
  const save = (extra = {}) => saveDraftFromTool(env,"bearer",{
    requestId:"local-test", to:["Reader <reader@test.org>"], text:"Thanks",
    inReplyTo:{mailbox:"INBOX",uidValidity:1,uid:7}, ...extra,
  });
  return {session, save, db};
}

it("returns the original receipt after losing the response and moving the parent", async () => {
  const {session, save, db} = setup();
  const receipt = await save();
  session.fetchSize.mockRejectedValue(new ImapError("NO","moved"));
  expect(await save()).toEqual(receipt);
  expect(receipt.appendUid).toEqual({uidValidity:5, uid:3});
  await expect(save({to:["Different <reader@test.org>"]})).rejects.toMatchObject({status:409});
  expect(session.fetchSize).toHaveBeenCalledOnce();
  expect(session.append).toHaveBeenCalledOnce();
  expect(JSON.stringify(db.prepare("SELECT * FROM draft_claims").all())).not.toMatch(/local-test|Thanks|reader@test.org/);
  db.close();
});

it("releases a claim when composition fails but retains it after uncertain delivery", async () => {
  const {session, save, db} = setup();
  session.fetchSize.mockRejectedValueOnce(new ImapError("NO","missing"));
  await expect(save()).rejects.toMatchObject({status:404});
  session.append.mockRejectedValueOnce(new ImapError("UNKNOWN","upload interrupted"));
  for (let i=0;i<2;i++) await expect(save()).rejects.toMatchObject({code:"draft_status_unknown"});
  expect(session.append).toHaveBeenCalledOnce();
  db.close();
});
