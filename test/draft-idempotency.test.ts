// Draft requestId idempotency (plans/mailctl-parity.md, section 3).
// Exercises the pure state machine and coordinator that the SendLedger
// Durable Object delegates to; no network or SQLite needed.

import { describe, expect, it } from "vitest";
import type { AppendUid } from "../src/imap-append";
import {
  DRAFT_LEDGER_MAX_ENTRIES,
  DRAFT_REQUEST_ID_MAX_LENGTH,
  DRAFT_RETRY_WINDOW_MS,
  DraftLedgerCore,
  DraftSaveService,
  isValidDraftRequestId,
  type DraftAppendOutcome,
  type DraftClaimRow,
  type DraftLedgerStore,
  type DraftSaveRequest,
} from "../src/send-ledger-core";

class MemoryDraftStore implements DraftLedgerStore {
  rows = new Map<string, DraftClaimRow>();

  private clone(row: DraftClaimRow): DraftClaimRow {
    return { ...row, appendUid: row.appendUid ? { ...row.appendUid } : null };
  }
  getDraftClaim(key: string): DraftClaimRow | null {
    const row = this.rows.get(key);
    return row ? this.clone(row) : null;
  }
  insertDraftClaim(claim: DraftClaimRow): void {
    this.rows.set(claim.key, this.clone(claim));
  }
  markDraftClaimSaved(key: string, appendUid: AppendUid | null): void {
    const row = this.rows.get(key);
    if (row) this.rows.set(key, this.clone({ ...row, state: "saved", appendUid }));
  }
  markDraftClaimUnknown(key: string): void {
    const row = this.rows.get(key);
    if (row) this.rows.set(key, this.clone({ ...row, state: "unknown" }));
  }
  deleteDraftClaim(key: string): void {
    this.rows.delete(key);
  }
  countDraftClaims(): number {
    return this.rows.size;
  }
  pruneDraftClaims(before: number): void {
    for (const [key, row] of this.rows) {
      if (row.createdAt < before) this.rows.delete(key);
    }
  }
}

const NOW = 1_800_000_000_000;
const UID: AppendUid = { uidValidity: 10, uid: 42 };

function makeHarness(options: { maxEntries?: number; retryWindowMs?: number } = {}) {
  const store = new MemoryDraftStore();
  let now = NOW;
  const ledger = new DraftLedgerCore(store, options);
  const service = new DraftSaveService(ledger, () => now);
  return {
    store,
    ledger,
    service,
    advance(ms: number) {
      now += ms;
    },
  };
}

const BASE: DraftSaveRequest = {
  account: "owner@example.com",
  principal: "bearer",
  requestId: "draft-request-1",
  digest: "digest-one",
  messageId: "<message-1@example.com>",
};

function saved(appendUid: AppendUid | null = UID): DraftAppendOutcome {
  return { status: "saved", appendUid };
}

describe("draft idempotency claims", () => {
  it("replays the recorded outcome for the same key and input, keyed by account/principal/operation", async () => {
    const { service, store } = makeHarness();
    let calls = 0;
    const append = async () => {
      calls += 1;
      return saved();
    };

    const first = await service.save(BASE, append);
    expect(first).toEqual({
      status: "saved",
      messageId: BASE.messageId,
      appendUid: UID,
    });
    expect(calls).toBe(1);

    // A fresh composition would generate a new Message-ID; the replay still
    // returns the one recorded for the actual appended bytes.
    const replay = await service.save({ ...BASE, messageId: "<message-2@example.com>" }, append);
    expect(replay).toEqual(first);
    expect(calls).toBe(1);

    // Same requestId but different account, principal or operation is a new claim.
    const otherPrincipal = await service.save({ ...BASE, principal: "oauth:client-a" }, append);
    expect(otherPrincipal).toMatchObject({ status: "saved", messageId: BASE.messageId });
    const otherAccount = await service.save({ ...BASE, account: "other@example.com" }, append);
    expect(otherAccount.status).toBe("saved");
    const otherOperation = await service.save({ ...BASE, operation: "other_operation" }, append);
    expect(otherOperation.status).toBe("saved");
    expect(calls).toBe(4);

    // Only hashed keys are stored; raw request ids/body never reach storage.
    expect(store.countDraftClaims()).toBe(4);
    for (const key of store.rows.keys()) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(key).not.toContain(BASE.requestId!);
    }
    expect(JSON.stringify([...store.rows.values()])).not.toContain(BASE.requestId!);
  });

  it("conflicts when the same key is reused with a different digest", async () => {
    const { service } = makeHarness();
    let calls = 0;
    const append = async () => {
      calls += 1;
      return saved();
    };
    await service.save(BASE, append);
    const conflict = await service.save({ ...BASE, digest: "digest-two" }, append);
    expect(conflict).toMatchObject({ status: "conflict", code: "request_id_conflict" });
    expect(calls).toBe(1);
  });

  it("shares one claim among concurrent requests, including conflict for changed input", async () => {
    const { service, store } = makeHarness();
    let calls = 0;
    let release!: (outcome: DraftAppendOutcome) => void;
    const append = () => {
      calls += 1;
      return new Promise<DraftAppendOutcome>((resolve) => {
        release = resolve;
      });
    };

    const first = service.save(BASE, append);
    const second = service.save(BASE, append);
    for (let i = 0; i < 20 && calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    expect(store.getDraftClaim([...store.rows.keys()][0])?.state).toBe("in_flight");

    // A changed payload on the same key conflicts immediately, without a second APPEND.
    const changed = await service.save({ ...BASE, digest: "changed" }, append);
    expect(changed).toMatchObject({ status: "conflict", code: "request_id_conflict" });

    release(saved());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ status: "saved", messageId: BASE.messageId, appendUid: UID });
    expect(b).toEqual(a);
    expect(calls).toBe(1);
  });

  it("lets a definite refusal be retried with the same key", async () => {
    const { service, store } = makeHarness();
    let calls = 0;
    const append = async (): Promise<DraftAppendOutcome> => {
      calls += 1;
      return calls === 1
        ? { status: "failed", code: "imap_no", message: "APPEND rejected" }
        : saved();
    };
    const failed = await service.save(BASE, append);
    expect(failed).toMatchObject({ status: "failed", code: "imap_no" });
    expect(store.countDraftClaims()).toBe(0);

    const retried = await service.save(BASE, append);
    expect(retried).toMatchObject({ status: "saved", messageId: BASE.messageId, appendUid: UID });
    expect(calls).toBe(2);
  });

  it("preserves an unknown claim and never re-appends inside the window", async () => {
    const { service, store, advance } = makeHarness();
    let calls = 0;
    const unknown = async (): Promise<DraftAppendOutcome> => {
      calls += 1;
      return { status: "unknown", code: "draft_status_unknown", message: "disconnected after upload" };
    };
    const first = await service.save(BASE, unknown);
    expect(first).toMatchObject({ status: "unknown", code: "draft_status_unknown", messageId: BASE.messageId });
    expect(calls).toBe(1);
    expect(store.getDraftClaim([...store.rows.keys()][0])?.state).toBe("unknown");

    // Retries within the window return the recorded unknown outcome, even if
    // the next attempt would succeed, and never call append again.
    const replay = await service.save(BASE, async () => {
      calls += 1;
      return saved();
    });
    expect(replay).toMatchObject({ status: "unknown", code: "draft_status_unknown", messageId: BASE.messageId });
    expect(calls).toBe(1);

    const changed = await service.save({ ...BASE, digest: "other" }, async () => {
      calls += 1;
      return saved();
    });
    expect(changed).toMatchObject({ status: "conflict", code: "request_id_conflict" });
    expect(calls).toBe(1);

    // After the 24-hour retry window the key is released.
    advance(DRAFT_RETRY_WINDOW_MS + 1);
    const later = await service.save(BASE, async () => {
      calls += 1;
      return saved();
    });
    expect(later.status).toBe("saved");
    expect(calls).toBe(2);
  });

  it("treats an interrupted in-flight claim conservatively as unknown", async () => {
    const store = new MemoryDraftStore();
    let now = NOW;
    const firstService = new DraftSaveService(new DraftLedgerCore(store), () => now);
    let firstCalls = 0;
    // Never resolves: the isolate/process dies while the APPEND is in flight.
    void firstService.save(BASE, () => {
      firstCalls += 1;
      return new Promise<DraftAppendOutcome>(() => {});
    });
    for (let i = 0; i < 20 && firstCalls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(firstCalls).toBe(1);
    const key = [...store.rows.keys()][0];
    expect(store.getDraftClaim(key)?.state).toBe("in_flight");

    // A fresh Durable Object instance has no active promise map: the claim is
    // interrupted, not retryable automatically.
    let secondCalls = 0;
    const secondService = new DraftSaveService(new DraftLedgerCore(store), () => now);
    const append = async () => {
      secondCalls += 1;
      return saved();
    };
    const interrupted = await secondService.save(BASE, append);
    expect(interrupted).toMatchObject({ status: "unknown", code: "draft_status_unknown", messageId: BASE.messageId });
    expect(interrupted.message).toContain("Drafts");
    expect(secondCalls).toBe(0);
    expect(store.getDraftClaim(key)?.state).toBe("unknown");

    const again = await secondService.save(BASE, append);
    expect(again.status).toBe("unknown");
    expect(secondCalls).toBe(0);
    now += 1;
  });

  it("treats an unexpected append exception as unknown and keeps the claim", async () => {
    const { service, store } = makeHarness();
    let calls = 0;
    const result = await service.save(BASE, async () => {
      calls += 1;
      throw new Error("socket vanished");
    });
    expect(result).toMatchObject({ status: "unknown", code: "imap_internal_error" });
    expect(store.getDraftClaim([...store.rows.keys()][0])?.state).toBe("unknown");
    expect(calls).toBe(1);
  });
});

describe("draft idempotency bounds", () => {
  it("rejects empty, too long, whitespace-only and control-character request ids", async () => {
    const { service, store } = makeHarness();
    let calls = 0;
    const append = async () => {
      calls += 1;
      return saved();
    };
    const invalid = [
      "",
      "   ",
      "x".repeat(DRAFT_REQUEST_ID_MAX_LENGTH + 1),
      "line\nbreak",
      "tab\tkey",
      "nul\u0000key",
    ];
    for (const requestId of invalid) {
      expect(isValidDraftRequestId(requestId), JSON.stringify(requestId)).toBe(false);
      const result = await service.save({ ...BASE, requestId }, append);
      expect(result).toMatchObject({ status: "failed", code: "invalid_request_id" });
    }
    expect(calls).toBe(0);
    expect(store.countDraftClaims()).toBe(0);
    expect(isValidDraftRequestId("x".repeat(DRAFT_REQUEST_ID_MAX_LENGTH))).toBe(true);
  });

  it("bounds the number of stored entries and frees them after retention", async () => {
    expect(DRAFT_LEDGER_MAX_ENTRIES).toBeGreaterThan(0);
    const { service, store, advance } = makeHarness({ maxEntries: 2 });
    let calls = 0;
    const append = async () => {
      calls += 1;
      return saved();
    };
    expect((await service.save({ ...BASE, requestId: "key-1" }, append)).status).toBe("saved");
    expect((await service.save({ ...BASE, requestId: "key-2" }, append)).status).toBe("saved");
    const full = await service.save({ ...BASE, requestId: "key-3" }, append);
    expect(full).toMatchObject({ status: "failed", code: "draft_ledger_full" });
    expect(calls).toBe(2);
    expect(store.countDraftClaims()).toBe(2);

    advance(DRAFT_RETRY_WINDOW_MS + 1);
    expect((await service.save({ ...BASE, requestId: "key-3" }, append)).status).toBe("saved");
    expect(calls).toBe(3);
    expect(store.countDraftClaims()).toBe(1);
  });

  it("applies the retry window to recorded saved outcomes too", async () => {
    const { service, advance } = makeHarness();
    let calls = 0;
    const append = async () => {
      calls += 1;
      return saved();
    };
    await service.save(BASE, append);
    const replay = await service.save(BASE, append);
    expect(replay.status).toBe("saved");
    expect(calls).toBe(1);
    advance(DRAFT_RETRY_WINDOW_MS + 1);
    const later = await service.save(BASE, append);
    expect(later.status).toBe("saved");
    expect(calls).toBe(2);
  });
});

describe("unkeyed drafts", () => {
  it("reports unknown or failure without storing a claim", async () => {
    const { service, store } = makeHarness();
    const request: DraftSaveRequest = { ...BASE, requestId: undefined };
    const unknown = await service.save(request, async () => ({ status: "unknown" }));
    expect(unknown).toMatchObject({ status: "unknown", code: "draft_status_unknown" });
    const failed = await service.save(request, async () => ({ status: "failed", code: "imap_bad" }));
    expect(failed).toMatchObject({ status: "failed", code: "imap_bad" });
    const ok = await service.save(request, async () => saved());
    expect(ok).toMatchObject({ status: "saved", messageId: BASE.messageId, appendUid: UID });
    expect(store.countDraftClaims()).toBe(0);
  });
});
