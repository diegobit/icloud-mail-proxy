import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { messageId } from "./commands.mjs";

function origin(value) {
  const u = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if ((u.protocol !== "https:" && !(local && u.protocol === "http:")) ||
      u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    throw new Error("Expected an HTTPS origin without credentials or path");
  }
  return u.origin;
}

function configPath() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "imail", "config.json");
}

export function configure(url, token) {
  const file = configPath();
  const config = { url: origin(url), token: token.trim() };
  if (!config.token || /\s/.test(config.token)) throw new Error("Expected one token on stdin");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  renameSync(tmp, file);
  return { configured: config.url };
}

function credentials() {
  const { ICLOUD_MAIL_URL: url, ICLOUD_MAIL_TOKEN: token } = process.env;
  if (url && token) return { url: origin(url), token };
  const path = configPath();
  let saved;
  try {
    if (statSync(path).mode & 0o077) throw new Error("Set imail config permissions to 0600");
    saved = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") throw new Error("Run imail configure or set ICLOUD_MAIL_URL and ICLOUD_MAIL_TOKEN");
    if (e instanceof SyntaxError) throw new Error("Invalid imail config");
    throw e;
  }
  const target = origin(url || saved.url);
  if (target !== saved.url || !(token || saved.token)) throw new Error("No token configured for this origin");
  return { url: target, token: token || saved.token };
}

export async function execute(request) {
  const requestId = request.path === "/v1/drafts" && request.body?.requestId;
  try {
    if (request.allFolders) return await searchFolders(request);
    if (request.path === "/v1/capabilities") return await doctor();
    const result = await call(request);
    return requestId ? { ...result, requestId } : result;
  } catch (error) {
    if (requestId) error.requestId = requestId;
    throw error;
  }
}

async function doctor() {
  const expected = ["search","get","flag","thread","send","draft","archive","reply","forward"];
  const health = await call({path: "/healthz"});
  const folders = await call({path: "/v1/mailboxes"});
  let capabilities;
  try {
    capabilities = await call({path: "/v1/capabilities"});
  } catch (error) {
    if (error.status !== 404) throw error;
    return {ok:false, cliVersion:1, workerVersion:null, imap:health.ok,
      folderCount:folders.mailboxes?.length, operations:null,
      hint:"Worker capabilities unknown. Upgrade the Worker before using new operations."};
  }
  const operations = capabilities?.operations ?? [];
  const missing = expected.filter(op => !operations.includes(op));
  const ok = health.ok === true && folders.mailboxes?.length > 0 && !missing.length;
  return {ok, cliVersion: 1, workerVersion: capabilities?.version ?? null,
    imap: health.ok, folderCount: folders.mailboxes?.length, operations, missing,
    ...(missing.length && {hint: "Upgrade the Worker before using missing operations."})};
}

async function call({ path, method = "GET", headers, query, body, output }) {
  const config = credentials();
  const url = new URL(config.url + path);
  if (query) url.search = new URLSearchParams(query).toString();
  const write = method !== "GET" && path !== "/v1/search";
  let response, result;
  try {
    response = await fetch(url, {
      method, redirect: "error", signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: "Bearer " + config.token, ...headers,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: JSON.stringify(body),
    });
    result = output && response.ok ? new Uint8Array(await response.arrayBuffer()) : await response.json();
  } catch {
    throw new Error(write ? "Write outcome unknown. Verify remotely before retrying." : "Failed to read proxy response");
  }
  if (!response.ok) {
    const error = result?.error;
    throw Object.assign(new Error(error?.message || "HTTP " + response.status), {
      code: error?.code || "http_error", status: response.status,
    });
  }
  if (output) {
    writeFileSync(output, result, { flag: "wx", mode: 0o600 });
    return { output, bytes: result.length };
  }
  if (result.messages && !result.start) {
    for (const message of result.messages) message.id = messageId(message);
  }
  return result;
}

// A cursor holds only per-folder UID positions and a digest identifying the
// filters and ordered allowlist. A null position means the folder is exhausted.
async function searchFolders({body, cursor}) {
  const {mailboxes} = await call({path: "/v1/mailboxes"});
  const names = [...new Set(mailboxes)].sort();
  if (!names.length) throw new Error("No mailboxes available");
  const {limit = 20, ...filters} = body;
  const key = createHash("sha256").update(JSON.stringify([names, filters])).digest("base64url");
  let positions = names.map(() => [0, 0]);
  if (cursor) {
    try {
      const [query, saved] = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (query !== key || !Array.isArray(saved) || saved.length !== names.length ||
          !saved.every(p => p === null || (Array.isArray(p) && p.length === 2 &&
            p.every(n => Number.isSafeInteger(n) && n >= 0)))) throw new Error();
      positions = saved;
    } catch {
      throw new Error("Invalid cursor or changed folders/filters. Restart the search without --cursor.");
    }
  }

  const pages = [];
  const folders = [];
  let attachmentUnknownCount = 0;
  let window;
  // Limit simultaneous IMAP logins, even on deployments with many folders.
  for (let start = 0; start < names.length; start += 3) {
    const batch = await Promise.all(names.slice(start, start + 3).map(async (mailbox, offset) => {
      const i = start + offset;
      if (!positions[i]) return {mailbox, exhausted: true};
      const [validity, beforeUid] = positions[i];
      let page;
      try {
        page = await call({path: "/v1/search", method: "POST",
          body: {...filters, mailbox, limit, ...(beforeUid && {beforeUid})}});
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 429) throw error;
        return {mailbox, error: error.code ?? "request_failed"};
      }
      if (validity && page.uidValidity !== validity) {
        throw new Error("Mailbox identity changed. Restart the search without --cursor.");
      }
      return {mailbox, page, i};
    }));
    for (const {mailbox, page, i, ...status} of batch) {
      if (!page) {
        folders.push({mailbox, ...status});
        continue;
      }
      folders.push({mailbox, total: page.total, uidValidity: page.uidValidity});
      pages.push({i, page, used: 0});
      window ??= page.window;
      attachmentUnknownCount += page.attachmentUnknownCount ?? 0;
    }
  }
  if (!pages.length) throw new Error("No folders could be searched. Check imail doctor and retry.");

  // Merge only the next available row from each UID-ordered page. Sorting
  // all rows by Date can skip messages when a sender's clock is wrong.
  const messages = [];
  while (messages.length < limit) {
    // A server cap or attachment filter can hide a newer candidate. Resume
    // with the next page before emitting more rows from other folders.
    if (pages.some(({page, used}) => used === page.messages.length && page.nextBeforeUid != null)) break;
    let best;
    let latest = -Infinity;
    for (const entry of pages) {
      const message = entry.page.messages[entry.used];
      if (!message) continue;
      const date = Date.parse(message.date);
      if (!best || date > latest) {
        best = entry;
        latest = Number.isFinite(date) ? date : -Infinity;
      }
    }
    if (!best) break;
    messages.push(best.page.messages[best.used++]);
  }
  for (const {i, page, used} of pages) {
    // A fully consumed page advances even when attachment filtering hid all rows.
    const before = used === page.messages.length
      ? page.nextBeforeUid
      : used ? page.messages[used - 1].uid : positions[i][1];
    positions[i] = before === null ? null : [page.uidValidity, before];
  }
  const nextCursor = positions.some(Boolean)
    ? Buffer.from(JSON.stringify([key, positions])).toString("base64url") : null;
  return {folders, messages, partial: folders.some(f => f.error), window, attachmentUnknownCount, nextCursor};
}
