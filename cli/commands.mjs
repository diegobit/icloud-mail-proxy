import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

export const help = `imail <command> [--json]
  configure --url HTTPS_ORIGIN       Read the API token from stdin
  doctor | status | folders
  search [words...] [--folder NAME | --all-folders] [--from ADDRESS] [--subject TEXT] [--unseen]
         [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--limit N] [--before-uid N]
         [--to ADDRESS] [--cc ADDRESS] [--text TEXT] [--last-days N]
         [--flagged | --unflagged] [--has-attachment | --no-attachment]
         With --all-folders, --limit applies across folders. Continue with --cursor TOKEN.
         Repeat --from, --subject or --text for alternatives (up to four).
         Exclude terms with --not-from, --not-subject or --not-text.
  thread ID [--excerpts] | flag ID | unflag ID | mark-unread ID
  get ID [--max-chars N] | attachment ID INDEX --output FILE
  archive ID | trash ID | restore ID | mark-read ID
  send | draft | reply ID | forward ID
         --to ADDRESS [--cc ADDRESS] [--bcc ADDRESS] [--subject TEXT] --body TEXT
         Repeat address flags for multiple recipients. Use --body - for stdin.
         Retry an identical draft within 24 hours with --request-id KEY.
         For drafts use --in-reply-to ID or --forward-of ID to include a parent.
         Sending is immediate. --allow-duplicate overrides the duplicate check.
  calendar list
  calendar events NAME [--from DATE] [--to DATE] [--limit N] [--text QUERY]
  calendar get NAME RESOURCE_ID [--from DATE]
  calendar create NAME --summary TEXT --start TIME --end TIME [--id RESOURCE_ID]
  calendar update NAME RESOURCE_ID --etag TAG [--summary TEXT] [--start TIME --end TIME]
  calendar delete NAME RESOURCE_ID --etag TAG
         Create/update also accept --time-zone ZONE, --location TEXT, --description TEXT.
         Use YYYY-MM-DD for all-day or YYYY-MM-DDTHH:MM:SS for local times.
         Use empty location/description to clear. Preserve ETag quotes.
Mail IDs are returned by search. Use -- before words starting with a dash.
Set ICLOUD_MAIL_URL and ICLOUD_MAIL_TOKEN or use configure.`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function number(value, min = 1) {
  const n = Number(value);
  check(/^\d+$/.test(value) && Number.isSafeInteger(n) && n >= min, `Expected an integer >= ${min}`);
  return n;
}

function segment(value) {
  check(value && value !== "." && value !== "..", "Invalid path component");
  return encodeURIComponent(value);
}

export function messageId({ mailbox, uidValidity, uid }) {
  return `${segment(mailbox)}/${uidValidity}/${uid}`;
}

function parent(id) {
  const parts = id.split("/");
  check(parts.length === 3, "Use the full ID from search");
  const mailbox = decodeURIComponent(parts[0]);
  segment(mailbox);
  return { mailbox, uidValidity: number(parts[1]), uid: number(parts[2]) };
}

const eventFields = "summary start end time-zone location description";
const recipients = ["to", "cc", "bcc"];
const compose = "to cc bcc subject body";
const options = {
  doctor: "", thread: "excerpts", flag: "", unflag: "", "mark-unread": "",
  configure: "url", status: "", folders: "",
  search: "folder all-folders cursor from subject after before unseen limit before-uid to cc text last-days not-from not-text not-subject flagged unflagged has-attachment no-attachment",
  get: "max-chars", attachment: "output", archive: "", trash: "", restore: "", "mark-read": "",
  send: compose + " allow-duplicate", reply: compose + " allow-duplicate",
  forward: compose + " allow-duplicate", draft: compose + " in-reply-to forward-of request-id",
  "calendar list": "", "calendar events": "from to limit text", "calendar get": "from",
  "calendar create": eventFields + " id", "calendar update": eventFields + " etag",
  "calendar delete": "etag",
};

export function command(args, stdin) {
  const [first, ...rest] = args;
  const cmd = first === "calendar" ? "calendar " + rest.shift() : first;
  check(Object.hasOwn(options, cmd), "Unknown command. Run imail --help");
  const composing = ["send", "reply", "forward", "draft"].includes(cmd);
  const flags = { json: { type: "boolean" } };
  for (const key of options[cmd].split(" ").filter(Boolean)) {
    flags[key] = {
      type: ["all-folders", "excerpts", "unseen", "allow-duplicate", "flagged", "unflagged", "has-attachment", "no-attachment"].includes(key) ? "boolean" : "string",
      multiple: (composing && recipients.includes(key)) ||
        (cmd === "search" && /^(not-)?(from|subject|text)$/.test(key)),
    };
  }
  const { values: v, positionals: p, tokens } = parseArgs({
    args: rest, options: flags, allowPositionals: true, tokens: true,
  });
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    check(flags[token.name].multiple || !seen.has(token.name), "Repeated --" + token.name);
    seen.add(token.name);
  }
  delete v.json;
  function requireArgs(n, ...keys) {
    check(p.length === n, `Expected ${n} positional arguments for ${cmd}`);
    for (const key of keys) check(v[key]?.length, "Missing --" + key);
  }
  if (cmd === "doctor") {
    requireArgs(0);
    return {path: "/v1/capabilities"};
  }
  if (cmd === "configure") {
    requireArgs(0, "url");
    return { configure: v.url };
  }
  if (["status", "folders", "calendar list"].includes(cmd)) {
    requireArgs(0);
    return { path: { status: "/healthz", folders: "/v1/mailboxes", "calendar list": "/v1/calendars" }[cmd] };
  }
  if (v.limit !== undefined) v.limit = number(v.limit);
  if (cmd === "search") {
    const allFolders = v["all-folders"];
    check(!allFolders || (v.folder === undefined && v["before-uid"] === undefined),
      "--all-folders cannot be combined with --folder or --before-uid");
    check(v.cursor === undefined || (allFolders && v.cursor), "--cursor needs a token and --all-folders");
    const body = allFolders ? {} : { mailbox: v.folder ?? "INBOX" };
    for (const key of ["to","cc","after","before","limit","unseen"]) {
      if (v[key] !== undefined) body[key] = v[key];
    }
    if (v["before-uid"] !== undefined) body.beforeUid = number(v["before-uid"]);
    if (v["last-days"] !== undefined) {
      check(!v.after && !v.before, "Use --last-days or absolute dates");
      const days = number(v["last-days"]);
      check(days <= 36500, "Invalid day count");
      body.after = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
    }
    check(!p.length || !v.text, "Choose search words or --text");
    if (p.length) body.text = p.join(" ");
    for (const key of ["from","subject","text"]) {
      for (const prefix of ["","not-"]) {
        const terms = v[prefix + key];
        if (!terms) continue;
        check(terms.length <= 4 && terms.every(Boolean), "Use one to four nonempty terms per filter");
        const target = prefix ? (body.not ??= {}) : body;
        target[key] = terms.length === 1 ? terms[0] : terms;
      }
    }
    for (const [yes,no,field] of [["flagged","unflagged","flagged"],["has-attachment","no-attachment","hasAttachment"]]) {
      check(!(v[yes] && v[no]), "Conflicting --" + yes + " and --" + no);
      if (v[yes] || v[no]) body[field] = Boolean(v[yes]);
    }
    if (allFolders) return { allFolders, cursor: v.cursor, body };
    return { path: "/v1/search", method: "POST", body };
  }
  if (cmd.startsWith("calendar ")) {
    const create = cmd === "calendar create";
    const list = cmd === "calendar events";
    const read = list || cmd === "calendar get";
    requireArgs(list || create ? 1 : 2, ...(read ? [] : create ? ["summary", "start", "end"] : ["etag"]));
    const base = `/v1/calendars/${segment(p[0])}/events`;
    const path = list || create ? base : base + "/" + segment(p[1]);
    if (read) return { path, query: v };
    if (cmd === "calendar delete") return { path, method: "DELETE", headers: { "If-Match": v.etag } };
    const { "time-zone": timeZone, ...body } = v;
    if (timeZone !== undefined) body.timeZone = timeZone;
    for (const key of ["location", "description"]) if (body[key] === "") body[key] = null;
    check(("start" in body) === ("end" in body), "Pass --start and --end together");
    check(create || Object.keys(body).length > 1, "Specify a change");
    return { path, method: create ? "POST" : "PUT", body };
  }
  if (composing) {
    const draft = cmd === "draft";
    requireArgs(cmd === "reply" || cmd === "forward" ? 1 : 0, "to", "body");
    const { body: text, "allow-duplicate": duplicate, "in-reply-to": reply, "forward-of": forward, ...body } = v;
    check(reply === undefined || forward === undefined, "Choose one parent");
    if (cmd === "reply" || reply !== undefined) body.inReplyTo = parent(reply ?? p[0]);
    if (cmd === "forward" || forward !== undefined) body.forwardOf = parent(forward ?? p[0]);
    if (draft) {
      body.requestId = v["request-id"] ?? randomUUID();
      delete body["request-id"];
      check(/^[!-~]{1,200}$/.test(body.requestId), "Use 1–200 visible ASCII characters for --request-id");
    }
    if (duplicate) body.allowDuplicate = true;
    body.text = text === "-" ? stdin() : text;
    return { path: draft ? "/v1/drafts" : "/v1/send", method: "POST", body };
  }
  const download = cmd === "attachment";
  requireArgs(download ? 2 : 1, ...(download ? ["output"] : []));
  const path = "/v1/messages/" + messageId(parent(p[0]));
  if (cmd === "get") return v["max-chars"] === undefined ? { path } : { path, query: {maxChars: number(v["max-chars"])} };
  if (cmd === "thread") return {path: path + "/thread", ...(v.excerpts && {query: {excerpts: true}})};
  if (["flag","unflag","mark-unread"].includes(cmd)) {
    return {path: path + "/flag", method: "POST", body: {flag: cmd === "mark-unread" ? "seen" : "flagged", value: cmd === "flag"}};
  }
  if (download) return { path: path + "/attachments/" + number(p[1], 0), output: v.output };
  return { path: path + "/" + (cmd === "mark-read" ? "read" : cmd), method: "POST" };
}
