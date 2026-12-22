import { afterEach, describe, expect, it, vi } from "vitest";
import { ImapError, ImapSession } from "../src/imap";
import { getMailThread, THREAD_LIMITS, type ThreadHeaders } from "../src/thread";
import type { Env } from "../src/types";

const env = {
  ICLOUD_USER: "owner@example.com",
  ICLOUD_APP_PASSWORD: "app-pass",
  ALLOWED_MAILBOXES: "INBOX,Archive,Sent Messages",
  MAX_SEARCH_DAYS: "90",
} as unknown as Env;

interface FolderFixture {
  uidValidity: number;
  messages: Record<number, ThreadHeaders>;
}

function headers(
  messageId: string | null,
  opts: Partial<ThreadHeaders> = {},
): ThreadHeaders {
  return {
    messageId,
    references: opts.references ?? [],
    inReplyTo: opts.inReplyTo ?? null,
    subject: opts.subject ?? "Subject",
    from: opts.from ?? "Alice <alice@example.com>",
    date: opts.date === undefined ? "2026-12-01T10:00:00.000Z" : opts.date,
  };
}

function targetFromCriteria(criteria: string): string | null {
  const m = /HEADER Message-ID ("(?:\\.|[^"])*")/.exec(criteria);
  if (!m) return null;
  return JSON.parse(m[1]) as string;
}

function mockSession(
  folders: Record<string, FolderFixture>,
  hooks: {
    search?: (criteria: string, current: string) => number[] | Promise<number[]>;
    fetch?: (uid: number, current: string) => ThreadHeaders | Promise<ThreadHeaders>;
    examine?: (mailbox: string) => { uidValidity: number; exists: number };
  } = {},
) {
  let current = "";
  const session = {
    examine: vi.fn(async (mailbox: string) => {
      if (hooks.examine) {
        const result = hooks.examine(mailbox);
        current = mailbox;
        return result;
      }
      const folder = folders[mailbox];
      if (!folder) throw new ImapError("NO", "no such mailbox");
      current = mailbox;
      return { uidValidity: folder.uidValidity, exists: Object.keys(folder.messages).length };
    }),
    uidSearch: vi.fn(async (criteria: string) => {
      if (hooks.search) return hooks.search(criteria, current);
      const target = targetFromCriteria(criteria);
      const folder = folders[current];
      if (!folder || target === null) return [];
      return Object.entries(folder.messages)
        .filter(([, h]) => {
          if (!criteria.includes(" OR HEADER")) return h.messageId === target;
          return (
            h.messageId === target ||
            h.inReplyTo === target ||
            h.references.includes(target)
          );
        })
        .map(([uid]) => Number(uid));
    }),
    fetchThreadHeaders: vi.fn(async (uid: number) => {
      if (hooks.fetch) return hooks.fetch(uid, current);
      const folder = folders[current];
      const message = folder?.messages[uid];
      if (!message) throw new ImapError("PARSE", "no FETCH data");
      return message;
    }),
    select: vi.fn(),
    uidSetFlag: vi.fn(),
    uidMarkRead: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
  };
  vi.spyOn(ImapSession, "open").mockResolvedValue(session as unknown as ImapSession);
  return session;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getMailThread", () => {
  it("shows an archived parent and a sent reply oldest-first from one inbox hit", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 10,
        messages: {
          5: headers("<root@example.com>", {
            references: ["<parent@example.com>"],
            inReplyTo: "<parent@example.com>",
            subject: "Re: Invoice",
            from: "Bob <bob@example.com>",
            date: "2026-12-10T10:00:00.000Z",
          }),
        },
      },
      "Sent Messages": {
        uidValidity: 20,
        messages: {
          8: headers("<reply@example.com>", {
            references: ["<parent@example.com>", "<root@example.com>"],
            inReplyTo: "<root@example.com>",
            subject: "Re: Invoice",
            from: "Owner <owner@example.com>",
            date: "2026-12-11T10:00:00.000Z",
          }),
        },
      },
      Archive: {
        uidValidity: 30,
        messages: {
          3: headers("<parent@example.com>", {
            subject: "Invoice",
            from: "Alice <alice@example.com>",
            date: "2026-12-09T10:00:00.000Z",
          }),
        },
      },
    };
    const session = mockSession(folders);

    const result = await getMailThread(env, "INBOX", 10, 5);

    expect(result.partial).toBe(false);
    expect(result.gaps).toEqual([]);
    expect(result.start).toEqual({ mailbox: "INBOX", uidValidity: 10, uid: 5 });
    expect(result.searchedFolders).toEqual(["INBOX", "Sent Messages", "Archive"]);
    expect(result.messages.map((m) => m.messageId)).toEqual([
      "<parent@example.com>",
      "<root@example.com>",
      "<reply@example.com>",
    ]);
    expect(result.messages.map((m) => m.id)).toEqual([
      { mailbox: "Archive", uidValidity: 30, uid: 3 },
      { mailbox: "INBOX", uidValidity: 10, uid: 5 },
      { mailbox: "Sent Messages", uidValidity: 20, uid: 8 },
    ]);
    expect(result.messages[0]).toMatchObject({
      subject: "Invoice",
      from: "Alice <alice@example.com>",
    });
    expect(session.logout).toHaveBeenCalledOnce();
    // Read-only discovery never selects read-write or touches flags.
    expect(session.select).not.toHaveBeenCalled();
    expect(session.uidSetFlag).not.toHaveBeenCalled();
    expect(session.uidMarkRead).not.toHaveBeenCalled();
    const criteria = session.uidSearch.mock.calls.map(([c]) => c);
    expect(criteria.length).toBeGreaterThan(0);
    for (const c of criteria) {
      if (/^SINCE \S+ HEADER Message-ID "<parent@example\.com>"$/.test(c)) continue;
      expect(c).toMatch(
        /^SINCE \d{2}-[A-Z][a-z]{2}-\d{4} OR HEADER Message-ID ".*" OR HEADER In-Reply-To ".*" HEADER References ".*"$/,
      );
      expect(c).not.toContain("SUBJECT");
      expect(c).not.toContain("FROM");
    }
    expect(result.bounds.commandsUsed).toBeLessThanOrEqual(THREAD_LIMITS.maxCommands);
  });

  it("does not join identical subjects from unrelated senders or accept near matches", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: {
          1: headers("<root@example.com>", { subject: "Invoice" }),
          2: headers("<other@example.com>", {
            references: ["<xroot@example.com>"],
            subject: "Invoice",
            from: "Mallory <mallory@example.com>",
          }),
        },
      },
      "Sent Messages": { uidValidity: 2, messages: {} },
      Archive: { uidValidity: 3, messages: {} },
    };
    // Simulate a server that over-matches and returns every UID. Exact header
    // comparison must discard the unrelated/near-match candidate.
    const session = mockSession(folders, {
      search: (_criteria, current) =>
        Object.keys(folders[current]?.messages ?? {}).map(Number),
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.messages.map((m) => m.messageId)).toEqual(["<root@example.com>"]);
    expect(result.partial).toBe(false);
    expect(session.fetchThreadHeaders).toHaveBeenCalledTimes(2); // root + fetched near match
  });

  it("collapses duplicate copies by exact Message-ID and retains every folder id", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 1, messages: { 4: headers("<same@example.com>") } },
      "Sent Messages": {
        uidValidity: 2,
        messages: { 9: headers("<same@example.com>") },
      },
      Archive: { uidValidity: 3, messages: { 2: headers("<same@example.com>") } },
    };
    mockSession(folders);

    const result = await getMailThread(env, "INBOX", 1, 4);

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].id).toEqual({ mailbox: "INBOX", uidValidity: 1, uid: 4 });
    expect(result.messages[0].ids).toEqual([
      { mailbox: "INBOX", uidValidity: 1, uid: 4 },
      { mailbox: "Sent Messages", uidValidity: 2, uid: 9 },
      { mailbox: "Archive", uidValidity: 3, uid: 2 },
    ]);
    expect(result.partial).toBe(false);
  });

  it("breaks reference cycles without looping or duplicating messages", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: {
          1: headers("<a@example.com>", {
            references: ["<b@example.com>"],
            inReplyTo: "<b@example.com>",
            date: "2026-12-11T10:00:00.000Z",
          }),
        },
      },
      "Sent Messages": { uidValidity: 3, messages: {} },
      Archive: {
        uidValidity: 2,
        messages: {
          2: headers("<b@example.com>", {
            references: ["<a@example.com>"],
            inReplyTo: "<a@example.com>",
            date: "2026-12-10T10:00:00.000Z",
          }),
        },
      },
    };
    const session = mockSession(folders);

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.messages.map((m) => m.messageId)).toEqual([
      "<b@example.com>",
      "<a@example.com>",
    ]);
    expect(result.partial).toBe(false);
    expect(result.gaps).toEqual([]);
    expect(session.uidSearch.mock.calls.length).toBeLessThan(12);
  });

  it("rejects stale or missing target ids and invalid input before/with the right error", async () => {
    const open = vi.spyOn(ImapSession, "open");
    await expect(getMailThread(env, "Trash", 1, 1)).rejects.toMatchObject({
      status: 400,
      code: "mailbox_not_allowed",
    });
    await expect(getMailThread(env, "INBOX", 0, 1)).rejects.toMatchObject({
      status: 400,
      code: "invalid_uidvalidity",
    });
    await expect(getMailThread(env, "INBOX", 1, 0)).rejects.toMatchObject({
      status: 400,
      code: "invalid_uid",
    });
    expect(open).not.toHaveBeenCalled();

    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 2, messages: { 1: headers("<a@example.com>") } },
    };
    const session = mockSession(folders);
    await expect(getMailThread(env, "INBOX", 1, 1)).rejects.toMatchObject({
      status: 409,
      code: "uidvalidity_mismatch",
    });
    expect(session.fetchThreadHeaders).not.toHaveBeenCalled();
    expect(session.logout).toHaveBeenCalledOnce();

    await expect(getMailThread(env, "INBOX", 2, 99)).rejects.toMatchObject({
      status: 404,
      code: "message_not_found",
    });
    expect(session.logout).toHaveBeenCalledTimes(2);
  });

  it("records an inaccessible folder and still returns the known chain as partial", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: {
          1: headers("<root@example.com>", {
            references: ["<parent@example.com>"],
            inReplyTo: "<parent@example.com>",
          }),
        },
      },
      "Sent Messages": { uidValidity: 2, messages: {} },
      Archive: {
        uidValidity: 3,
        messages: {
          4: headers("<parent@example.com>", { date: "2026-11-30T10:00:00.000Z" }),
        },
      },
    };
    mockSession(folders, {
      examine: (mailbox) => {
        if (mailbox === "Sent Messages") throw new ImapError("NO", "mailbox unavailable");
        return { uidValidity: folders[mailbox].uidValidity, exists: 1 };
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.messages.map((m) => m.messageId)).toEqual([
      "<parent@example.com>",
      "<root@example.com>",
    ]);
    expect(result.searchedFolders).toEqual(["INBOX", "Archive"]);
    expect(result.folders).toContainEqual({
      mailbox: "Sent Messages",
      uidValidity: null,
      status: "inaccessible",
    });
    expect(result.gaps).toContainEqual({
      reason: "folder_inaccessible",
      mailbox: "Sent Messages",
    });
  });

  it("treats unsupported header search as an explicit gap, not a complete thread", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: {
          1: headers("<root@example.com>", {
            references: ["<parent@example.com>"],
            inReplyTo: "<parent@example.com>",
          }),
        },
      },
    };
    const session = mockSession(folders, {
      search: () => {
        throw new ImapError("BAD", "unknown SEARCH key");
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.messages.map((m) => m.messageId)).toEqual(["<root@example.com>"]);
    expect(result.gaps).toContainEqual({
      reason: "header_search_unsupported",
      mailbox: "INBOX",
    });
    expect(result.gaps).toContainEqual({
      reason: "missing_ancestor",
      messageId: "<parent@example.com>",
    });
    expect(result.folders).toContainEqual({
      mailbox: "INBOX",
      uidValidity: 1,
      status: "search_failed",
    });
    expect(session.logout).toHaveBeenCalledOnce();
  });

  it("reports absent Message-ID headers and missing ancestors explicitly", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: {
          1: headers(null, { subject: "", from: "", date: null }),
        },
      },
    };
    mockSession(folders);

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      messageId: null,
      subject: null,
      from: null,
      date: null,
    });
    expect(result.gaps).toContainEqual({
      reason: "missing_message_id",
      mailbox: "INBOX",
      uid: 1,
    });
    expect(result.searchedFolders).toEqual(["INBOX"]);

    folders.INBOX.messages[1] = headers("<root@example.com>", {
      references: ["<ghost@example.com>"],
      inReplyTo: "<ghost@example.com>",
    });
    const result2 = await getMailThread(env, "INBOX", 1, 1);
    expect(result2.partial).toBe(true);
    expect(result2.gaps).toContainEqual({
      reason: "missing_ancestor",
      messageId: "<ghost@example.com>",
    });
  });

  it("keeps the root and returns a timeout gap when a later operation times out", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: { 1: headers("<root@example.com>") },
      },
    };
    const session = mockSession(folders, {
      search: () => {
        throw new ImapError("TIMEOUT", "timed out");
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.messages.map((m) => m.messageId)).toEqual(["<root@example.com>"]);
    expect(result.gaps).toContainEqual({ reason: "timeout", mailbox: "INBOX" });
    expect(session.logout).toHaveBeenCalledOnce();
  });

  it("stops at two expansion rounds with expansion_limit", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: {
        uidValidity: 1,
        messages: {
          1: headers("<a@example.com>"),
          2: headers("<b@example.com>", { references: ["<a@example.com>"] }),
          3: headers("<c@example.com>", { references: ["<b@example.com>"] }),
          4: headers("<d@example.com>", { references: ["<c@example.com>"] }),
        },
      },
      "Sent Messages": { uidValidity: 2, messages: {} },
      Archive: { uidValidity: 3, messages: {} },
    };
    mockSession(folders, {
      search: (criteria, current) => {
        if (current !== "INBOX") return [];
        const target = targetFromCriteria(criteria);
        if (target === "<a@example.com>") return [2];
        if (target === "<b@example.com>") return [3];
        if (target === "<c@example.com>") return [4];
        return [];
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.gaps).toContainEqual({ reason: "expansion_limit" });
    expect(result.messages.map((m) => m.messageId)).toEqual([
      "<a@example.com>",
      "<b@example.com>",
      "<c@example.com>",
    ]);
  });

  it("enforces the message limit and candidate bound", async () => {
    const messages: Record<number, ThreadHeaders> = { 1: headers("<a@example.com>") };
    for (let uid = 2; uid <= 26; uid++) {
      messages[uid] = headers(`<m${uid}@example.com>`, {
        references: ["<a@example.com>"],
      });
    }
    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 1, messages },
    };
    mockSession(folders, {
      search: (criteria, current) => {
        if (current !== "INBOX") return [];
        const target = targetFromCriteria(criteria);
        if (target === "<a@example.com>") return [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26];
        return [];
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.messages).toHaveLength(THREAD_LIMITS.maxMessages);
    expect(result.messages.map(m => m.id.uid)).toContain(26);
    expect(result.gaps).toContainEqual({ reason: "candidate_limit", mailbox: "INBOX", messageId: "<a@example.com>" });
    expect(result.gaps).toContainEqual({ reason: "message_limit" });
  });

  it("enforces the shared command budget", async () => {
    const inboxMessages: Record<number, ThreadHeaders> = {
      1: headers("<a@example.com>"),
    };
    for (let uid = 2; uid <= 60; uid++) {
      inboxMessages[uid] = headers("<b@example.com>", {
        references: ["<a@example.com>"],
      });
    }
    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 1, messages: inboxMessages },
      "Sent Messages": { uidValidity: 2, messages: {} },
      Archive: { uidValidity: 3, messages: {} },
    };
    mockSession(folders, {
      search: (criteria, current) => {
        if (current !== "INBOX") return [];
        const target = targetFromCriteria(criteria);
        if (target === "<a@example.com>") {
          return Array.from({ length: 39 }, (_, i) => i + 2);
        }
        if (target === "<b@example.com>") {
          return Array.from({ length: 20 }, (_, i) => i + 41);
        }
        return [];
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.gaps).toContainEqual({ reason: "command_budget" });
    expect(result.bounds.commandsUsed).toBe(THREAD_LIMITS.maxCommands);
  });

  it("enforces the shared time budget while keeping the root", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 1, messages: { 1: headers("<root@example.com>") } },
      "Sent Messages": { uidValidity: 2, messages: {} },
      Archive: { uidValidity: 3, messages: {} },
    };
    const session = mockSession(folders);

    // Advance the clock on every session call so the shared deadline is hit.
    const methods = session as unknown as Record<
      "examine" | "uidSearch" | "fetchThreadHeaders",
      ReturnType<typeof vi.fn>
    >;
    for (const name of ["examine", "uidSearch", "fetchThreadHeaders"] as const) {
      const base = methods[name].getMockImplementation() as (...args: unknown[]) => unknown;
      methods[name].mockImplementation(async (...args: unknown[]) => {
        now += 6000;
        return base(...args);
      });
    }

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.messages.map((m) => m.messageId)).toEqual(["<root@example.com>"]);
    expect(result.gaps).toContainEqual({ reason: "time_budget" });
    expect(result.bounds.elapsedMs).toBeGreaterThanOrEqual(THREAD_LIMITS.maxTimeMs);
  });

  it("enforces the output budget and reports the omitted remainder", async () => {
    const longSubject = "S".repeat(300);
    const longFrom = `${"F".repeat(300)} <sender@example.com>`;
    const messages: Record<number, ThreadHeaders> = { 1: headers("<a@example.com>") };
    for (let uid = 2; uid <= 16; uid++) {
      const id = `<${"m".repeat(220)}${String(uid).padStart(4, "0")}@example.com>`;
      messages[uid] = headers(id, {
        references: ["<a@example.com>"],
        inReplyTo: "<a@example.com>",
        subject: longSubject,
        date: new Date(2026, 11, uid).toISOString(),
        from: longFrom,
      });
    }
    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 1, messages },
    };
    mockSession(folders, {
      search: (criteria, current) => {
        if (current !== "INBOX") return [];
        const target = targetFromCriteria(criteria);
        if (target === "<a@example.com>") return [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        return Object.entries(messages)
          .filter(([, h]) => h.messageId === target)
          .map(([uid]) => Number(uid));
      },
    });

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(true);
    expect(result.gaps).toContainEqual({ reason: "output_budget" });
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(16);
    expect(result.messages.map(m => m.id.uid)).toEqual(expect.arrayContaining([1, 16]));
    expect(result.bounds.outputBytes).toBeLessThanOrEqual(THREAD_LIMITS.maxOutputBytes);
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
      THREAD_LIMITS.maxOutputBytes,
    );
  });

  it("retries once on a dropped connection because discovery is read-only", async () => {
    const folders: Record<string, FolderFixture> = {
      INBOX: { uidValidity: 1, messages: { 1: headers("<root@example.com>") } },
      "Sent Messages": { uidValidity: 2, messages: {} },
      Archive: { uidValidity: 3, messages: {} },
    };
    const session = mockSession(folders);
    session.uidSearch.mockRejectedValueOnce(new ImapError("BYE", "connection dropped"));

    const result = await getMailThread(env, "INBOX", 1, 1);

    expect(result.partial).toBe(false);
    expect(ImapSession.open).toHaveBeenCalledTimes(2);
    expect(session.logout).toHaveBeenCalledTimes(2);
  });
});

it("only requests body previews when explicitly selected and reports missing older parents", async () => {
  const session = mockSession({
    INBOX: {uidValidity: 1, messages: {1: headers("<a@test>", {references:["<old@test>"]})}},
    Archive: {uidValidity: 2, messages: {}},
    "Sent Messages": {uidValidity: 3, messages: {}},
  });
  const fetchRawPartial = vi.fn().mockResolvedValue(new TextEncoder().encode("Subject: Hi\r\n\r\nA short excerpt"));
  Object.assign(session, {fetchRawPartial});
  const summary = await getMailThread(env, "INBOX", 1, 1);
  expect(fetchRawPartial).not.toHaveBeenCalled();
  expect(summary.gaps).toContainEqual({reason:"missing_ancestor",messageId:"<old@test>"});
  const preview = await getMailThread(env, "INBOX", 1, 1, true);
  expect(fetchRawPartial).toHaveBeenCalledWith(1,16384);
  expect(preview.messages[0].untrustedExcerpt).toBe("A short excerpt");
});

it("keeps conflicting copies with the same Message-ID separate", async () => {
  mockSession({
    INBOX: {uidValidity: 1, messages: {1: headers("<a@test>")}},
    Archive: {uidValidity: 2, messages: {3: headers("<a@test>", {from:"other@test"})}},
    "Sent Messages": {uidValidity: 3, messages: {}},
  });
  const result = await getMailThread(env,"INBOX",1,1);
  expect(result.messages).toHaveLength(2);
});

it("prioritizes the original reference even when the reference list is clipped", async () => {
  const refs = Array.from({length: 24}, (_, i) => `<m${i}@test>`);
  mockSession({
    INBOX: { uidValidity: 1, messages: { 25: headers("<latest@test>", {references: refs}) } },
    Archive: { uidValidity: 2, messages: { 1: headers(refs[0]) } },
  });
  const result = await getMailThread(env, "INBOX", 1, 25);
  expect(result.messages.map(m => m.messageId)).toContain(refs[0]);
});

it("finishes discovering headers before requesting excerpts", async () => {
  const session = mockSession({
    INBOX: { uidValidity: 1, messages: {1: headers("<root@test>")} },
    Archive: { uidValidity: 2, messages: {2: headers("<reply@test>", {references:["<root@test>"]})} },
  });
  const fetchRawPartial = vi.fn().mockResolvedValue(new TextEncoder().encode("Subject: Hi\r\n\r\nHello"));
  Object.assign(session, {fetchRawPartial});
  const result = await getMailThread(env, "INBOX", 1, 1, true);
  expect(result.messages).toHaveLength(2);
  expect(fetchRawPartial.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...session.uidSearch.mock.invocationCallOrder));
});

it("maps a retry after the deadline to a timeout", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  mockSession({INBOX:{uidValidity:1,messages:{1:headers("<a@test>")}}}, {
    search: () => {
      now.mockReturnValue(THREAD_LIMITS.maxTimeMs);
      throw new ImapError("BYE", "connection dropped");
    },
  });
  await expect(getMailThread(env,"INBOX",1,1)).rejects.toMatchObject({status:504});
});

it("retains the original and latest reply across Inbox and Sent within the discovery budget", async () => {
  for (const [count, start] of [[12, 11], [25, 1]]) {
    const inbox: FolderFixture = {uidValidity: 1, messages: {}};
    const sent: FolderFixture = {uidValidity: 2, messages: {}};
    const references: string[] = [];
    for (let i = 1; i <= count; i++) {
      const id = `<m${i}@test>`;
      (i % 2 ? inbox : sent).messages[i] = headers(id, {
        references: [...references], inReplyTo: references.at(-1) ?? null,
        date: new Date(Date.UTC(2026, 11, i)).toISOString(),
      });
      references.push(id);
    }
    mockSession({INBOX: inbox, "Sent Messages": sent, Archive: {uidValidity: 3, messages: {}}});
    const result = await getMailThread(env, "INBOX", 1, start);
    expect(result.messages.map(m => m.id.uid)).toEqual(expect.arrayContaining([1, start, count]));
    expect(result.bounds.commandsUsed).toBeLessThanOrEqual(THREAD_LIMITS.maxCommands);
  }
});

it.each([
  ["INBOX", 21, false],
  ["Archive", 21, false],
  ["Sent Messages", 25, false],
  ["INBOX", 20, true],
] as const)("preserves the original in %s when opened from reply %i (large headers: %s)", async (origin, count, large) => {
  const fixtures: Record<string, FolderFixture> = {
    INBOX: {uidValidity: 1, messages: {}},
    Archive: {uidValidity: 2, messages: {}},
    "Sent Messages": {uidValidity: 3, messages: {}},
  };
  const references: string[] = [];
  for (let i = 1; i <= count; i++) {
    const id = `<m${i}@test>`;
    const folder = i === 1 ? origin : count === 25 && i % 2 === 0 ? "Sent Messages" : "INBOX";
    fixtures[folder].messages[i] = headers(id, {
      references: [...references], inReplyTo: references.at(-1) ?? null,
      date: new Date(Date.UTC(2026, 11, i)).toISOString(),
      ...(large && {subject:"S".repeat(300), from:"F".repeat(300)}),
    });
    references.push(id);
  }
  mockSession(fixtures);
  const result = await getMailThread(env, "INBOX", 1, count);
  expect(result.messages[0].messageId).toBe("<m1@test>");
  expect(result.messages.at(-1)?.id.uid).toBe(count);
  expect(result.bounds.commandsUsed).toBeLessThanOrEqual(THREAD_LIMITS.maxCommands);
  expect(result.partial).toBe(true);
});
