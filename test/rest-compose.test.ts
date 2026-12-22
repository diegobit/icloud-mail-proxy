import { describe, expect, it, vi } from "vitest";
import { composeFields } from "../src/compose-schema";
import { handleRest } from "../src/rest";
import type { Env } from "../src/types";

const input = { to: ["reader@example.org"], subject: "News", text: "Hello" };

function setup() {
  const send = vi.fn().mockResolvedValue({ status: "sent", replyCode: 250 });
  const saveDraft = vi.fn().mockResolvedValue({ status: "saved" });
  const env = {
    ICLOUD_USER: "owner@example.org",
    SEND_MAX_PER_DAY: "20",
    SEND_MAX_RCPTS_PER_DAY: "50",
    SEND_MAX_RCPTS_PER_MESSAGE: "5",
    SEND_MAX_BODY_BYTES: "65536",
    SEND_LEDGER: { idFromName: () => "id", get: () => ({ send, saveDraft }) },
  } as unknown as Env;
  const post = (path: string, data: unknown) =>
    handleRest(new Request("https://proxy.test/v1/" + path, { method: "POST", body: JSON.stringify(data) }), env);
  return { send, saveDraft, post };
}

it("accepts search summaries as compose parents and keeps only the message identity", () => {
  const id = { mailbox: "INBOX", uidValidity: 12, uid: 3 };
  for (const field of [composeFields.inReplyTo, composeFields.forwardOf]) {
    expect(field.parse({ ...id, subject: "News", seen: false })).toEqual(id);
  }
});

describe("REST composition", () => {
  it("uses the same ledger as MCP and preserves duplicate protection", async () => {
    const { send, saveDraft, post } = setup();
    expect(await (await post("send", input)).json()).toMatchObject({ status: "sent", recipients: 1 });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      principal: "bearer", recipients: input.to, allowDuplicate: false,
    }));
    send.mockResolvedValueOnce({ status: "refused", code: "duplicate_send" });
    expect((await post("send", input)).status).toBe(409);
    send.mockResolvedValueOnce({ status: "unknown" });
    const response = await post("send", { ...input, allowDuplicate: true });
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: "send_status_unknown" } });
    expect(send).toHaveBeenCalledTimes(3);
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it("only appends a draft and rejects unknown fields before delivery", async () => {
    const { send, saveDraft, post } = setup();
    expect((await post("drafts", { ...input, allowDuplicate: true })).status).toBe(400);
    expect((await post("send", { ...input, html: "x" })).status).toBe(400);
    const response = await post("drafts", input);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ saved: true, mailbox: "Drafts" });
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});
