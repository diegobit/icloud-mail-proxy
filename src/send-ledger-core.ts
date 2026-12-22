// Quota and duplicate protection for outgoing mail (plans/email-send.md,
// "Owner revision": the server keeps no drafts and no approval state).
//
// Pure and Node-testable: the store is an injected synchronous interface —
// the SendLedger Durable Object backs it with SQLite, tests with a Map. The
// reservation is committed before the caller ever awaits SMTP, so a
// concurrent attempt sees the consumed quota, and each attempt claims its
// message hash: an identical attempt in flight is refused outright, and a
// failed attempt gives the claim back *without* erasing an earlier
// successful send's window.

import type { AppendUid } from "./imap-append";
import type { SendCaps } from "./send-policy";

export interface AuditEntry {
  ts: number;
  event: string;
  principal: string | null;
  rcptCount: number | null;
  rcptDomains: string[] | null;
  bytes: number | null;
  smtpCode: string | null;
  durationMs: number | null;
}

export interface LedgerStore {
  getUsage(day: string): { messages: number; recipients: number } | null;
  setUsage(day: string, messages: number, recipients: number): void;
  addAudit(entry: AuditEntry): void;
  pruneAudit(before: number): void;
  /** Claim the in-flight slot for this hash: "busy" means one is running. */
  claimSend(hash: string, ts: number): "claimed" | "busy";
  /** When this exact message last completed as sent or unknown, or null. */
  lastSendAt(hash: string): number | null;
  keepSend(hash: string, ts: number): void;
  /** Give the in-flight slot back; the completed-send time stays. */
  releaseSend(hash: string): void;
  /** Drop rows older than `before`, and free claims abandoned by a crash. */
  pruneSends(before: number): void;
}

export type LedgerErrorCode = "daily_limit_reached" | "duplicate_send";

export type LedgerResult<T> = { ok: true; value: T } | { ok: false; code: LedgerErrorCode; message: string };

/** How long an identical serialized message counts as a duplicate. */
export const DUPLICATE_WINDOW_MS = 60_000;

/** Claims older than this were abandoned by a crash and are freed. */
export const CLAIM_TIMEOUT_MS = 10 * 60_000;

export function usageDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class SendLedgerCore {
  constructor(
    private readonly store: LedgerStore,
    private readonly log: (entry: AuditEntry) => void = () => {},
  ) {}

  audit(entry: Omit<AuditEntry, "ts"> & { ts?: number }): void {
    const full: AuditEntry = { ts: Date.now(), ...entry } as AuditEntry;
    this.store.addAudit(full);
    this.log(full);
  }

  /**
   * Claim the attempt: refuse an identical message that is already in flight
   * or was completed inside the window (unless the caller explicitly allows a
   * resend), check the daily caps, then reserve the quota and the claim in
   * one synchronous step. Every refusal releases the claim it just made.
   */
  beginSend(
    now: number,
    recipients: number,
    hash: string,
    allowDuplicate: boolean,
    caps: SendCaps,
  ): LedgerResult<{ day: string }> {
    // Free claims abandoned by a crashed attempt first: otherwise a retry of
    // that very message would be refused as in-flight until some other send
    // happened to prune the row.
    this.store.pruneSends(now - CLAIM_TIMEOUT_MS);

    if (this.store.claimSend(hash, now) === "busy") {
      return {
        ok: false,
        code: "duplicate_send",
        message: "an identical message is already being submitted",
      };
    }
    if (!allowDuplicate) {
      const last = this.store.lastSendAt(hash);
      if (last !== null && now - last < DUPLICATE_WINDOW_MS) {
        this.store.releaseSend(hash);
        return {
          ok: false,
          code: "duplicate_send",
          message: `the same message was submitted ${Math.max(0, Math.round((now - last) / 1000))}s ago; pass allowDuplicate to send it again`,
        };
      }
    }

    const day = usageDay(now);
    const usage = this.store.getUsage(day) ?? { messages: 0, recipients: 0 };
    if (caps.maxPerDay === 0 || usage.messages + 1 > caps.maxPerDay) {
      this.store.releaseSend(hash);
      return { ok: false, code: "daily_limit_reached", message: `daily send limit reached (${caps.maxPerDay}/day)` };
    }
    if (caps.maxRcptsPerDay === 0 || usage.recipients + recipients > caps.maxRcptsPerDay) {
      this.store.releaseSend(hash);
      return {
        ok: false,
        code: "daily_limit_reached",
        message: `daily recipient limit reached (${caps.maxRcptsPerDay}/day)`,
      };
    }
    this.store.setUsage(day, usage.messages + 1, usage.recipients + recipients);
    return { ok: true, value: { day } };
  }

  /** Give back what a failed attempt reserved, and free its claim. */
  release(day: string, recipients: number, hash: string): void {
    const usage = this.store.getUsage(day);
    if (usage) {
      this.store.setUsage(day, Math.max(0, usage.messages - 1), Math.max(0, usage.recipients - recipients));
    }
    this.store.releaseSend(hash);
  }

  /** Mark the attempt complete (sent or unknown): the window starts now. */
  keep(hash: string, now: number): void {
    this.store.keepSend(hash, now);
  }

  /** Prune audit rows and stale claims. */
  sweep(now: number): void {
    this.store.pruneAudit(now - 90 * 86_400_000);
    this.store.pruneSends(now - CLAIM_TIMEOUT_MS);
  }
}

/** base64 (standard) to bytes, as the DO passes the message across RPC. */
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// ---- Draft idempotency (plans/mailctl-parity.md, section 3) ----------------
//
// Draft saves are keyed by (account, authenticated principal, operation,
// requestId) and claimed atomically before APPEND. The ledger keeps only a
// hash of that key, a digest of the stable draft inputs, the state and the
// minimal result (message id plus APPENDUID when available) for a 24-hour
// retry window. Raw request ids and message bodies are never stored or logged.

/** How long a draft requestId remains bound to its claim/outcome. */
export const DRAFT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Maximum accepted requestId length (characters). */
export const DRAFT_REQUEST_ID_MAX_LENGTH = 200;
/** Hard bound on stored draft idempotency entries. */
export const DRAFT_LEDGER_MAX_ENTRIES = 10_000;
/** Operation component of the idempotency key for draft saves. */
export const DRAFT_OPERATION = "save_draft";

export const DRAFT_STATUS_UNKNOWN_MESSAGE =
  "the connection dropped after the draft may have been uploaded; it may already be in Drafts — check Drafts before trying again";
export const DRAFT_REQUEST_CONFLICT_MESSAGE =
  "this requestId was already used for a different draft; use a new requestId";

export function isValidDraftRequestId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > DRAFT_REQUEST_ID_MAX_LENGTH) return false;
  if (value.trim().length === 0) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

/** SHA-256 hex digest, using WebCrypto (Workers and Node 18+). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Hash the idempotency key tuple. Only this hash is stored; the raw requestId
 * never reaches SQLite or the logs.
 */
export async function draftRequestKey(
  account: string,
  principal: string | null,
  operation: string,
  requestId: string,
): Promise<string> {
  const material = JSON.stringify({
    v: 1,
    account: account.trim().toLowerCase(),
    principal,
    operation,
    requestId,
  });
  return sha256Hex(new TextEncoder().encode(material));
}

export type DraftClaimState = "in_flight" | "saved" | "unknown";

export interface DraftClaimRow {
  key: string;
  digest: string;
  state: DraftClaimState;
  createdAt: number;
  messageId: string | null;
  appendUid: AppendUid | null;
}

/** Synchronous storage the draft ledger needs (backed by the DO's SQLite). */
export interface DraftLedgerStore {
  getDraftClaim(key: string): DraftClaimRow | null;
  insertDraftClaim(claim: DraftClaimRow): void;
  markDraftClaimSaved(key: string, appendUid: AppendUid | null): void;
  markDraftClaimUnknown(key: string): void;
  deleteDraftClaim(key: string): void;
  countDraftClaims(): number;
  /** Delete claims older than `before` (the retry window has expired). */
  pruneDraftClaims(before: number): void;
}

export type DraftBeginResult =
  | { status: "claimed" }
  | { status: "conflict" }
  | { status: "full" }
  | { status: "replayed"; claim: DraftClaimRow }
  | { status: "in_progress"; claim: DraftClaimRow };

export interface DraftLedgerOptions {
  retryWindowMs?: number;
  maxEntries?: number;
}

/** Pure state machine for draft requestId claims. */
export class DraftLedgerCore {
  private readonly retryWindowMs: number;
  private readonly maxEntries: number;

  constructor(
    private readonly store: DraftLedgerStore,
    options: DraftLedgerOptions = {},
  ) {
    this.retryWindowMs = options.retryWindowMs ?? DRAFT_RETRY_WINDOW_MS;
    this.maxEntries = options.maxEntries ?? DRAFT_LEDGER_MAX_ENTRIES;
  }

  beginDraft(key: string, digest: string, messageId: string, now: number): DraftBeginResult {
    this.store.pruneDraftClaims(now - this.retryWindowMs);
    const existing = this.store.getDraftClaim(key);
    if (existing) {
      if (existing.digest !== digest) return { status: "conflict" };
      if (existing.state === "in_flight") return { status: "in_progress", claim: existing };
      return { status: "replayed", claim: existing };
    }
    if (this.store.countDraftClaims() >= this.maxEntries) return { status: "full" };
    this.store.insertDraftClaim({
      key,
      digest,
      state: "in_flight",
      createdAt: now,
      messageId,
      appendUid: null,
    });
    return { status: "claimed" };
  }

  markSaved(key: string, appendUid: AppendUid | null): void {
    this.store.markDraftClaimSaved(key, appendUid);
  }

  markUnknown(key: string): void {
    this.store.markDraftClaimUnknown(key);
  }

  /** Definite refusal: nothing was accepted, so the key may be used again. */
  release(key: string): void {
    this.store.deleteDraftClaim(key);
  }

  sweep(now: number): void {
    this.store.pruneDraftClaims(now - this.retryWindowMs);
  }
}

/** What the IMAP layer reports for one attempted APPEND. */
export type DraftAppendOutcome =
  | { status: "saved"; appendUid?: AppendUid | null }
  | { status: "failed"; code?: string; message?: string; httpStatus?: number }
  | { status: "unknown"; code?: string; message?: string };

export interface DraftSaveRequest {
  account: string;
  principal: string | null;
  operation?: string;
  requestId?: string;
  /** SHA-256 digest of the stable draft inputs (never the raw body). */
  digest: string;
  /** Message-ID of the serialized draft, stored as part of the outcome. */
  messageId: string;
}

export interface DraftSaveReport {
  httpStatus?: number;
  status: "saved" | "unknown" | "failed" | "conflict";
  code?: string;
  message?: string;
  messageId?: string;
  appendUid?: AppendUid;
}

/**
 * Coordinates claims with the async APPEND. One instance lives per SendLedger
 * Durable Object so concurrent requests for the same key share the active
 * promise; a restart loses that map, and an in-flight row then becomes an
 * interrupted claim that is reported conservatively as unknown.
 */
export class DraftSaveService {
  private readonly active = new Map<string, Promise<DraftSaveReport>>();

  constructor(
    private readonly ledger: DraftLedgerCore,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  async save(
    request: DraftSaveRequest,
    append: () => Promise<DraftAppendOutcome>,
  ): Promise<DraftSaveReport> {
    if (request.requestId === undefined) {
      return this.toReport(await this.runAppend(append), request.messageId);
    }
    if (!isValidDraftRequestId(request.requestId)) {
      return {
        status: "failed",
        code: "invalid_request_id",
        message: `requestId must be 1-${DRAFT_REQUEST_ID_MAX_LENGTH} printable characters`,
      };
    }
    const now = this.clock();
    const operation = request.operation ?? DRAFT_OPERATION;
    const key = await draftRequestKey(request.account, request.principal, operation, request.requestId);
    const begin = this.ledger.beginDraft(key, request.digest, request.messageId, now);
    if (begin.status === "conflict") {
      return { status: "conflict", code: "request_id_conflict", message: DRAFT_REQUEST_CONFLICT_MESSAGE };
    }
    if (begin.status === "full") {
      return {
        status: "failed",
        code: "draft_ledger_full",
        message: "too many draft idempotency entries are waiting to expire; retry later",
      };
    }
    if (begin.status === "replayed") {
      return this.replay(begin.claim, request.messageId);
    }
    if (begin.status === "in_progress") {
      const running = this.active.get(key);
      if (running) return await running;
      // The row survived a crash or isolate restart with no live attempt:
      // upload may have happened, so preserve the claim as unknown.
      this.ledger.markUnknown(key);
      return {
        status: "unknown",
        code: "draft_status_unknown",
        message: DRAFT_STATUS_UNKNOWN_MESSAGE,
        ...(begin.claim.messageId ? { messageId: begin.claim.messageId } : {}),
      };
    }

    const run = (async (): Promise<DraftSaveReport> => {
      const outcome = await this.runAppend(append);
      if (outcome.status === "saved") {
        this.ledger.markSaved(key, outcome.appendUid ?? null);
        return this.toReport(outcome, request.messageId);
      }
      if (outcome.status === "failed") {
        this.ledger.release(key);
        return this.toReport(outcome, request.messageId);
      }
      this.ledger.markUnknown(key);
      return this.toReport(outcome, request.messageId);
    })();
    this.active.set(key, run);
    try {
      return await run;
    } finally {
      if (this.active.get(key) === run) this.active.delete(key);
    }
  }

  private async runAppend(append: () => Promise<DraftAppendOutcome>): Promise<DraftAppendOutcome> {
    try {
      return await append();
    } catch (error) {
      // An unexpected exception after claiming is conservative: never retry.
      const code = error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code).toLowerCase()
        : "internal_error";
      return { status: "unknown", code: `imap_${code}`, message: DRAFT_STATUS_UNKNOWN_MESSAGE };
    }
  }

  private toReport(outcome: DraftAppendOutcome, messageId: string): DraftSaveReport {
    if (outcome.status === "saved") {
      const appendUid = outcome.appendUid ?? undefined;
      return {
        status: "saved",
        messageId,
        ...(appendUid ? { appendUid } : {}),
      };
    }
    if (outcome.status === "failed") {
      return {
        status: "failed",
        ...(outcome.httpStatus ? { httpStatus: outcome.httpStatus } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        ...(outcome.message ? { message: outcome.message } : {}),
      };
    }
    return {
      status: "unknown",
      code: outcome.code ?? "draft_status_unknown",
      message: outcome.message ?? DRAFT_STATUS_UNKNOWN_MESSAGE,
      messageId,
    };
  }

  private replay(claim: DraftClaimRow, fallbackMessageId: string): DraftSaveReport {
    const messageId = claim.messageId ?? fallbackMessageId;
    if (claim.state === "saved") {
      return {
        status: "saved",
        messageId,
        ...(claim.appendUid ? { appendUid: claim.appendUid } : {}),
      };
    }
    return {
      status: "unknown",
      code: "draft_status_unknown",
      message: DRAFT_STATUS_UNKNOWN_MESSAGE,
      messageId,
    };
  }
}
