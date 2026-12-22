// Pure framing for the one IMAP write command this proxy issues: APPEND
// (plans/email-send.md, step 8). Kept out of imap.ts so it is Node-testable.

import { ImapParseError, quoteImapString } from "./imap-parse";

/** Flags the caller may set on an appended message. */
const ALLOWED_FLAGS = new Set(["\\Draft", "\\Seen"]);

/** The UID assigned by the server, from the APPENDUID response code. */
export interface AppendUid {
  uidValidity: number;
  uid: number;
}

/**
 * Extract `{uidValidity, uid}` from an APPENDUID response code:
 * `A3 OK [APPENDUID 12345 67] appended`. Returns null when absent or malformed.
 */
export function parseAppendUid(responseText: string): AppendUid | null {
  if (typeof responseText !== "string") return null;
  const match = /^\S+ OK \[APPENDUID\s+(\d+)\s+(\d+)\]/i.exec(responseText);
  if (!match) return null;
  const uidValidity = Number(match[1]);
  const uid = Number(match[2]);
  if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) return null;
  if (!Number.isSafeInteger(uid) || uid <= 0) return null;
  return { uidValidity, uid };
}

/**
 * The command text that introduces an APPEND literal, without the tag or the
 * trailing CRLF (the session composes `A<n> <command>\r\n`):
 * `APPEND "Drafts" (\Draft) {1234}`. With `nonSynchronizing` it emits the
 * RFC 2088 `{1234+}`, which tells a LITERAL+-capable server to expect the
 * bytes without a continuation. The caller then writes exactly `byteLength`
 * octets plus a terminating CRLF.
 */
export function buildAppend(
  mailbox: string,
  flags: string[],
  byteLength: number,
  options?: { nonSynchronizing?: boolean },
): string {
  if (!Array.isArray(flags)) throw new ImapParseError("flags must be an array");
  for (const flag of flags) {
    if (!ALLOWED_FLAGS.has(flag)) throw new ImapParseError(`flag not allowed: ${flag}`);
  }
  if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
    throw new ImapParseError("cannot append an empty message");
  }
  const parts = ["APPEND", quoteImapString(mailbox)];
  if (flags.length > 0) parts.push(`(${flags.join(" ")})`);
  parts.push(`{${byteLength}${options?.nonSynchronizing === true ? "+" : ""}}`);
  return parts.join(" ");
}
