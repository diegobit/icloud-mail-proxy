import { z } from "zod";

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
