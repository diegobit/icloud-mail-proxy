import { expect, it } from "vitest";
import { ImapSession } from "../src/imap";
import { buildSearchCriteria } from "../src/search-criteria";
import { fakeSocket, login } from "./support/scripted-imap";

const criteria = buildSearchCriteria({ since: new Date("2026-01-01"), before: null }, {
  subject: ["one", "perché"], not: { text: "città" },
});

it("waits for each continuation, counting UTF-8 octets across OR and NOT", async () => {
  const { socket, server } = fakeSocket();
  const script = (async () => {
    await login(server);
    expect(await server.line()).toBe('A2 UID SEARCH CHARSET UTF-8 SINCE 01-Jan-2026 OR SUBJECT "one" SUBJECT {7}');
    await server.send("+ go");
    await server.send(" ahead\r\n");
    expect(await server.line()).toBe("perchÃ© NOT TEXT {6}");
    await server.send("+ continue\r\n");
    expect(await server.line()).toBe("cittÃ ");
    await server.send("* SEARCH 1 4\r\nA2 OK done\r\n");
  })();
  const session = await ImapSession.open("owner@example.com", "app-pass", { connectSocket: () => socket, timeoutMs: 500 });
  await Promise.all([script, expect(session.uidSearch(criteria)).resolves.toEqual([1, 4])]);
});

it("never sends the literal after a refusal", async () => {
  const { socket, server } = fakeSocket();
  const script = (async () => {
    await login(server);
    await server.line();
    await server.send("A2 NO [BADCHARSET] unsupported\r\n");
  })();
  const session = await ImapSession.open("owner@example.com", "app-pass", { connectSocket: () => socket, timeoutMs: 500 });
  await Promise.all([script, expect(session.uidSearch(criteria)).rejects.toMatchObject({code: "NO"})]);
});
