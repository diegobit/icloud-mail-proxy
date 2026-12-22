import { expect, it } from "vitest";
import { ImapSession } from "../src/imap";
import { fakeSocket, login } from "./support/scripted-imap";

it("peeks at bounded thread headers and parses folded references", async () => {
  const { socket, server } = fakeSocket();
  const headers = "Message-ID: <child@test>\r\nSubject: Re: Hello\r\nReferences: <first@test>\r\n <parent@test>\r\nIn-Reply-To: <parent@test>\r\n\r\n";
  const script = (async () => {
    await login(server);
    const command = await server.line();
    expect(command).toContain("UID FETCH 7 (UID BODY.PEEK[HEADER.FIELDS");
    const fields = command.split("[")[1].split("]")[0];
    await server.send(`* 1 FETCH (UID 7 BODY[${fields}]<0> {${headers.length}}\r\n${headers})\r\nA2 OK done\r\n`);
  })();
  const session = await ImapSession.open("owner@example.com", "app-pass", {connectSocket: () => socket, timeoutMs: 500});
  await Promise.all([script, expect(session.fetchThreadHeaders(7)).resolves.toMatchObject({
    messageId: "<child@test>", references: ["<first@test>", "<parent@test>"], inReplyTo: "<parent@test>",
  })]);
});
