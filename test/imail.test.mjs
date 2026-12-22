import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "../cli/commands.mjs";
import { configure, execute } from "../cli/client.mjs";

let dir, fetchMock;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "imail-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("ICLOUD_MAIL_URL", "");
  vi.stubEnv("ICLOUD_MAIL_TOKEN", "");
  fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  configure("https://proxy.test", "secret\n");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("searches by POST and round-trips composite IDs", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ mailbox: "A/B", uidValidity: 12, uid: 3 }] }));
  const req = command(["search", "two", "words", "--folder", "A/B", "--before-uid", "4", "--unseen", "--json"]);
  const { messages: [{ id }] } = await execute(req);
  expect(fetchMock).toHaveBeenCalledWith(new URL("https://proxy.test/v1/search"), expect.objectContaining({
    method: "POST", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer secret" }),
  }));
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ mailbox: "A/B", text: "two words", beforeUid: 4, unseen: true });
  expect(command(["get", id]).path).toBe("/v1/messages/A%2FB/12/3");
  for (const cmd of ["mark-read", "trash", "archive", "restore"]) {
    expect(command([cmd, id])).toEqual({ path: "/v1/messages/" + id + "/" + (cmd === "mark-read" ? "read" : cmd), method: "POST" });
  }
});

it("keeps attachments private and refuses overwrites", async () => {
  const output = join(dir, "file");
  const req = command(["attachment", "INBOX/1/2", "0", "--output", output]);
  fetchMock.mockImplementation(() => new Response(new Uint8Array([0, 255])));
  await execute(req);
  expect([...readFileSync(output)]).toEqual([0, 255]);
  expect(statSync(output).mode & 0o777).toBe(0o600);
  await expect(execute(req)).rejects.toMatchObject({ code: "EEXIST" });
});

it("requires explicit recipients and separates drafts from immediate delivery", () => {
  const args = ["--to", "a@b.org", "--to", "c@d.org", "--body", "-"];
  const id = "Sent%20Messages/10/20";
  const ref = { mailbox: "Sent Messages", uidValidity: 10, uid: 20 };
  const draft = command(["draft", "--forward-of", id, ...args], () => "text");
  expect(draft).toMatchObject({ path: "/v1/drafts", body: { forwardOf: ref, text: "text", to: ["a@b.org", "c@d.org"] } });
  expect(command(["reply", id, ...args], () => "reply")).toMatchObject({ path: "/v1/send", body: { inReplyTo: ref } });
  expect(() => command(["reply", id, "--body", "hi"])).toThrow();
  expect(() => command(["draft", "--allow-duplicate", ...args])).toThrow();
  expect(() => command(["trash", "../1/2"])).toThrow();
});

it("preserves event IDs, fields and strong ETags", async () => {
  const etag = '"C=1"';
  const base = ["A/B", "abc", "--etag", etag];
  expect(command(["calendar", "create", "Work", "--start", "2026-01-01", "--end", "2026-01-02", "--summary", "Holiday"]))
    .toMatchObject({ method: "POST", body: { summary: "Holiday" } });
  expect(command(["calendar", "update", ...base, "--location", ""])).toMatchObject({ method: "PUT", body: { location: null, etag } });
  await execute(command(["calendar", "delete", ...base]));
  expect(fetchMock).toHaveBeenCalledWith(new URL("https://proxy.test/v1/calendars/A%2FB/events/abc"),
    expect.objectContaining({ method: "DELETE", headers: expect.objectContaining({ "If-Match": etag }) }));
  expect(() => command(["calendar", "delete", "Work", "id"])).toThrow();
});

it("binds saved tokens to one origin and never retries ambiguous writes", async () => {
  expect(statSync(join(dir, "imail/config.json")).mode & 0o777).toBe(0o600);
  expect(() => configure("http://proxy.test", "secret")).toThrow();
  vi.stubEnv("ICLOUD_MAIL_URL", "https://other.test");
  await expect(execute(command(["status"]))).rejects.toThrow("No token");
  expect(fetchMock).not.toHaveBeenCalled();
  vi.stubEnv("ICLOUD_MAIL_URL", "");
  fetchMock.mockRejectedValueOnce(new Error("timeout"));
  await expect(execute(command(["send", "--to", "a@b.org", "--body", "hi"]))).rejects.toThrow("unknown");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
