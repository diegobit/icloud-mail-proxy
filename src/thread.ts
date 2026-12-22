// Bounded, read-only thread discovery (plans/mailctl-parity.md, section 4).
//
// Starts from one composite message id, reads headers with PEEK, follows
// References / In-Reply-To by exact Message-ID comparison and looks for replies
// across the allowed Inbox, Sent and Archive folders. Nothing is joined by
// subject, every bound is hard and every incomplete result carries an explicit
// gap. No persistent index and no writes (EXAMINE only, never SELECT/STORE).

import PostalMime from "postal-mime";
import { htmlToText } from "./html-text";
import { ApiError, listMailboxes, assertMailboxAllowed, withRetryOnce, searchWindowStart } from "./core";
import { ImapError, ImapSession } from "./imap";
import { quoteImapString, toImapDate } from "./imap-parse";
import { isMessageId, sanitizeDerivedHeader } from "./mime-build";
import type { Env } from "./types";

export type ThreadHeaders = Awaited<ReturnType<ImapSession["fetchThreadHeaders"]>>;

export const THREAD_LIMITS = {
  maxFolders: 3,
  maxMessages: 20,
  maxExpansionRounds: 2,
  maxTargetsPerRound: 4,
  maxCommands: 40,
  maxTimeMs: 15_000,
  maxOutputBytes: 16 * 1024,
  maxReferencesPerMessage: 20,
  maxCandidatesPerSearch: 20,
  maxGaps: 32,
} as const;

export interface ThreadId {
  mailbox: string;
  uidValidity: number;
  uid: number;
}

export interface ThreadMessageSummary {
  untrustedExcerpt?: string | null;
  /** Primary id for get_mail_message; equal to ids[0]. */
  id: ThreadId;
  /** All reliable copies of this message, retaining their folder ids. */
  ids: ThreadId[];
  messageId: string | null;
  inReplyTo: string | null;
  subject: string | null;
  from: string | null;
  date: string | null;
}

export type ThreadFolderStatus =
  | "searched"
  | "search_failed"
  | "inaccessible"
  | "uidvalidity_changed"
  | "unsearched";

export interface ThreadFolderResult {
  mailbox: string;
  uidValidity: number | null;
  status: ThreadFolderStatus;
}

export type ThreadGapReason =
  | "folder_inaccessible"
  | "uidvalidity_changed"
  | "header_search_unsupported"
  | "search_failed"
  | "excerpt_unavailable"
  | "fetch_failed"
  | "timeout"
  | "missing_ancestor"
  | "missing_message_id"
  | "reference_limit"
  | "candidate_limit"
  | "message_limit"
  | "target_limit"
  | "expansion_limit"
  | "folder_limit"
  | "command_budget"
  | "time_budget"
  | "output_budget"
  | "gap_limit";

export interface ThreadGap {
  reason: ThreadGapReason;
  mailbox?: string;
  uid?: number;
  messageId?: string;
}

export interface ThreadBounds {
  maxFolders: number;
  maxMessages: number;
  maxExpansionRounds: number;
  maxTargetsPerRound: number;
  maxCommands: number;
  commandsUsed: number;
  maxTimeMs: number;
  elapsedMs: number;
  maxOutputBytes: number;
  outputBytes: number;
  maxSearchDays: number;
  since: string;
}

export interface ThreadResult {
  start: ThreadId;
  messages: ThreadMessageSummary[];
  searchedFolders: string[];
  folders: ThreadFolderResult[];
  partial: boolean;
  gaps: ThreadGap[];
  bounds: ThreadBounds;
}

interface ParsedHeaders {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  referencesTruncated: boolean;
  subject: string | null;
  from: string | null;
  date: string | null;
}

interface Node {
  key: string;
  parsed: ParsedHeaders;
  ids: ThreadId[];
  order: number;
}

interface FolderState {
  mailbox: string;
  uidValidity: number | null;
  status: ThreadFolderStatus;
  enabled: boolean;
  searchFailed: boolean;
}

interface CachedHeaders {
  parsed?: ParsedHeaders;
  failed?: boolean;
}

class BudgetError extends Error {
  readonly reason: "command_budget" | "time_budget";
  constructor(reason: "command_budget" | "time_budget") {
    super(reason);
    this.name = "BudgetError";
    this.reason = reason;
  }
}

class Halt extends Error {
  constructor() {
    super("halt");
    this.name = "Halt";
  }
}

const encoder = new TextEncoder();
const unique = <T>(values: T[]) => [...new Set(values)];

function sameId(a: ThreadId, b: ThreadId): boolean {
  return a.mailbox === b.mailbox && a.uidValidity === b.uidValidity && a.uid === b.uid;
}

function parseHeaders(raw: ThreadHeaders): ParsedHeaders {
  const references = unique(raw.references.filter(isMessageId));
  return {
    messageId: isMessageId(raw.messageId) ? raw.messageId : null,
    inReplyTo: isMessageId(raw.inReplyTo) ? raw.inReplyTo : null,
    references: references.length > THREAD_LIMITS.maxReferencesPerMessage
      ? [references[0], ...references.slice(1 - THREAD_LIMITS.maxReferencesPerMessage)]
      : references,
    referencesTruncated: references.length > THREAD_LIMITS.maxReferencesPerMessage,
    subject: sanitizeDerivedHeader(raw?.subject, 300),
    from: sanitizeDerivedHeader(raw?.from, 320),
    date: sanitizeDerivedHeader(raw?.date, 120),
  };
}

function matchesTarget(parsed: ParsedHeaders, target: string): boolean {
  return (
    parsed.messageId === target ||
    parsed.inReplyTo === target ||
    parsed.references.includes(target)
  );
}

function nodeKey(parsed: ParsedHeaders, mailbox: string, uid: number): string {
  // Forged or reused Message-IDs alone cannot establish duplicate copies.
  return parsed.messageId ? JSON.stringify(parsed) : JSON.stringify([mailbox, uid]);
}

function dateMillis(date: string | null): number | null {
  if (date === null) return null;
  const ms = Date.parse(date);
  return Number.isNaN(ms) ? null : ms;
}

function threadFolders(env: Env, startMailbox: string): {
  folders: string[];
  omitted: string[];
} {
  const allowed = listMailboxes(env);
  const configuredArchive = (env.ALLOWED_ARCHIVE_MAILBOX ?? "").trim();
  const archive = configuredArchive.length > 0 ? configuredArchive : "Archive";
  const canonical = [ "INBOX", "Sent Messages", archive ];
  const ordered = unique([startMailbox, ...canonical]).filter((m) => allowed.includes(m));
  const folders = ordered.slice(0, THREAD_LIMITS.maxFolders);
  const omitted = ordered.slice(THREAD_LIMITS.maxFolders);
  return { folders, omitted };
}

function searchCriteria(since: Date, targetId: string): string {
  const q = quoteImapString(targetId);
  return (
    `SINCE ${toImapDate(since)} ` +
    `OR HEADER Message-ID ${q} ` +
    `OR HEADER In-Reply-To ${q} HEADER References ${q}`
  );
}

/**
 * Discover one bounded conversation from an existing composite message id.
 * Read-only: uses EXAMINE, UID SEARCH and the session's PEEK header fetcher.
 */
export async function getMailThread(
  env: Env,
  mailbox: string,
  uidValidity: number,
  uid: number,
  excerpts = false,
): Promise<ThreadResult> {
  assertMailboxAllowed(env, mailbox);
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
    throw new ApiError(400, "invalid_uidvalidity", "uidValidity must be a positive integer");
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new ApiError(400, "invalid_uid", "uid must be a positive integer");
  }

  const { maxSearchDays, minAfter: since } = searchWindowStart(env);
  const started = Date.now();
  let commandsUsed = 0;
  return withRetryOnce(async () => {
    const session = await ImapSession.open(env.ICLOUD_USER, env.ICLOUD_APP_PASSWORD, {
      timeoutMs: THREAD_LIMITS.maxTimeMs,
    });
    const gaps: ThreadGap[] = [];
    const elapsed = () => Date.now() - started;
    const seenGaps = new Set<string>();
    function addGap(gap: ThreadGap): void {
      const key = JSON.stringify(gap);
      if (seenGaps.has(key)) return;
      seenGaps.add(key);
      if (gaps.length < THREAD_LIMITS.maxGaps - 1) gaps.push(gap);
      else if (gaps.length === THREAD_LIMITS.maxGaps - 1) gaps.push({ reason: "gap_limit" });
    }

    function consumeCommand(): void {
      if (commandsUsed >= THREAD_LIMITS.maxCommands) {
        throw new BudgetError("command_budget");
      }
      if (elapsed() >= THREAD_LIMITS.maxTimeMs) {
        throw new BudgetError("time_budget");
      }
      commandsUsed += 1;
    }

    try {
      const folderPlan = threadFolders(env, mailbox);
      for (const omitted of folderPlan.omitted) {
        addGap({ reason: "folder_limit", mailbox: omitted });
      }

      // The starting mailbox must be valid and readable before anything else;
      // a stale id is a 409, not a partial conversation.
      consumeCommand();
      const rootExamined = await session.examine(mailbox);
      if (rootExamined.uidValidity !== uidValidity) {
        throw new ApiError(
          409,
          "uidvalidity_mismatch",
          `UIDVALIDITY changed (now ${rootExamined.uidValidity}); re-run the search to get fresh ids`,
        );
      }

      let rootRaw: ThreadHeaders | null;
      consumeCommand();
      try {
        rootRaw = await session.fetchThreadHeaders(uid);
      } catch (e) {
        if (e instanceof ImapError && (e.code === "PARSE" || e.code === "NO")) {
          throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
        }
        throw e;
      }
      if (!rootRaw) {
        throw new ApiError(404, "message_not_found", `no message with uid ${uid}`);
      }
      const rootParsed = parseHeaders(rootRaw);
      const rootId: ThreadId = { mailbox, uidValidity, uid };

      if (rootParsed.referencesTruncated) {
        addGap({ reason: "reference_limit", mailbox, uid });
      }
      if (rootParsed.messageId === null) {
        addGap({ reason: "missing_message_id", mailbox, uid });
      }

      const folderStates: FolderState[] = folderPlan.folders.map((name) => ({
        mailbox: name,
        uidValidity: name === mailbox ? uidValidity : null,
        status: name === mailbox ? "searched" : "unsearched",
        enabled: true,
        searchFailed: false,
      }));

      let currentSelected: string | null = mailbox;
      const nodes = new Map<string, Node>();
      const rootKey = nodeKey(rootParsed, mailbox, uid);
      nodes.set(rootKey, { key: rootKey, parsed: rootParsed, ids: [rootId], order: 0 });
      let nextOrder = 1;
      const previews = new Map<string, string>();
      async function preview(key: string, id: ThreadId) {
        consumeCommand();
        try {
          const limit = Math.min(16384, Number(env.MAX_MESSAGE_BYTES) || 16384);
          const raw = await session.fetchRawPartial(id.uid, limit);
          const mail = await new PostalMime().parse(raw);
          const text = mail.text || (mail.html && htmlToText(mail.html));
          if (text?.trim()) {
            previews.set(key, [...text.trim().replace(/\s+/g, " ")].slice(0, 240).join(""));
            return;
          }
        } catch (e) {
          if (e instanceof ImapError && e.code === "BYE") throw e;
          if (e instanceof ImapError && e.code === "TIMEOUT") {
            addGap({reason: "timeout", mailbox: id.mailbox});
            throw new Halt();
          }
        }
        addGap({reason: "excerpt_unavailable", mailbox: id.mailbox, uid: id.uid});
      }

      // PEEK headers already got by (mailbox, uid); a near-match stays cached
      // so a later query for its real id can still use it without refetching.
      const fetchedCache = new Map<string, CachedHeaders>();
      fetchedCache.set(`${mailbox}\u0000${uid}`, { parsed: rootParsed });

      function addNode(parsed: ParsedHeaders, id: ThreadId): { node: Node; added: boolean } {
        const key = nodeKey(parsed, id.mailbox, id.uid);
        const existing = nodes.get(key);
        if (existing) {
          if (!existing.ids.some((other) => sameId(other, id))) existing.ids.push(id);
          return { node: existing, added: false };
        }
        const node: Node = { key, parsed, ids: [id], order: nextOrder++ };
        nodes.set(key, node);
        return { node, added: true };
      }

      async function ensureSelected(folder: FolderState): Promise<boolean> {
        if (!folder.enabled) return false;
        if (currentSelected === folder.mailbox && folder.uidValidity !== null) return true;
        consumeCommand();
        let examined: { uidValidity: number; exists: number };
        try {
          examined = await session.examine(folder.mailbox);
        } catch (e) {
          if (e instanceof ImapError && e.code === "BYE") throw e;
          if (e instanceof ImapError && e.code === "TIMEOUT") {
            addGap({ reason: "timeout", mailbox: folder.mailbox });
            throw new Halt();
          }
          addGap({ reason: "folder_inaccessible", mailbox: folder.mailbox });
          folder.enabled = false;
          folder.status = "inaccessible";
          currentSelected = null;
          return false;
        }
        if (folder.uidValidity !== null && examined.uidValidity !== folder.uidValidity) {
          addGap({ reason: "uidvalidity_changed", mailbox: folder.mailbox });
          folder.enabled = false;
          folder.status = "uidvalidity_changed";
          currentSelected = null;
          return false;
        }
        folder.uidValidity = examined.uidValidity;
        folder.status = "searched";
        currentSelected = folder.mailbox;
        return true;
      }

      function enqueueTargets(candidates: string[], knownTargets: Set<string>): string[] {
        const fresh = unique(
          candidates.filter((id) => isMessageId(id) && !knownTargets.has(id)),
        );
        if (fresh.length > THREAD_LIMITS.maxTargetsPerRound) {
          addGap({ reason: "target_limit" });
        }
        const selected = fresh.slice(0, THREAD_LIMITS.maxTargetsPerRound);
        for (const id of selected) knownTargets.add(id);
        return selected;
      }

      const knownTargets = new Set<string>();
      const initialCandidates: string[] = [];
      if (rootParsed.messageId !== null) initialCandidates.push(rootParsed.messageId);
      // The first reference usually identifies the whole conversation.
      if (rootParsed.references.length) initialCandidates.push(rootParsed.references[0]);
      if (rootParsed.inReplyTo !== null) initialCandidates.push(rootParsed.inReplyTo);
      for (let i = rootParsed.references.length - 1; i >= 0; i--) {
        initialCandidates.push(rootParsed.references[i]);
      }
      let frontier = enqueueTargets(initialCandidates, knownTargets);

      // A general References search also finds every descendant. Reserve
      // the original before newer replies can consume the candidate budget.
      const original = rootParsed.references[0] ?? rootParsed.inReplyTo;
      let originalNode: Node | undefined;
      let lookupOriginal = original !== null && original !== rootParsed.messageId;
      let rounds = 0;
      try {
        while (frontier.length > 0) {
          if (rounds >= THREAD_LIMITS.maxExpansionRounds) {
            addGap({ reason: "expansion_limit" });
            break;
          }
          const roundTargets = lookupOriginal && original ? [original] : frontier;
          if (!lookupOriginal) rounds += 1;
          const roundNew: Node[] = rounds === 1 && originalNode ? [originalNode] : [];

          for (const folder of folderStates) {
            if (lookupOriginal && originalNode) break;
            if (!folder.enabled || folder.searchFailed) continue;
            if (!(await ensureSelected(folder))) continue;

            for (const targetId of roundTargets) {
              if (!folder.enabled || folder.searchFailed) break;

              consumeCommand();
              let rawUids: number[];
              try {
                rawUids = await session.uidSearch(lookupOriginal
                  ? `SINCE ${toImapDate(since)} HEADER Message-ID ${quoteImapString(targetId)}`
                  : searchCriteria(since, targetId));
              } catch (e) {
                if (e instanceof ImapError && e.code === "BYE") throw e;
                if (e instanceof ImapError && e.code === "TIMEOUT") {
                  addGap({ reason: "timeout", mailbox: folder.mailbox });
                  throw new Halt();
                }
                if (e instanceof ImapError && (e.code === "NO" || e.code === "BAD")) {
                  addGap({ reason: "header_search_unsupported", mailbox: folder.mailbox });
                } else {
                  addGap({ reason: "search_failed", mailbox: folder.mailbox });
                }
                folder.searchFailed = true;
                folder.enabled = false;
                folder.status = "search_failed";
                break;
              }

              let uids = unique(rawUids).sort((a, b) => b - a);
              if (uids.length > THREAD_LIMITS.maxCandidatesPerSearch) {
                addGap({
                  reason: "candidate_limit",
                  mailbox: folder.mailbox,
                  messageId: targetId,
                });
                uids = uids.slice(0, THREAD_LIMITS.maxCandidatesPerSearch);
              }

              for (const candidateUid of uids) {
                if (nodes.size >= THREAD_LIMITS.maxMessages) {
                  addGap({ reason: "message_limit" });
                  throw new Halt();
                }
                const cacheKey = `${folder.mailbox}\u0000${candidateUid}`;
                let cached = fetchedCache.get(cacheKey);
                if (!cached) {
                  consumeCommand();
                  let rawHeaders: ThreadHeaders;
                  try {
                    rawHeaders = await session.fetchThreadHeaders(candidateUid);
                  } catch (e) {
                    if (e instanceof ImapError && e.code === "BYE") throw e;
                    if (e instanceof ImapError && e.code === "TIMEOUT") {
                      addGap({ reason: "timeout", mailbox: folder.mailbox });
                      throw new Halt();
                    }
                    addGap({
                      reason: "fetch_failed",
                      mailbox: folder.mailbox,
                      uid: candidateUid,
                    });
                    fetchedCache.set(cacheKey, { failed: true });
                    continue;
                  }
                  if (!rawHeaders) {
                    addGap({
                      reason: "fetch_failed",
                      mailbox: folder.mailbox,
                      uid: candidateUid,
                    });
                    fetchedCache.set(cacheKey, { failed: true });
                    continue;
                  }
                  const parsed = parseHeaders(rawHeaders);
                  cached = { parsed };
                  fetchedCache.set(cacheKey, cached);
                  if (parsed.referencesTruncated) {
                    addGap({
                      reason: "reference_limit",
                      mailbox: folder.mailbox,
                      uid: candidateUid,
                    });
                  }
                }
                if (!cached.parsed) continue;
                // HEADER can match substrings. Confirm the parsed ID.
                if (lookupOriginal ? cached.parsed.messageId !== targetId : !matchesTarget(cached.parsed, targetId)) continue;

                const id: ThreadId = {
                  mailbox: folder.mailbox,
                  uidValidity: folder.uidValidity as number,
                  uid: candidateUid,
                };
                const { node, added } = addNode(cached.parsed, id);
                if (lookupOriginal) {
                  originalNode = node;
                  break;
                }
                if (added) {
                  roundNew.push(node);
                  if (nodes.size >= THREAD_LIMITS.maxMessages) {
                    addGap({ reason: "message_limit" });
                    throw new Halt();
                  }
                }
              }
            }
          }

          if (lookupOriginal) {
            lookupOriginal = false;
            continue;
          }
          const nextCandidates: string[] = [];
          for (const node of roundNew) {
            const p = node.parsed;
            if (p.messageId !== null) nextCandidates.push(p.messageId);
            if (p.inReplyTo !== null) nextCandidates.push(p.inReplyTo);
            for (let i = p.references.length - 1; i >= 0; i--) {
              nextCandidates.push(p.references[i]);
            }
          }
          frontier = enqueueTargets(nextCandidates, knownTargets);
        }
      } catch (e) {
        if (e instanceof BudgetError) {
          addGap({ reason: e.reason });
        } else if (e instanceof Halt) {
          // A bound or timeout already recorded its gap.
        } else {
          throw e;
        }
      }

      if (elapsed() >= THREAD_LIMITS.maxTimeMs) addGap({ reason: "time_budget" });

      // Any parent/reference id we never found is an explicit hole; a
      // truncated or aborted search must never read as a complete thread.
      const foundMessageIds = new Set<string>();
      for (const node of nodes.values()) {
        if (node.parsed.messageId !== null) foundMessageIds.add(node.parsed.messageId);
      }
      const ancestorIds: string[] = [];
      for (const node of nodes.values()) {
        const p = node.parsed;
        if (p.inReplyTo !== null) ancestorIds.push(p.inReplyTo);
        for (const ref of p.references) ancestorIds.push(ref);
      }
      for (const ancestorId of unique(ancestorIds)) {
        if (!foundMessageIds.has(ancestorId)) {
          addGap({ reason: "missing_ancestor", messageId: ancestorId });
        }
      }

      // Oldest-first; cycles are already impossible here because node keys
      // are visited once, and date ties fall back to discovery order.
      const sorted = [...nodes.values()].sort((a, b) => {
        const da = dateMillis(a.parsed.date);
        const db = dateMillis(b.parsed.date);
        if (da !== null && db !== null && da !== db) return da - db;
        if (da !== null && db === null) return -1;
        if (da === null && db !== null) return 1;
        return a.order - b.order;
      });

      // Spend only the remaining budget on previews. Recheck UIDVALIDITY
      // when returning to another folder before fetching any body bytes.
      if (excerpts && !gaps.some(g => g.reason === "timeout")) {
        try {
          for (const folder of folderStates) {
            const matches = sorted.filter(n => n.ids[0].mailbox === folder.mailbox);
            if (!matches.length || !(await ensureSelected(folder))) continue;
            for (const node of matches.reverse()) await preview(node.key, node.ids[0]);
          }
        } catch (e) {
          if (e instanceof BudgetError) addGap({ reason: e.reason });
          else if (e instanceof ImapError && e.code === "BYE") addGap({ reason: "excerpt_unavailable" });
          else if (!(e instanceof Halt)) throw e;
        }
      }

      function summarize(node: Node): ThreadMessageSummary {
        return {
          ...(excerpts ? { untrustedExcerpt: previews.get(node.key) ?? null } : {}),
          id: { ...node.ids[0] },
          ids: node.ids.map((id) => ({ ...id })),
          messageId: node.parsed.messageId,
          inReplyTo: node.parsed.inReplyTo,
          subject: node.parsed.subject,
          from: node.parsed.from,
          date: node.parsed.date,
        };
      }

      const folders = folderStates.filter(f => f.status !== "unsearched")
        .map(({ mailbox, uidValidity, status }) => ({ mailbox, uidValidity, status }));
      const result = {
        start: rootId,
        messages: sorted.map(summarize),
        searchedFolders: folders.filter(f => f.status === "searched" || f.status === "search_failed").map(f => f.mailbox),
        folders, partial: gaps.length > 0, gaps,
        bounds: {
          ...THREAD_LIMITS, commandsUsed, elapsedMs: elapsed(), outputBytes: 0,
          maxSearchDays, since: since.toISOString().slice(0, 10),
        },
      };
      // Keep the starting message and report any omitted results.
      const size = () => encoder.encode(JSON.stringify(result)).length;
      while (size() + 5 > THREAD_LIMITS.maxOutputBytes) {
        result.partial = true;
        addGap({ reason: "output_budget" });
        const removable = result.messages.findIndex(({id}) =>
          !sameId(id, rootId) && (!originalNode || !sameId(id, originalNode.ids[0])));
        if (removable !== -1) {
          result.messages.splice(removable, 1);
        } else if (gaps.length > 1) {
          gaps.splice(0, 1);
        } else {
          throw new ApiError(413, "thread_too_large", "thread metadata exceeds the output budget");
        }
      }
      // Include the width of the count itself in the serialized size.
      while (result.bounds.outputBytes !== size()) result.bounds.outputBytes = size();
      return result;
    } catch (e) {
      if (e instanceof BudgetError) throw new ApiError(504, e.reason, "thread lookup exceeded its budget");
      throw e;
    } finally {
      await session.logout();
    }
  });
}
