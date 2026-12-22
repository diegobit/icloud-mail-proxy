// saveDraftFromTool requestId wiring and response mapping (plans/mailctl-parity.md, section 3).

import { describe, expect, it, vi } from "vitest";
import { composeFields, draftComposeFields, requestIdField } from "../src/compose-schema";
import { saveDraftFromTool } from "../src/send";
import type { Env } from "../src/types";

const BASE = {
  to: ["marco@example.org"],
  subject: "Pranzo",
  text: "Ciao",
};

function setup(result: unknown = { status: "saved" }) {
  const saveDraft = vi.fn().mockResolvedValue(result);
  const send = vi.fn();
  const env = {
    ICLOUD_USER: "owner@example.org",
    SEND_MAX_PER_DAY: "20",
    SEND_MAX_RCPTS_PER_DAY: "50",
    SEND_MAX_RCPTS_PER_MESSAGE: "5",
    SEND_MAX_BODY_BYTES: "65536",
    SEND_LEDGER: { idFromName: () => "id", get: () => ({ saveDraft, send }) },
  } as unknown as Env;
  return { env, saveDraft, send };
}

describe("saveDraftFromTool", () => {
  it("passes requestId, stable digest and messageId to the ledger and returns APPENDUID", async () => {
    const recorded = {
      status: "saved",
      messageId: "<recorded@example.org>",
      appendUid: { uidValidity: 12, uid: 34 },
    };
    const { env, saveDraft } = setup(recorded);
    const result = await saveDraftFromTool(env, "bearer", { ...BASE, requestId: "key-1" });
    expect(result).toEqual({
      saved: true,
      mailbox: "Drafts",
      messageId: "<recorded@example.org>",
      appendUid: { uidValidity: 12, uid: 34 },
    });
    expect(saveDraft).toHaveBeenCalledTimes(1);
    const arg = saveDraft.mock.calls[0][0];
    expect(arg).toMatchObject({
      draft: BASE,
      principal: "bearer",
      requestId: "key-1",
    });
    expect(arg.messageId).toMatch(/^<[0-9a-f-]+@example\.org>$/);
    expect(arg.draft.text).toBe(BASE.text);
    expect(arg.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes the stable inputs, not the generated Date/Message-ID", async () => {
    const { env, saveDraft } = setup({
      status: "saved",
      appendUid: { uidValidity: 1, uid: 2 },
    });
    await saveDraftFromTool(env, "bearer", BASE);
    await saveDraftFromTool(env, "bearer", BASE);
    const first = saveDraft.mock.calls[0][0];
    const second = saveDraft.mock.calls[1][0];
    expect(second.digest).toBe(first.digest);
    expect(second.messageId).not.toBe(first.messageId);
    expect(first.digest).not.toContain(BASE.text);

    await saveDraftFromTool(env, "bearer", { ...BASE, bcc: ["hidden@example.org"] });
    expect(saveDraft.mock.calls[2][0].digest).not.toBe(first.digest);
    await saveDraftFromTool(env, "bearer", { ...BASE, text: "Ciao!" });
    expect(saveDraft.mock.calls[3][0].digest).not.toBe(first.digest);
  });

  it("maps unknown, conflict and ledger-full outcomes to stable API errors", async () => {
    const { env, saveDraft } = setup({
      status: "unknown",
      code: "draft_status_unknown",
      message: "check Drafts",
    });
    await expect(saveDraftFromTool(env, "bearer", BASE)).rejects.toMatchObject({
      status: 504,
      code: "draft_status_unknown",
      message: "check Drafts",
    });

    saveDraft.mockResolvedValueOnce({
      status: "conflict",
      code: "request_id_conflict",
      message: "changed",
    });
    await expect(saveDraftFromTool(env, "bearer", { ...BASE, requestId: "key" })).rejects.toMatchObject({
      status: 409,
      code: "request_id_conflict",
    });

    saveDraft.mockResolvedValueOnce({
      status: "failed",
      code: "draft_ledger_full",
      message: "full",
    });
    await expect(saveDraftFromTool(env, "bearer", BASE)).rejects.toMatchObject({
      status: 503,
      code: "draft_ledger_full",
    });

    saveDraft.mockResolvedValueOnce({ status: "failed", code: "imap_no", message: "rejected" });
    await expect(saveDraftFromTool(env, "bearer", BASE)).rejects.toMatchObject({
      status: 502,
      code: "imap_no",
    });
  });

  it("rejects an invalid requestId before composing or touching the ledger", async () => {
    const { env, saveDraft } = setup();
    for (const requestId of ["", "   ", "x".repeat(201), "bad\nkey"]) {
      await expect(saveDraftFromTool(env, "bearer", { ...BASE, requestId })).rejects.toMatchObject({
        status: 400,
        code: "invalid_request_id",
      });
    }
    expect(saveDraft).not.toHaveBeenCalled();
  });
});

describe("draft compose schema", () => {
  it("adds requestId only to draft fields with the same length/character bound", () => {
    expect("requestId" in composeFields).toBe(false);
    expect("requestId" in draftComposeFields).toBe(true);
    expect(requestIdField.parse("key-1")).toBe("key-1");
    expect(requestIdField.safeParse("").success).toBe(false);
    expect(requestIdField.safeParse("x".repeat(201)).success).toBe(false);
    expect(requestIdField.safeParse("bad\nkey").success).toBe(false);
    expect(requestIdField.safeParse("x".repeat(200)).success).toBe(true);
  });
});

it("documents Bcc visibility separately for the draft and send MCP schemas", () => {
  expect(draftComposeFields.bcc.description).toContain("visible in the saved draft");
  expect(composeFields.bcc.description).toContain("envelope only");
});
