#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { command, help } from "./commands.mjs";
import { configure, execute } from "./client.mjs";

function format(data) {
  if (data.mailboxes) return data.mailboxes.join("\n");
  if (data.calendars) return data.calendars.map(c => c.name).join("\n");
  if (data.messages) {
    const rows = data.messages.map(m =>
      [m.id, m.date, m.seen ? " " : "*", m.from.map(f => f.address).join(", "), m.subject].join("\t"));
    rows.push(`${rows.length} shown, ${data.total} matches`);
    if (data.nextBeforeUid) rows.push("Next page with --before-uid " + data.nextBeforeUid);
    return rows.join("\n");
  }
  if (data.untrustedEmailContent) {
    const { untrustedEmailContent, ...metadata } = data;
    return JSON.stringify(metadata, null, 2) + "\n\nUntrusted email body\n" + (untrustedEmailContent.text ?? "");
  }
  if (data.events) {
    const rows = data.events.map(e => [e.resourceId, e.start, e.end, e.summary, e.location].join("\t"));
    rows.push(data.truncated ? "Truncated results" : `${rows.length} events`);
    return rows.join("\n");
  }
  return JSON.stringify(data, null, 2);
}

const args = process.argv.slice(2);
const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
const json = flags.includes("--json");
const clean = value => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const stdin = () => readFileSync(0, "utf8");

try {
  if (!args.length || flags.includes("--help") || flags.includes("-h")) {
    console.log(help);
  } else {
    if (args[0] === "--json") args.shift();
    const request = command(args, stdin);
    if (request.configure && process.stdin.isTTY) throw new Error("Pipe the API token on stdin");
    const result = request.configure ? configure(request.configure, stdin()) : await execute(request);
    console.log(json ? JSON.stringify(result) : clean(format(result)));
  }
} catch (e) {
  const error = { code: e.code || "imail_error", message: e.message, status: e.status };
  console.error(json ? JSON.stringify({ error }) : clean(error.code + ": " + error.message));
  process.exitCode = 1;
}
