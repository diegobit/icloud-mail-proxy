import { z } from "zod";
import { DRAFT_REQUEST_ID_MAX_LENGTH, isValidDraftRequestId } from "./send-ledger-core";

const parentRef = z.object({
  mailbox: z.string().min(1).describe("Mailbox of the parent message, as returned by search_mail"),
  uidValidity: z.number().int().positive(),
  uid: z.number().int().positive(),
});

export const composeFields = {
  to: z.array(z.string().min(1)).min(1).describe('Recipients, each "Name <addr>" or a plain addr'),
  cc: z.array(z.string().min(1)).optional().describe("Cc recipients"),
  bcc: z.array(z.string().min(1)).optional().describe("Bcc recipients (envelope only, never a header)"),
  subject: z.string().max(200).optional().describe("Subject; defaults to Re:/Fwd: of the parent"),
  text: z.string().min(1).describe("Plain-text body (no HTML)"),
  inReplyTo: parentRef.optional().describe("Reply to this message; adds threading headers"),
  forwardOf: parentRef.optional().describe("Forward this message; quotes its text"),
};

/** Optional idempotency key for draft saves only (not send). */
export const requestIdField = z
  .string()
  .min(1)
  .max(DRAFT_REQUEST_ID_MAX_LENGTH)
  .refine(isValidDraftRequestId, `requestId must be 1-${DRAFT_REQUEST_ID_MAX_LENGTH} printable characters`)
  .describe(
    "Optional retry key for this draft. The same key and inputs return the recorded outcome for 24 hours; " +
      "changed inputs conflict. After an uncertain upload the result is draft_status_unknown: check Drafts before retrying.",
  );

/** Compose fields plus requestId, for draft REST/MCP/CLI only. */
export const draftComposeFields = {
  ...composeFields,
  bcc: composeFields.bcc.describe("Bcc recipients are visible in the saved draft’s Bcc header."),
  requestId: requestIdField.optional(),
};
