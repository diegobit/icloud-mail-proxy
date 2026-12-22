// The SendLedger Durable Object (plans/email-send.md, "Owner revision").
//
// One instance per deployment holds the UTC quota counters, the
// duplicate-send window and the audit trail in SQLite storage, and it is the
// only place that talks to SMTP or performs the IMAP APPEND for a draft. The
// reservation is committed synchronously before the network await, so two
// concurrent attempts cannot both consume the same quota.
//
// The earlier design kept drafts and an approval state machine here; the
// owner's revision removed both, and the leftover `drafts` table is dropped
// on first start.

import { DurableObject } from "cloudflare:workers";
import { ImapError, ImapSession } from "./imap";
import type { AppendUid } from "./imap-append";
import { composeMessage, type ComposeRequest } from "./send";
import { ApiError } from "./core";
import {
  base64ToBytes,
  DraftLedgerCore,
  DraftSaveService,
  SendLedgerCore,
  type AuditEntry,
  type DraftAppendOutcome,
  type DraftClaimRow,
  type DraftLedgerStore,
  type DraftSaveReport,
  type LedgerStore,
} from "./send-ledger-core";
import { readSendConfig } from "./send-policy";
import { resolveSmtpTarget, SmtpError, sendMail } from "./smtp";
import { cloudflareSocketFactory } from "./smtp-socket";
import type { Env } from "./types";

export const DRAFTS_MAILBOX = "Drafts";
export const SENT_MAILBOX = "Sent Messages";

/** SMTP failures that leave nothing delivered and may be retried by hand. */
const RETRYABLE_SMTP_CODES = new Set(["smtp_unavailable", "smtp_auth_failed", "smtp_tls_failed", "smtp_protocol"]);

export interface DirectSendInput {
  rawB64: string;
  recipients: string[];
  hash: string;
  allowDuplicate: boolean;
  principal: string | null;
}

export interface DirectSendReport {
  status: "sent" | "failed" | "unknown" | "refused";
  code?: string;
  message?: string;
  replyCode?: number;
  retryable?: boolean;
  durationMs?: number;
}

export interface SaveDraftInput {
  draft: ComposeRequest;
  principal: string | null;
  /** Optional caller key for safe retries; never stored or logged raw. */
  requestId?: string;
  /** SHA-256 digest of the stable draft inputs (recipients, Bcc, text, parent). */
  digest: string;
  /** Message-ID of the serialized draft, recorded as part of the outcome. */
  messageId: string;
}

export type SaveDraftReport = DraftSaveReport;
export type { AppendUid };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS usage (
     day TEXT PRIMARY KEY,
     messages INTEGER NOT NULL,
     recipients INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS audit (
     ts INTEGER NOT NULL,
     event TEXT NOT NULL,
     principal TEXT,
     rcpt_count INTEGER,
     rcpt_domains_json TEXT,
     bytes INTEGER,
     smtp_code TEXT,
     duration_ms INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts)`,
  `CREATE TABLE IF NOT EXISTS send_claims (
     hash TEXT PRIMARY KEY,
     ts INTEGER NOT NULL DEFAULT 0,
     inflight INTEGER NOT NULL DEFAULT 0,
     claimed_at INTEGER NOT NULL DEFAULT 0
   )`,
  // Additive draft idempotency ledger (plans/mailctl-parity.md, section 3).
  `CREATE TABLE IF NOT EXISTS draft_claims (
     claim_key TEXT PRIMARY KEY,
     digest TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     message_id TEXT,
     append_uid_validity INTEGER,
     append_uid INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS draft_claims_created ON draft_claims(created_at)`,
  // The revision removed server-side drafts; drop what the old schema left.
  `DROP TABLE IF EXISTS drafts`,
  `DROP TABLE IF EXISTS recent_sends`,
];

type SqlRow = Record<string, SqlStorageValue>;

/** LedgerStore over the DO's SQLite storage; every call is synchronous. */
class SqliteLedgerStore implements LedgerStore, DraftLedgerStore {
  constructor(private readonly sql: SqlStorage) {}

  private rows(query: string, ...bindings: SqlStorageValue[]): SqlRow[] {
    return this.sql.exec(query, ...bindings).toArray() as SqlRow[];
  }

  getUsage(day: string): { messages: number; recipients: number } | null {
    const row = this.rows("SELECT messages, recipients FROM usage WHERE day = ?", day)[0];
    if (!row) return null;
    return { messages: Number(row.messages), recipients: Number(row.recipients) };
  }

  setUsage(day: string, messages: number, recipients: number): void {
    this.sql.exec(
      `INSERT INTO usage (day, messages, recipients) VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET messages = excluded.messages, recipients = excluded.recipients`,
      day,
      messages,
      recipients,
    );
  }

  addAudit(entry: AuditEntry): void {
    this.sql.exec(
      "INSERT INTO audit (ts, event, principal, rcpt_count, rcpt_domains_json, bytes, smtp_code, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      entry.ts,
      entry.event,
      entry.principal,
      entry.rcptCount,
      entry.rcptDomains === null ? null : JSON.stringify(entry.rcptDomains),
      entry.bytes,
      entry.smtpCode,
      entry.durationMs,
    );
  }

  pruneAudit(before: number): void {
    this.sql.exec("DELETE FROM audit WHERE ts < ?", before);
  }

  claimSend(hash: string, ts: number): "claimed" | "busy" {
    const row = this.rows("SELECT inflight FROM send_claims WHERE hash = ?", hash)[0];
    if (row && Number(row.inflight) > 0) return "busy";
    this.sql.exec(
      `INSERT INTO send_claims (hash, ts, inflight, claimed_at) VALUES (?, 0, 1, ?)
       ON CONFLICT(hash) DO UPDATE SET inflight = 1, claimed_at = excluded.claimed_at`,
      hash,
      ts,
    );
    return "claimed";
  }

  lastSendAt(hash: string): number | null {
    const row = this.rows("SELECT ts FROM send_claims WHERE hash = ?", hash)[0];
    if (!row) return null;
    const ts = Number(row.ts);
    return ts > 0 ? ts : null;
  }

  keepSend(hash: string, ts: number): void {
    this.sql.exec(
      `INSERT INTO send_claims (hash, ts, inflight, claimed_at) VALUES (?, ?, 0, 0)
       ON CONFLICT(hash) DO UPDATE SET ts = excluded.ts, inflight = 0, claimed_at = 0`,
      hash,
      ts,
    );
  }

  releaseSend(hash: string): void {
    this.sql.exec("UPDATE send_claims SET inflight = 0 WHERE hash = ?", hash);
  }

  pruneSends(before: number): void {
    // An in-flight claim older than the timeout belonged to a crashed
    // attempt: free it, then drop rows with nothing left to remember.
    this.sql.exec(
      "UPDATE send_claims SET inflight = 0 WHERE inflight = 1 AND claimed_at < ?",
      before,
    );
    this.sql.exec("DELETE FROM send_claims WHERE ts < ? AND inflight = 0", before);
  }

  getDraftClaim(key: string): DraftClaimRow | null {
    const row = this.rows(
      "SELECT claim_key, digest, state, created_at, message_id, append_uid_validity, append_uid FROM draft_claims WHERE claim_key = ?",
      key,
    )[0];
    if (!row) return null;
    const state = String(row.state);
    if (state !== "in_flight" && state !== "saved" && state !== "unknown") return null;
    const uidValidity = row.append_uid_validity === null || row.append_uid_validity === undefined ? null : Number(row.append_uid_validity);
    const uid = row.append_uid === null || row.append_uid === undefined ? null : Number(row.append_uid);
    return {
      key: String(row.claim_key),
      digest: String(row.digest),
      state,
      createdAt: Number(row.created_at),
      messageId: row.message_id === null || row.message_id === undefined ? null : String(row.message_id),
      appendUid:
        uidValidity !== null && uid !== null && uidValidity > 0 && uid > 0
          ? { uidValidity, uid }
          : null,
    };
  }

  insertDraftClaim(claim: DraftClaimRow): void {
    this.sql.exec(
      `INSERT INTO draft_claims (claim_key, digest, state, created_at, message_id, append_uid_validity, append_uid)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      claim.key,
      claim.digest,
      claim.state,
      claim.createdAt,
      claim.messageId,
    );
  }

  markDraftClaimSaved(key: string, appendUid: AppendUid | null): void {
    this.sql.exec(
      "UPDATE draft_claims SET state = 'saved', append_uid_validity = ?, append_uid = ? WHERE claim_key = ?",
      appendUid?.uidValidity ?? null,
      appendUid?.uid ?? null,
      key,
    );
  }

  markDraftClaimUnknown(key: string): void {
    this.sql.exec("UPDATE draft_claims SET state = 'unknown' WHERE claim_key = ?", key);
  }

  deleteDraftClaim(key: string): void {
    this.sql.exec("DELETE FROM draft_claims WHERE claim_key = ?", key);
  }

  countDraftClaims(): number {
    const row = this.rows("SELECT COUNT(*) AS n FROM draft_claims")[0];
    return row ? Number(row.n) : 0;
  }

  pruneDraftClaims(before: number): void {
    this.sql.exec("DELETE FROM draft_claims WHERE created_at < ?", before);
  }
}

export class SendLedger extends DurableObject<Env> {
  private readonly core: SendLedgerCore;
  private readonly draftLedger: DraftLedgerCore;
  private readonly drafts: DraftSaveService;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) ctx.storage.sql.exec(statement);
    const store = new SqliteLedgerStore(ctx.storage.sql);
    this.core = new SendLedgerCore(store, (entry) => {
      // Metadata only: never the subject, the body or address local parts.
      console.log("send_event", JSON.stringify(entry));
    });
    this.draftLedger = new DraftLedgerCore(store);
    this.drafts = new DraftSaveService(this.draftLedger, () => Date.now());
    // A fresh instance has no alarm of its own: schedule the daily
    // maintenance sweep (audit prune and stale-claim cleanup) without
    // disturbing one that already exists.
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(Date.now() + 86_400_000);
      }
    });
  }

  /**
   * The direct send: claim quota and the duplicate window, submit over SMTP,
   * finalise. A failure before delivery gives the quota and the hash back so
   * the caller can retry; `unknown` keeps both, because the message may
   * already be queued.
   */
  async send(input: DirectSendInput): Promise<DirectSendReport> {
    const config = readSendConfig(this.env);
    if (!config.ok) return { status: "refused", code: "send_not_configured", message: config.error };

    const raw = base64ToBytes(input.rawB64);
    const started = Date.now();
    const begin = this.core.beginSend(started, input.recipients.length, input.hash, input.allowDuplicate, config.config.caps);
    if (!begin.ok) {
      this.core.audit({
        event: "refused",
        principal: input.principal,
        rcptCount: input.recipients.length,
        rcptDomains: domainsOf(input.recipients),
        bytes: raw.byteLength,
        smtpCode: begin.code,
        durationMs: null,
      });
      return { status: "refused", code: begin.code, message: begin.message };
    }
    const { day } = begin.value;
    this.core.audit({
      event: "send_started",
      principal: input.principal,
      rcptCount: input.recipients.length,
      rcptDomains: domainsOf(input.recipients),
      bytes: raw.byteLength,
      smtpCode: null,
      durationMs: null,
    });

    try {
      const result = await sendMail({
        target: resolveSmtpTarget(this.env),
        user: this.env.ICLOUD_USER,
        appPassword: this.env.ICLOUD_APP_PASSWORD,
        envelopeFrom: config.config.from,
        recipients: input.recipients,
        raw,
        connectSocket: cloudflareSocketFactory,
      });
      this.core.keep(input.hash, Date.now());
      this.core.audit({
        event: "sent",
        principal: input.principal,
        rcptCount: input.recipients.length,
        rcptDomains: domainsOf(input.recipients),
        bytes: raw.byteLength,
        smtpCode: String(result.replyCode),
        durationMs: Date.now() - started,
      });
      if (config.config.sentCopy) {
        try {
          await this.appendToMailbox(SENT_MAILBOX, ["\\Seen"], raw);
        } catch (error) {
          console.log(
            "send_event",
            JSON.stringify({
              event: "sent_copy_failed",
              error: error instanceof ImapError ? error.code : "unknown",
            }),
          );
        }
      }
      return { status: "sent", replyCode: result.replyCode, durationMs: Date.now() - started };
    } catch (error) {
      const code = error instanceof SmtpError ? error.code : "internal_error";
      const status = error instanceof SmtpError ? (code === "send_status_unknown" ? "unknown" : "failed") : "unknown";
      const retryable = error instanceof SmtpError && RETRYABLE_SMTP_CODES.has(code);
      if (status === "unknown") {
        // Ambiguous: keep the quota and the hash, never retry automatically.
        this.core.keep(input.hash, Date.now());
      } else {
        this.core.release(day, input.recipients.length, input.hash);
      }
      this.core.audit({
        event: status,
        principal: input.principal,
        rcptCount: input.recipients.length,
        rcptDomains: domainsOf(input.recipients),
        bytes: raw.byteLength,
        smtpCode: code,
        durationMs: Date.now() - started,
      });
      return {
        status,
        code,
        message: error instanceof Error ? error.message : "send failed",
        retryable,
        durationMs: Date.now() - started,
      };
    }
  }

  /** Compose-and-append: the message lands in iCloud's real Drafts folder. */
  async saveDraft(input: SaveDraftInput): Promise<SaveDraftReport> {
    const started = Date.now();
    let bytes = 0;
    const report = await this.drafts.save(
      {
        account: this.env.ICLOUD_USER,
        principal: input.principal,
        requestId: input.requestId,
        digest: input.digest,
        messageId: input.messageId,
      },
      async () => {
        let composed;
        try {
          composed = await composeMessage(this.env, input.draft, {includeBcc: true, messageId: input.messageId});
        } catch (error) {
          // No APPEND has started, so release the claim on compose failure.
          if (error instanceof ApiError) {
            return {status: "failed", code: error.code, message: error.message, httpStatus: error.status};
          }
          return {status: "failed", code: "compose_failed", message: "could not compose draft"};
        }
        bytes = composed.raw.byteLength;
        return this.appendDraft(composed.raw);
      },
    );
    this.auditDraft(input, bytes, report, started);
    return report;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.core.sweep(now);
    this.draftLedger.sweep(now);
    // Daily maintenance keeps the audit prune running on an idle deployment.
    this.ctx.storage.setAlarm(now + 86_400_000);
  }

  /** One APPEND attempt; classifies definite refusal vs uncertain acceptance. */
  private async appendDraft(raw: Uint8Array): Promise<DraftAppendOutcome> {
    let session: ImapSession;
    try {
      session = await ImapSession.open(this.env.ICLOUD_USER, this.env.ICLOUD_APP_PASSWORD);
    } catch (error) {
      // No APPEND was attempted, so the draft definitely was not saved.
      return {
        status: "failed",
        code: error instanceof ImapError ? `imap_${error.code.toLowerCase()}` : "imap_error",
        message: error instanceof Error ? error.message : "could not connect to IMAP",
      };
    }
    try {
      const appendUid = await session.append(DRAFTS_MAILBOX, ["\\Draft"], raw);
      return appendUid ? { status: "saved", appendUid } : { status: "saved" };
    } catch (error) {
      const code = error instanceof ImapError ? `imap_${error.code.toLowerCase()}` : "imap_error";
      if (!(error instanceof ImapError && error.code === "UNKNOWN")) {
        return {
          status: "failed",
          code,
          message: error instanceof Error ? error.message : "append failed",
        };
      }
      return {
        status: "unknown",
        code: "draft_status_unknown",
        message:
          "the connection dropped after the draft may have been uploaded; it may already be in Drafts — check Drafts before trying again",
      };
    } finally {
      await session.logout();
    }
  }

  /** Append a sent copy or similar raw message to a mailbox. */
  private async appendToMailbox(mailbox: string, flags: string[], raw: Uint8Array): Promise<void> {
    const session = await ImapSession.open(this.env.ICLOUD_USER, this.env.ICLOUD_APP_PASSWORD);
    try {
      await session.append(mailbox, flags, raw);
    } finally {
      await session.logout();
    }
  }

  private auditDraft(input: SaveDraftInput, bytes: number, report: SaveDraftReport, started: number): void {
    const event =
      report.status === "saved"
        ? "draft_saved"
        : report.status === "unknown"
          ? "draft_unknown"
          : report.status === "conflict"
            ? "draft_conflict"
            : "draft_save_failed";
    // Metadata only: no body, no raw requestId, no digest.
    this.core.audit({
      event,
      principal: input.principal,
      rcptCount: input.draft.to.length + (input.draft.cc?.length ?? 0) + (input.draft.bcc?.length ?? 0),
      rcptDomains: null,
      bytes,
      smtpCode: report.code ?? null,
      durationMs: Date.now() - started,
    });
  }
}

function domainsOf(recipients: string[]): string[] {
  const domains = new Set<string>();
  for (const address of recipients) {
    const at = address.lastIndexOf("@");
    if (at > 0) domains.add(address.slice(at + 1).toLowerCase());
  }
  return [...domains];
}
