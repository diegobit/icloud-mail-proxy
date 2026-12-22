// Shared, transport-agnostic logic for the iCloud Mail proxy.
//
// This module knows nothing about HTTP or MCP: it takes an Env plus plain
// parameters, talks to IMAP via ImapSession, parses messages with postal-mime
// and returns the typed shapes from src/types.ts. Client-side problems are
// signalled with ApiError (carrying an HTTP-ish status + machine code); the
// callers translate ApiError / ImapError into their own wire formats.

import PostalMime from "postal-mime";
import type { Address as PMAddress, Email as PMEmail } from "postal-mime";
import { ImapError, ImapSession } from "./imap";
import { ImapParseError } from "./imap-parse";
import { htmlToText } from "./html-text";
import { isMessageId, splitReferences } from "./mime-build";
import { selectPage } from "./paging";
import { buildSearchCriteria } from "./search-criteria";
import {
  isAttachmentPart,
  listAttachments,
  parseBodyStructure,
  parseImapList,
  quoteImapString,
  type AttachmentPart,
  type BodyPart,
  type BodyPartLeaf,
} from "./imap-parse";
import { decodeTransferEncoding } from "./mime-decode";
import type {
  Address,
  AttachmentInfo,
  Env,
  MessageDetail,
  MessageSummary,
  SearchParams,
  SearchResult,
} from "./types";

/** Thrown for client-attributable failures (bad input, not found, too large). */
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const MS_PER_DAY = 86_400_000;

/**
 * Run fn; if it fails because the server dropped the connection (ImapError
 * "BYE"), run it exactly once more with a fresh connection. Any other failure —
 * including on the retry — propagates, so deterministic errors (ApiError,
 * NO/BAD/PARSE) and TIMEOUT are never retried.
 */
export async function withRetryOnce<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ImapError && e.code === "BYE") {
      return await fn();
    }
    throw e;
  }
}

/**
 * Verify end-to-end IMAP connectivity: open a session (LOGIN) and log out
 * immediately (LOGOUT) — no EXAMINE, no data is touched. Errors propagate
 * uncaught (no retry) so a health check reports the connection's real,
 * current state rather than masking a transient failure.
 */
export async function healthCheck(env: Env): Promise<{ ok: true; imapLatencyMs: number }> {
  const start = Date.now();
  const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
  await session.logout();
  return { ok: true, imapLatencyMs: Date.now() - start };
}

/** Parse ALLOWED_MAILBOXES ("A,B,C") into a trimmed, non-empty list. */
export function listMailboxes(env: Env): string[] {
  return env.ALLOWED_MAILBOXES.split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function assertMailboxAllowed(env: Env, mailbox: string): void {
  const allowed = listMailboxes(env);
  if (!allowed.includes(mailbox)) {
    throw new ApiError(
      400,
      "mailbox_not_allowed",
      `mailbox not allowed: ${JSON.stringify(mailbox)}; allowed: ${allowed.join(", ")}`,
    );
  }
}

/** Positive integer env var with a sane fallback. */
function intEnv(value: string, fallback: number): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** Parse a strict YYYY-MM-DD date (UTC midnight); reject anything else. */
function parseYmd(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) {
    throw new ApiError(400, "invalid_date", `date must be YYYY-MM-DD: ${s}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw new ApiError(400, "invalid_date", `invalid calendar date: ${s}`);
  }
  return d;
}

/** Current date as UTC midnight. */
function todayUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Flatten a postal-mime address (or list/group) into our Address[] shape. */
function mapAddresses(input: PMAddress | PMAddress[] | undefined): Address[] {
  if (!input) return [];
  const list = Array.isArray(input) ? input : [input];
  const out: Address[] = [];
  for (const a of list) {
    if (a.group) {
      for (const member of a.group) {
        out.push({ name: member.name || null, address: member.address ?? null });
      }
    } else {
      out.push({ name: a.name || null, address: a.address ?? null });
    }
  }
  return out;
}

/** Parse raw RFC822 bytes (or header-only bytes) with postal-mime. */
async function parseEmail(bytes: Uint8Array): Promise<PMEmail> {
  return new PostalMime().parse(bytes);
}

/**
 * Append a blank line so a header-only section parses as a headerless-body
 * message. Appending an extra CRLF pair is harmless when one is already there.
 */
function ensureHeaderTerminator(bytes: Uint8Array): Uint8Array {
  const sep = new TextEncoder().encode("\r\n\r\n");
  const out = new Uint8Array(bytes.length + sep.length);
  out.set(bytes, 0);
  out.set(sep, bytes.length);
  return out;
}

function attachmentByteLength(content: ArrayBuffer | Uint8Array | string): number | null {
  if (content instanceof Uint8Array) return content.byteLength;
  if (content instanceof ArrayBuffer) return content.byteLength;
  return null;
}

/**
 * Decide whether a message has attachments from its raw BODYSTRUCTURE text.
 * Parsing is best-effort: any malformed or missing structure yields null
 * rather than failing the whole search.
 */
function hasAttachmentsFromBodyStructure(bodyStructure: string | null): boolean | null {
  if (!bodyStructure) return null;
  try {
    const nodes = parseImapList(bodyStructure);
    const first = nodes[0];
    if (nodes.length !== 1 || !Array.isArray(first)) return null;
    return listAttachments(parseBodyStructure(first)).length > 0;
  } catch {
    return null;
  }
}

export function searchWindowStart(env: Env) {
  const maxSearchDays = intEnv(env.MAX_SEARCH_DAYS, 90);
  return { maxSearchDays, minAfter: new Date(todayUtc().getTime() - maxSearchDays * MS_PER_DAY) };
}

export async function searchMail(env: Env, params: SearchParams): Promise<SearchResult> {
  assertMailboxAllowed(env, params.mailbox);

  const maxResults = intEnv(env.MAX_RESULTS, 20);

  let limit = params.limit ?? maxResults;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new ApiError(400, "invalid_limit", "limit must be a positive integer");
  }
  if (limit > maxResults) limit = maxResults;

  if (
    params.beforeUid !== undefined &&
    (!Number.isSafeInteger(params.beforeUid) || params.beforeUid <= 0)
  ) {
    throw new ApiError(400, "invalid_before_uid", "beforeUid must be a positive integer");
  }

  // Date window. The default lower bound (today - MAX_SEARCH_DAYS) always
  // applies; an explicit `after` can only narrow it, never widen it.
  const {minAfter} = searchWindowStart(env);
  const requestedAfter = params.after ? parseYmd(params.after) : null;
  const effectiveAfter =
    requestedAfter && requestedAfter.getTime() > minAfter.getTime()
      ? requestedAfter
      : minAfter;
  const beforeDate = params.before ? parseYmd(params.before) : null;

  if (beforeDate && beforeDate <= effectiveAfter) {
    throw new ApiError(400, "empty_search_window", "before must be later than the effective after date " + effectiveAfter.toISOString().slice(0, 10));
  }

  // Every criterion comes from the one builder over the closed shape: the
  // caller never supplies SEARCH text (src/search-criteria.ts).
  const criteria = buildSearchCriteria(
    { since: effectiveAfter, before: beforeDate },
    {
      from: params.from,
      to: params.to,
      cc: params.cc,
      subject: params.subject,
      text: params.text,
      not: params.not,
      unseen: params.unseen,
      flagged: params.flagged,
    },
  );
  if (params.hasAttachment !== undefined && typeof params.hasAttachment !== "boolean") {
    throw new ApiError(400, "invalid_criteria", "hasAttachment must be a boolean");
  }

  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const examined = await session.examine(params.mailbox);
      const matched = await session.uidSearch(criteria);
      const total = matched.length;

      // Highest UIDs are the newest messages; take the newest `limit` matches
      // older than the beforeUid cursor (when supplied).
      const { page: selected, nextBeforeUid } = selectPage(matched, limit, params.beforeUid);

      const envelopes = await session.fetchEnvelopes(selected);
      const messages: MessageSummary[] = [];
      let attachmentUnknownCount = 0;
      for (const env0 of envelopes) {
        // hasAttachment is not an IMAP SEARCH key: it filters the fetched
        // page, so a page can hold fewer than `limit` messages.
        const hasAttachments = hasAttachmentsFromBodyStructure(env0.bodyStructure);
        if (hasAttachments === null) attachmentUnknownCount++;
        if (params.hasAttachment !== undefined && hasAttachments !== params.hasAttachment) continue;
        const parsed = await parseEmail(ensureHeaderTerminator(env0.headerBytes));
        const flags = env0.flags.map((f) => f.toLowerCase());
        messages.push({
          mailbox: params.mailbox,
          uidValidity: examined.uidValidity,
          uid: env0.uid,
          date: parsed.date ?? env0.internalDate ?? null,
          from: mapAddresses(parsed.from),
          to: mapAddresses(parsed.to),
          subject: parsed.subject ?? null,
          size: env0.size,
          seen: flags.includes("\\seen"),
          flagged: flags.includes("\\flagged"),
          answered: flags.includes("\\answered"),
          hasAttachments,
        });
      }
      messages.sort((a, b) => b.uid - a.uid);

      return {
        mailbox: params.mailbox,
        uidValidity: examined.uidValidity,
        window: {
          after: effectiveAfter.toISOString().slice(0, 10),
          before: params.before ?? null,
          clipped: requestedAfter !== null && requestedAfter < minAfter,
        },
        total,
        attachmentUnknownCount,
        messages,
        nextBeforeUid,
      };
    } finally {
      await session.logout();
    }
  });
}

export async function getMessage(
  env: Env,
  mailbox: string,
  uidValidity: number,
  uid: number,
  maxChars?: number,
): Promise<MessageDetail> {
  if (maxChars !== undefined && (!Number.isSafeInteger(maxChars) || maxChars < 1)) {
    throw new ApiError(400, "invalid_max_chars", "maxChars must be a positive integer");
  }
  assertMailboxAllowed(env, mailbox);
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
    throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  }

  const maxBytes = intEnv(env.MAX_MESSAGE_BYTES, 3_145_728);

  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const examined = await session.examine(mailbox);
      if (examined.uidValidity !== uidValidity) {
        throw new ApiError(
          409,
          "uidvalidity_mismatch",
          `UIDVALIDITY changed (now ${examined.uidValidity}); re-run the search to get fresh ids`,
        );
      }

      let size: number;
      try {
        size = await session.fetchSize(uid);
      } catch (e) {
        // No FETCH data for this UID (or unparseable) => the message is gone.
        const code = (e as { code?: string }).code;
        if (code === "PARSE" || code === "NO") {
          throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
        }
        throw e;
      }
      // Oversized messages are fetched partially (first maxBytes bytes) and
      // flagged, rather than refused with a 413.
      const truncated = size > maxBytes;
      const raw = truncated
        ? await session.fetchRawPartial(uid, maxBytes)
        : await session.fetchRaw(uid, maxBytes);

      let parsed: PMEmail;
      try {
        parsed = await parseEmail(raw);
      } catch (e) {
        // postal-mime tolerates truncated input, but a cut mid-structure can
        // still make it throw. For a truncated fetch, degrade to a minimal,
        // clearly-flagged detail instead of surfacing a 500.
        if (!truncated) throw e;
        return {
          id: { mailbox, uidValidity, uid },
          date: null,
          from: [],
          to: [],
          cc: [],
          subject: null,
          messageId: null,
          replyTo: [], suggestedReplyTo: [], inReplyTo: null, references: [], textShortened: false,
          untrustedEmailContent: { text: null, textSource: null },
          attachments: [],
          truncated: true,
        };
      }

      // Same classification rule as hasAttachments and get_mail_attachment
      // (isAttachmentPart), so the list and its indices line up with both:
      // unnamed inline parts (newsletter images) are not listed here.
      const attachments: AttachmentInfo[] = parsed.attachments
        .filter((att) =>
          isAttachmentPart(att.mimeType ?? "", att.disposition ?? null, att.filename ?? null),
        )
        .map((att, index) => ({
          index,
          filename: att.filename ?? null,
          mimeType: att.mimeType ?? null,
          size: attachmentByteLength(att.content),
        }));

      // Body text is untrusted third-party content; raw HTML is never surfaced.
      // Prefer the message's own plain-text part; otherwise derive text from the
      // HTML part so HTML-only messages are not returned empty.
      let text: string | null = parsed.text ?? null;
      let textSource: "text" | "html" | null = text !== null ? "text" : null;
      if (text === null && parsed.html) {
        text = htmlToText(parsed.html);
        textSource = "html";
      }

      let textShortened = false;
      if (text && maxChars !== undefined && text.length > maxChars) {
        let remaining = maxChars;
        let end = 0;
        for (const char of text) {
          if (remaining-- === 0) break;
          end += char.length;
        }
        textShortened = end < text.length;
        text = text.slice(0, end);
      }
      const replyTo = mapAddresses(parsed.replyTo);
      const from = mapAddresses(parsed.from);
      return {
        id: { mailbox, uidValidity, uid },
        replyTo,
        suggestedReplyTo: replyTo.length ? replyTo : from,
        inReplyTo: splitReferences(parsed.inReplyTo)[0] ?? null,
        references: splitReferences(parsed.references).slice(-20),
        textShortened,
        date: parsed.date ?? null,
        from,
        to: mapAddresses(parsed.to),
        cc: mapAddresses(parsed.cc),
        subject: parsed.subject ?? null,
        messageId: isMessageId(parsed.messageId) ? parsed.messageId : null,
        untrustedEmailContent: { text, textSource },
        attachments,
        truncated,
      };
    } finally {
      await session.logout();
    }
  });
}

/** The two mailbox mutations this proxy performs (plans/mailbox-mutations.md). */
export type MutationAction = "archive" | "trash" | "restore";

/** Destinations used when the corresponding env var is unset or blank. */
const DEFAULT_MUTATION_DESTINATION: Record<MutationAction, string> = {
  archive: "Archive",
  trash: "Deleted Messages",
  restore: "INBOX",
};

export interface MutationResult {
  ok: true;
  action: MutationAction;
  mailbox: string;
  uid: number;
  destination: string;
}

/**
 * Resolve an action's one fixed destination from configuration. The request
 * never names it: the worst a prompt-injected caller can do is file a message
 * into Archive or the trash, or pull one back into INBOX, where the owner can
 * still see it.
 */
function mutationDestination(env: Env, action: MutationAction): string {
  // A restore always lands in INBOX: there is no configuration for it, so a
  // message cannot be pulled out of the trash straight into another folder.
  if (action === "restore") return DEFAULT_MUTATION_DESTINATION.restore;
  const configured =
    action === "archive" ? env.ALLOWED_ARCHIVE_MAILBOX : env.ALLOWED_TRASH_MAILBOX;
  const trimmed = (configured ?? "").trim();
  const destination = trimmed.length > 0 ? trimmed : DEFAULT_MUTATION_DESTINATION[action];
  try {
    // The same guard the session applies: printable ASCII, no CR/LF/NUL.
    quoteImapString(destination);
  } catch {
    throw new ApiError(
      500,
      "invalid_mutation_destination",
      `the configured ${action} mailbox is not a valid IMAP mailbox name`,
    );
  }
  return destination;
}

/**
 * The only mailboxes a restore may pull from: the two folders this server
 * itself files into. The trash is deliberately absent from ALLOWED_MAILBOXES
 * (it is not meant to be readable through this proxy), so the usual allowlist
 * cannot be the guard here — this closed pair is.
 */
function restoreSources(env: Env): string[] {
  return [mutationDestination(env, "archive"), mutationDestination(env, "trash")];
}

/**
 * File one message into a fixed destination: `archive` -> ALLOWED_ARCHIVE_MAILBOX,
 * `trash` -> ALLOWED_TRASH_MAILBOX, `restore` -> INBOX. It can never expunge
 * permanently: trashing moves the message into iCloud's trash, where it
 * stays recoverable for the server's
 * retention window, and a restore only pulls it back out.
 *
 * Re-running is safe: a uid that is no longer in the source mailbox is a 404
 * message_not_found, and after a "BYE" retry the message may already have moved.
 */
export async function mutateMessage(
  env: Env,
  action: MutationAction,
  mailbox: string,
  uidValidity: number,
  uid: number,
  options: { principal?: string } = {},
): Promise<MutationResult> {
  if (action === "restore") {
    const sources = restoreSources(env);
    if (!sources.includes(mailbox)) {
      throw new ApiError(
        400,
        "restore_source_not_allowed",
        `restore only moves a message out of ${sources
          .map((name) => JSON.stringify(name))
          .join(" or ")}`,
      );
    }
  } else {
    assertMailboxAllowed(env, mailbox);
  }
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
    throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  }
  const destination = mutationDestination(env, action);
  if (mailbox === destination) {
    throw new ApiError(
      400,
      "destination_is_source",
      `mailbox ${JSON.stringify(mailbox)} is already the ${action} destination`,
    );
  }

  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const selected = await session.select(mailbox);
      if (selected.uidValidity !== uidValidity) {
        throw new ApiError(
          409,
          "uidvalidity_mismatch",
          `UIDVALIDITY changed (now ${selected.uidValidity}); re-run the search to get fresh ids`,
        );
      }

      // RFC 6851 lets a server answer a UID MOVE of a missing uid with OK, so
      // the message is proven to exist first: a stale id must not look like a
      // successful move.
      try {
        await session.fetchSize(uid);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "PARSE" || code === "NO") {
          throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
        }
        throw e;
      }

      try {
        await session.uidMove(uid, destination);
      } catch (e) {
        if (e instanceof ImapError && e.code === "UNSUPPORTED") {
          throw new ApiError(
            502,
            "unsupported_move",
            "the mail server supports neither MOVE nor UIDPLUS, so the message cannot be filed safely",
          );
        }
        if (e instanceof ImapError && e.code === "UNKNOWN") {
          // The COPY fallback is not atomic: a failed or ambiguous follow-up
          // can leave the copy in the destination and the message still in the
          // source. Never retry this automatically — that is how a message
          // gets filed twice.
          throw new ApiError(
            502,
            "mutation_state_unknown",
            "the move did not finish; the message may already be in the destination, possibly with the source still present. Check both mailboxes before acting — re-running can file a duplicate.",
          );
        }
        throw e;
      }

      // Metadata only, and no durable trail: wrangler tail shows the line.
      console.log(
        "mail_mutation",
        JSON.stringify({
          principal: options.principal ?? "unknown",
          action,
          mailbox,
          uid,
          destination,
        }),
      );

      return { ok: true as const, action, mailbox, uid, destination };
    } finally {
      await session.logout();
    }
  });
}

/** Mark one existing message read without moving it or changing other flags. */
export async function markMessageRead(
  env: Env,
  mailbox: string,
  uidValidity: number,
  uid: number,
  options: { principal?: string } = {},
): Promise<{ ok: true; action: "read"; mailbox: string; uid: number; seen: true }> {
  assertMailboxAllowed(env, mailbox);
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
    throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  }

  // Adding \\Seen is idempotent, so a dropped connection can be retried safely.
  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const selected = await session.select(mailbox);
      if (selected.uidValidity !== uidValidity) {
        throw new ApiError(
          409,
          "uidvalidity_mismatch",
          `UIDVALIDITY changed (now ${selected.uidValidity}); re-run the search to get fresh ids`,
        );
      }
      // UID STORE of a missing uid can return OK without changing anything.
      try {
        await session.fetchSize(uid);
      } catch (e) {
        if (e instanceof ImapError && (e.code === "PARSE" || e.code === "NO")) {
          throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
        }
        throw e;
      }
      await session.uidMarkRead(uid);
      console.log(
        "mail_mutation",
        JSON.stringify({ principal: options.principal ?? "unknown", action: "read", mailbox, uid }),
      );
      return { ok: true as const, action: "read" as const, mailbox, uid, seen: true as const };
    } finally {
      await session.logout();
    }
  });
}

export async function setMailFlag(
  env: Env, mailbox: string, uidValidity: number, uid: number,
  flag: "seen" | "flagged", value: boolean, options: { principal?: string } = {},
) {
  assertMailboxAllowed(env, mailbox);
  if (flag !== "seen" && flag !== "flagged" || typeof value !== "boolean") throw new ApiError(400, "invalid_flag", "unsupported flag or value");
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const selected = await session.select(mailbox);
      if (selected.uidValidity !== uidValidity) throw new ApiError(409, "uidvalidity_mismatch", "UIDVALIDITY changed; re-run the search");
      try { await session.fetchSize(uid); }
      catch (e) {
        if (e instanceof ImapError && (e.code === "PARSE" || e.code === "NO")) throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
        throw e;
      }
      await session.uidSetFlag(uid, flag, value);
      console.log("mail_mutation", JSON.stringify({ principal: options.principal ?? "unknown", action: "flag", mailbox, uid, flag, value }));
      return { ok: true as const, action: "flag" as const, mailbox, uid, flag, value };
    } finally { await session.logout(); }
  });
}

/**
 * Fetch the parent message of a reply or a forward (plans/email-send.md,
 * step 5): the headers needed for threading (message id, references,
 * subject, display from), the text body a forward quotes, and the names of
 * attachments a v1 forward does not carry. Same mailbox allowlist and
 * UIDVALIDITY checks as the read tools.
 */
export interface CompositionParent {
  messageId: string | null;
  references: string[];
  subject: string | null;
  fromDisplay: string | null;
  date: string | null;
  text: string | null;
  attachmentNames: string[];
}

export async function fetchParentForComposition(
  env: Env,
  mailbox: string,
  uidValidity: number,
  uid: number,
): Promise<CompositionParent> {
  assertMailboxAllowed(env, mailbox);
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
    throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  }
  const maxBytes = intEnv(env.MAX_MESSAGE_BYTES, 3_145_728);

  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const examined = await session.examine(mailbox);
      if (examined.uidValidity !== uidValidity) {
        throw new ApiError(
          409,
          "uidvalidity_mismatch",
          `UIDVALIDITY changed (now ${examined.uidValidity}); re-run the search to get fresh ids`,
        );
      }
      let size: number;
      try {
        size = await session.fetchSize(uid);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "PARSE" || code === "NO") {
          throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
        }
        throw e;
      }
      const truncated = size > maxBytes;
      const raw = truncated
        ? await session.fetchRawPartial(uid, maxBytes)
        : await session.fetchRaw(uid, maxBytes);

      const empty: CompositionParent = {
        messageId: null,
        references: [],
        subject: null,
        fromDisplay: null,
        date: null,
        text: null,
        attachmentNames: [],
      };
      let parsed: PMEmail;
      try {
        parsed = await parseEmail(raw);
      } catch (e) {
        if (!truncated) throw e;
        return empty;
      }

      const from = mapAddresses(parsed.from)[0] ?? null;
      const fromDisplay = from
        ? from.name && from.address
          ? `${from.name} <${from.address}>`
          : from.address
        : null;
      const attachmentNames = parsed.attachments
        .filter((att) => isAttachmentPart(att.mimeType ?? "", att.disposition ?? null, att.filename ?? null))
        .map((att) => att.filename ?? "unnamed attachment");
      let text: string | null = parsed.text ?? null;
      if (text === null && parsed.html) text = htmlToText(parsed.html);

      return {
        messageId: parsed.messageId ?? null,
        references: splitReferences(parsed.references),
        subject: parsed.subject ?? null,
        fromDisplay,
        date: parsed.date ?? null,
        text,
        attachmentNames,
      };
    } finally {
      await session.logout();
    }
  });
}

/** Parse ALLOWED_ATTACHMENT_TYPES into a trimmed, lowercased, non-empty list. */
function listAttachmentTypes(env: Env): string[] {
  return env.ALLOWED_ATTACHMENT_TYPES.split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

/**
 * An attachment MIME type is allowed if it matches any configured entry: an
 * entry ending in "/" is a type-prefix match ("image/" allows "image/png"), an
 * entry without one must match the full type exactly.
 */
function isAttachmentTypeAllowed(mimeType: string, allowed: string[]): boolean {
  const t = mimeType.toLowerCase();
  return allowed.some((entry) => (entry.endsWith("/") ? t.startsWith(entry) : t === entry));
}

/** Find the non-multipart leaf with the given RFC 3501 part number, or null. */
function findLeafByPartNumber(root: BodyPart, partNumber: string): BodyPartLeaf | null {
  let found: BodyPartLeaf | null = null;
  const walk = (part: BodyPart): void => {
    if ("multipart" in part) {
      for (const child of part.children) walk(child);
      return;
    }
    if (part.partNumber === partNumber) found = part;
  };
  walk(root);
  return found;
}

/**
 * Fetch and decode a single attachment (by its index in the message's
 * listAttachments enumeration) subject to the type allowlist and size cap.
 * Returns the DECODED bytes plus the attachment's filename and MIME type.
 */
export async function getAttachment(
  env: Env,
  mailbox: string,
  uidValidity: number,
  uid: number,
  index: number,
): Promise<{ filename: string | null; mimeType: string; bytes: Uint8Array }> {
  assertMailboxAllowed(env, mailbox);
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
    throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new ApiError(400, "invalid_index", "attachment index must be a non-negative integer");
  }

  const allowedTypes = listAttachmentTypes(env);
  const maxBytes = intEnv(env.MAX_ATTACHMENT_BYTES, 2_097_152);

  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD);
    try {
      const examined = await session.examine(mailbox);
      if (examined.uidValidity !== uidValidity) {
        throw new ApiError(
          409,
          "uidvalidity_mismatch",
          `UIDVALIDITY changed (now ${examined.uidValidity}); re-run the search to get fresh ids`,
        );
      }

      const bodyStructure = await session.fetchBodyStructure(uid);
      if (bodyStructure === null) {
        throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
      }

      let root: BodyPart;
      let attachments: AttachmentPart[];
      try {
        const nodes = parseImapList(bodyStructure);
        const first = nodes[0];
        if (!Array.isArray(first)) throw new ImapParseError("no body-part list");
        root = parseBodyStructure(first);
        attachments = listAttachments(root);
      } catch {
        // We cannot enumerate the parts, so we cannot safely serve one. This is
        // an upstream-shape problem (the server sent a BODYSTRUCTURE we cannot
        // parse), hence a 502 rather than a client 4xx.
        throw new ApiError(502, "bodystructure_unparseable", "could not parse the message structure");
      }

      const attachment = attachments[index];
      if (!attachment) {
        throw new ApiError(404, "attachment_not_found", `no attachment at index ${index}`);
      }

      const mimeType = attachment.mimeType.toLowerCase();
      if (!isAttachmentTypeAllowed(mimeType, allowedTypes)) {
        throw new ApiError(
          415,
          "attachment_type_not_allowed",
          `attachment type ${mimeType} is not downloadable; allowed prefixes: ${allowedTypes.join(", ")}`,
        );
      }
      // BODYSTRUCTURE size is the size of the ENCODED form, which is exactly
      // what fetchPart transfers, so the cap applies to it directly.
      if (attachment.size !== null && attachment.size > maxBytes) {
        throw new ApiError(
          413,
          "attachment_too_large",
          `attachment is ${attachment.size} bytes, over the ${maxBytes}-byte limit`,
        );
      }

      const leaf = findLeafByPartNumber(root, attachment.partNumber);
      // maxBytes also backstops the transfer when the declared size is unknown.
      const raw = await session.fetchPart(uid, attachment.partNumber, maxBytes);
      let bytes: Uint8Array;
      try {
        bytes = decodeTransferEncoding(raw, leaf?.encoding ?? null);
      } catch (e) {
        if (e instanceof ImapParseError) {
          throw new ApiError(502, "attachment_undecodable", "attachment could not be decoded");
        }
        throw e;
      }
      return { filename: attachment.filename, mimeType: attachment.mimeType, bytes };
    } finally {
      await session.logout();
    }
  });
}
