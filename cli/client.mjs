import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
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
