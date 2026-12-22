#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { command, help, messageId } from "./commands.mjs";
import { configure, execute } from "./client.mjs";

function format(data, request) {
  if (data.mailboxes) return data.mailboxes.map(field).join("\n");
  if (data.start && data.messages) {
    const rows = data.messages.map(m => [messageId(m.id), m.date, m.from, m.subject, m.untrustedExcerpt].map(field).join("\t"));
    rows.push("Searched " + data.searchedFolders.map(field).join(", ") + " since " + data.bounds.since);
    if (data.partial) rows.push("Partial conversation: " + [...new Set(data.gaps.map(g => g.reason))].join(", "));
    return rows.join("\n");
  }
  if (data.messages) {
    const rows = data.messages.map(m =>
      [m.id, m.date, m.seen ? " " : "*", m.from.map(f => f.address).join(", "), m.subject].map(field).join("\t"));
    const label = request.body?.hasAttachment === undefined ? "matches" : "candidates";
    if (data.folders) {
      const searched = data.folders.filter(f => !f.error && !f.exhausted).length;
      rows.push(`${rows.length} shown, searched ${searched} of ${data.folders.length} folders on this page`);
      for (const f of data.folders) {
        if (f.error) rows.push(`Incomplete search — ${field(f.mailbox)}: ${field(f.error)}`);
      }
      if (data.nextCursor) rows.push("Repeat the search with --cursor " + data.nextCursor);
    } else {
      rows.push(`${rows.length} shown, ${data.total} ${label}`);
    }
    if (data.attachmentUnknownCount) rows.push("Unknown attachment status among candidates checked: " + data.attachmentUnknownCount);
    if (data.window?.clipped) rows.push("Search clipped to " + data.window.after + " onward");
    if (data.nextBeforeUid) rows.push("Next page with --before-uid " + data.nextBeforeUid);
    return rows.join("\n");
  }
  if (data.untrustedEmailContent) {
    const { untrustedEmailContent, ...metadata } = data;
    return JSON.stringify(metadata, null, 2) + "\n\nUntrusted email body\n" + (untrustedEmailContent.text ?? "").replace(/\r\n/g, "\n");
  }
  if (data.events) {
    const rows = data.events.map(e => [e.resourceId, e.start, e.end, e.summary, e.location].map(field).join("\t"));
    rows.push(data.truncated ? "Truncated results" : `${rows.length} events`);
    return rows.join("\n");
  }
  if (data.calendars) return data.calendars.map(c => field(c.name)).join("\n");
  return JSON.stringify(data, null, 2);
}

const args = process.argv.slice(2);
const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
const json = flags.includes("--json");
const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const clean = value => value.replace(unsafe, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const field = value => clean(String(value ?? "")).replace(/[\t\n]/g, " ");
const stdin = () => readFileSync(0, "utf8");

try {
  if (!args.length || flags.includes("--help") || flags.includes("-h")) {
    console.log(help);
  } else {
    if (args[0] === "--json") args.shift();
    const request = command(args, stdin);
    if (request.configure && process.stdin.isTTY) throw new Error("Pipe the API token on stdin");
    const result = request.configure ? configure(request.configure, stdin()) : await execute(request);
    console.log(clean(json ? JSON.stringify(result) : format(result, request)));
    if (args[0] === "doctor" && !result.ok) process.exitCode = 1;
  }
} catch (e) {
  const error = { code: e.code || "imail_error", message: e.message, status: e.status };
  if (e.requestId) error.requestId = e.requestId;
  const retry = e.requestId ? " (draft --request-id " + e.requestId + ")" : "";
  console.error(clean(json ? JSON.stringify({ error }) : field(error.code + ": " + error.message + retry)));
  process.exitCode = 1;
}
