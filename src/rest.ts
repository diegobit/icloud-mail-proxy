// REST surface for the proxy. Small hand-rolled router with a single
// error-mapping helper. Bodies are validated with zod v4 before any IMAP work
// happens.

import { z } from "zod";
import { CalDavError } from "./caldav";
import { calendarWritesEnabled, calendarsEnabled } from "./calendar-config";
import { contactsEnabled, getContact, searchContacts } from "./contacts-core";
import { listCalendars } from "./calendar-core";
import { getEvent, listEvents } from "./calendar-events";
import { createEvent, deleteEvent, updateEvent } from "./calendar-write";
import {
  ApiError,
  getAttachment,
  getMessage,
  healthCheck,
  listMailboxes,
  markMessageRead,
  mutateMessage,
  searchMail,
  setMailFlag,
  type MutationAction,
} from "./core";
import { getMailThread } from "./thread";
import { composeFields, draftComposeFields } from "./compose-schema";
import { saveDraftFromTool, sendMailFromTool } from "./send";
import { ImapError } from "./imap";
import type { Env, SearchParams } from "./types";

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function errorBody(code: string, message: string, status: number): Response {
  return json({ error: { code, message } }, status);
}

// zod v4 schema mirroring SearchParams. `.strict()` rejects unknown keys.
const searchSchema = z
  .object({
    mailbox: z.string().min(1),
    after: z.string().optional(),
    before: z.string().optional(),
    from: z.union([z.string(), z.array(z.string())]).optional(),
    to: z.string().optional(),
    cc: z.string().optional(),
    subject: z.union([z.string(), z.array(z.string())]).optional(),
    text: z.union([z.string(), z.array(z.string())]).optional(),
    not: z.object({ from: z.union([z.string(), z.array(z.string())]).optional(), subject: z.union([z.string(), z.array(z.string())]).optional(), text: z.union([z.string(), z.array(z.string())]).optional() }).strict().optional(),
    flagged: z.boolean().optional(),
    hasAttachment: z.boolean().optional(),
    limit: z.number().int().positive().optional(),
    unseen: z.boolean().optional(),
    beforeUid: z.number().int().positive().optional(),
  })
  .strict();

const recurrenceBodySchema = z
  .object({
    freq: z.enum(["DAILY", "WEEKLY", "MONTHLY"]),
    interval: z.number().int().min(1).max(12).optional(),
    byDay: z.array(z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"])).min(1).max(7).optional(),
    count: z.number().int().min(1).optional(),
    until: z.string().min(1).optional(),
  })
  .strict();
const draftSchema = z.strictObject(draftComposeFields);
const sendSchema = z.strictObject(composeFields).extend({ allowDuplicate: z.boolean().optional() });

const createEventBodySchema = z
  .object({
    id: z.string().min(1).optional(),
    summary: z.string().min(1),
    start: z.string().min(1),
    end: z.string().min(1),
    timeZone: z.string().min(1).optional(),
    allDay: z.boolean().optional(),
    location: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    alarms: z.array(z.object({ minutesBefore: z.number().int().min(0).max(10080) }).strict()).max(2).optional(),
    recurrence: recurrenceBodySchema.optional(),
  })
  .strict();

const updateEventBodySchema = z
  .object({
    etag: z.string().min(1),
    summary: z.string().min(1).optional(),
    start: z.string().min(1).optional(),
    end: z.string().min(1).optional(),
    timeZone: z.string().min(1).optional(),
    allDay: z.boolean().optional(),
    location: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    alarms: z.array(z.object({ minutesBefore: z.number().int().min(0).max(10080) }).strict()).max(2).optional(),
  })
  .strict();

const CREATE_EVENT_FIELDS = new Set([
  "id",
  "summary",
  "start",
  "end",
  "timeZone",
  "allDay",
  "location",
  "description",
  "alarms",
  "recurrence",
]);
const UPDATE_EVENT_FIELDS = new Set([
  "etag",
  "summary",
  "start",
  "end",
  "timeZone",
  "allDay",
  "location",
  "description",
  "alarms",
]);

/** Translate any thrown value into a JSON error Response. */
function mapError(e: unknown): Response {
  if (e instanceof ApiError) {
    return errorBody(e.code, e.message, e.status);
  }
  if (e instanceof ImapError) {
    if (e.code === "TIMEOUT") {
      return errorBody("upstream_timeout", "the mail server timed out", 504);
    }
    if (e.code === "LIMIT") {
      return errorBody("message_too_large", e.message, 413);
    }
    // Server text is safe to surface: it never contains credentials.
    return errorBody("upstream_imap_error", e.message, 502);
  }
  if (e instanceof CalDavError) {
    switch (e.code) {
      case "unauthorized":
      case "forbidden":
        return errorBody("upstream_unauthorized", e.message, 502);
      case "not_found":
        return errorBody("not_found", e.message, 404);
      case "conflict":
        return errorBody("conflict", e.message, 409);
      case "too_many_resources":
        return errorBody("too_many_resources", e.message, 422);
      case "recurrence_too_complex":
        return errorBody("recurrence_too_complex", e.message, 422);
      case "mutation_state_unknown":
        return errorBody("mutation_state_unknown", e.message, 502);
      case "malformed":
        return errorBody("malformed", e.message, 502);
      case "invalid_argument":
        return errorBody("invalid_request", e.message, 400);
      default:
        return errorBody("upstream_error", e.message, 502);
    }
  }
  if (e instanceof z.ZodError) {
    return errorBody("invalid_request", z.prettifyError(e), 400);
  }
  if (e instanceof SyntaxError) {
    return errorBody("invalid_json", "request body is not valid JSON", 400);
  }
  console.error("rest_unexpected_error", e instanceof Error ? e.message : String(e));
  return errorBody("internal_error", "internal error", 500);
}

async function handleSearch(request: Request, env: Env): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return errorBody("invalid_json", "request body is not valid JSON", 400);
  }
  const params = searchSchema.parse(raw) satisfies SearchParams;
  const result = await searchMail(env, params);
  return json(result);
}

async function handleMessage(
  request: Request,
  segments: string[],
  env: Env,
): Promise<Response> {
  // /v1/messages/:mailbox/:uidValidity/:uid
  const [mailboxEnc, uidValidityStr, uidStr] = segments;
  let mailbox: string;
  try {
    mailbox = decodeURIComponent(mailboxEnc);
  } catch {
    return errorBody("invalid_request", "mailbox path segment is not valid", 400);
  }
  if (!/^\d+$/.test(uidValidityStr) || !/^\d+$/.test(uidStr)) {
    return errorBody("invalid_request", "uidValidity and uid must be integers", 400);
  }
  const id = [mailbox, Number(uidValidityStr), Number(uidStr)] as const;
  if (segments[3] === "thread") {
    const excerpts = z.enum(["true", "false"]).nullable().parse(new URL(request.url).searchParams.get("excerpts"));
    return json(await getMailThread(env, ...id, excerpts === "true"));
  }
  if (segments[3] === "flag") {
    const { flag, value } = z.strictObject({
      flag: z.enum(["seen", "flagged"]), value: z.boolean(),
    }).parse(await readJsonBody(request));
    return json(await setMailFlag(env, ...id, flag, value, { principal: "bearer" }));
  }
  const maxChars = new URL(request.url).searchParams.get("maxChars");
  return json(await getMessage(env, ...id, maxChars === null ? undefined : Number(maxChars)));
}

/**
 * Choose a safe Content-Type for a served attachment. The core has already
 * enforced the type allowlist, so this only guards the HTTP layer: a type
 * carrying CR/LF (a header-injection attempt from a hostile server) degrades to
 * octet-stream, and any text/* type is served as text/plain — never text/html —
 * so mail content can never be served as an executable HTML/XSS gadget. Paired
 * with X-Content-Type-Options: nosniff on the response.
 */
function safeContentType(mimeType: string): string {
  if (/[\r\n]/.test(mimeType)) return "application/octet-stream";
  if (mimeType.toLowerCase().startsWith("text/")) return "text/plain";
  return mimeType;
}

/**
 * Sanitize an attachment filename for the Content-Disposition header: strip
 * CR/LF, quotes, backslashes and other non-printable characters; fall back to
 * "attachment" when the name is null or reduces to empty.
 */
function sanitizeFilename(name: string | null): string {
  if (name === null) return "attachment";
  const cleaned = name.replace(/[\r\n"\\]/g, "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return cleaned.length > 0 ? cleaned : "attachment";
}

async function handleGetAttachment(
  segments: string[],
  env: Env,
): Promise<Response> {
  // /v1/messages/:mailbox/:uidValidity/:uid/attachments/:index
  const [mailboxEnc, uidValidityStr, uidStr, , indexStr] = segments;
  let mailbox: string;
  try {
    mailbox = decodeURIComponent(mailboxEnc);
  } catch {
    return errorBody("invalid_request", "mailbox path segment is not valid", 400);
  }
  if (!/^\d+$/.test(uidValidityStr) || !/^\d+$/.test(uidStr) || !/^\d+$/.test(indexStr)) {
    return errorBody("invalid_request", "uidValidity, uid and index must be integers", 400);
  }
  const { filename, mimeType, bytes } = await getAttachment(
    env,
    mailbox,
    Number(uidValidityStr),
    Number(uidStr),
    Number(indexStr),
  );
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": safeContentType(mimeType),
      "Content-Disposition": `attachment; filename="${sanitizeFilename(filename)}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * POST /v1/messages/:mailbox/:uidValidity/:uid/{archive,trash,restore,read}: file
 * one message into the fixed archive or trash mailbox, or pull one back into
 * INBOX. The destination is configured server-side (INBOX for a restore) and
 * never read from the request. `read` only adds the Seen flag.
 */
async function handleMutation(
  segments: string[],
  action: MutationAction | "read",
  env: Env,
): Promise<Response> {
  const [mailboxEnc, uidValidityStr, uidStr] = segments;
  let mailbox: string;
  try {
    mailbox = decodeURIComponent(mailboxEnc);
  } catch {
    return errorBody("invalid_request", "mailbox path segment is not valid", 400);
  }
  if (!/^\d+$/.test(uidValidityStr) || !/^\d+$/.test(uidStr)) {
    return errorBody("invalid_request", "uidValidity and uid must be integers", 400);
  }
  const result = action === "read"
    ? await markMessageRead(env, mailbox, Number(uidValidityStr), Number(uidStr), { principal: "bearer" })
    : await mutateMessage(env, action, mailbox, Number(uidValidityStr), Number(uidStr), {
        principal: "bearer",
      });
  return json(result);
}

/**
 * GET /v1/calendars. `?all=1` is the static-bearer-only bootstrap view used by
 * setup: every calendar before allowlist filtering, and it works even when the
 * domain is disabled. Without it the domain must be enabled and only
 * allowlisted calendars are returned.
 */
async function handleCollections(url: URL, env: Env): Promise<Response> {
  const all = url.searchParams.get("all") === "1";
  if (!calendarsEnabled(env) && !all) {
    return errorBody("not_supported", "calendars are disabled: ALLOWED_CALENDARS is empty", 404);
  }
  const calendars = await listCalendars(env, { all });
  return json({ calendars });
}

function queryValue(url: URL, name: string): string | undefined {
  if (!url.searchParams.has(name)) return undefined;
  return url.searchParams.get(name) ?? undefined;
}

function queryBoolean(url: URL, name: string): boolean | undefined {
  const raw = queryValue(url, name);
  if (raw === undefined) return undefined;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new ApiError(400, "invalid_request", `${name} must be 1 or 0`);
}

function queryLimit(url: URL): number | undefined {
  const raw = queryValue(url, "limit");
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new ApiError(400, "invalid_request", "limit must be a positive integer");
  }
  return Number(raw);
}

function decodeSegment(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "invalid_request", `${label} is not valid`);
  }
}

/** GET /v1/calendars/:calendar/events?from=&to=&limit=&text= */
/** GET /v1/events?... reads every allowed calendar; the calendar route reads one. */
async function handleListEvents(url: URL, calendarSegment: string | undefined, env: Env): Promise<Response> {
  if (!calendarsEnabled(env)) {
    return errorBody("not_supported", "calendars are disabled: ALLOWED_CALENDARS is empty", 404);
  }
  const calendar = calendarSegment === undefined ? undefined : decodeSegment(calendarSegment, "calendar");
  return json(
    await listEvents(env, {
      calendar,
      from: queryValue(url, "from"),
      to: queryValue(url, "to"),
      limit: queryLimit(url),
      text: queryValue(url, "text"),
    }),
  );
}

/** GET /v1/calendars/:calendar/events/:id?from= */
async function handleGetEvent(
  url: URL,
  calendarSegment: string,
  idSegment: string,
  env: Env,
): Promise<Response> {
  if (!calendarsEnabled(env)) {
    return errorBody("not_supported", "calendars are disabled: ALLOWED_CALENDARS is empty", 404);
  }
  const calendar = decodeSegment(calendarSegment, "calendar");
  const id = decodeSegment(idSegment, "event id");
  return json(await getEvent(env, { calendar, id, from: queryValue(url, "from") }));
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new SyntaxError("request body is not valid JSON");
  }
}

/** Any key outside the structured schema is an unsupported field, not a typo to ignore. */
function assertKnownFields(raw: unknown, allowed: ReadonlySet<string>, tool: string): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key));
  if (unknown.length === 0) return;
  throw new ApiError(
    400,
    "unsupported_field",
    `${tool} does not accept ${unknown.map((key) => JSON.stringify(key)).join(", ")}; ` +
      `accepted fields are ${[...allowed].join(", ")}`,
  );
}

function writeDisabled(env: Env): Response | null {
  if (calendarWritesEnabled(env)) return null;
  return errorBody(
    "not_supported",
    calendarsEnabled(env)
      ? "calendar writes are disabled: set CALENDAR_WRITE to 1"
      : "calendars are disabled: ALLOWED_CALENDARS is empty",
    404,
  );
}

/** POST /v1/calendars/:calendar/events */
async function handleCreateEvent(
  request: Request,
  calendarSegment: string,
  env: Env,
): Promise<Response> {
  const disabled = writeDisabled(env);
  if (disabled !== null) return disabled;
  const calendar = decodeSegment(calendarSegment, "calendar");
  const raw = await readJsonBody(request);
  assertKnownFields(raw, CREATE_EVENT_FIELDS, "create_event");
  const body = createEventBodySchema.parse(raw);
  const result = await createEvent(
    env,
    { calendar, ...body },
    {
      principal: "bearer",
      rateLimitKey: request.headers.get("CF-Connecting-IP") ?? "unknown",
    },
  );
  return json(result, 201);
}

/** PUT /v1/calendars/:calendar/events/:id */
async function handleUpdateEvent(
  request: Request,
  calendarSegment: string,
  idSegment: string,
  env: Env,
): Promise<Response> {
  const disabled = writeDisabled(env);
  if (disabled !== null) return disabled;
  const calendar = decodeSegment(calendarSegment, "calendar");
  const id = decodeSegment(idSegment, "event id");
  const raw = await readJsonBody(request);
  assertKnownFields(raw, UPDATE_EVENT_FIELDS, "update_event");
  const body = updateEventBodySchema.parse(raw);
  const result = await updateEvent(
    env,
    { calendar, id, ...body },
    {
      principal: "bearer",
      rateLimitKey: request.headers.get("CF-Connecting-IP") ?? "unknown",
    },
  );
  return json(result);
}

/** DELETE /v1/calendars/:calendar/events/:id with If-Match. */
async function handleDeleteEvent(
  request: Request,
  calendarSegment: string,
  idSegment: string,
  env: Env,
): Promise<Response> {
  const disabled = writeDisabled(env);
  if (disabled !== null) return disabled;
  const calendar = decodeSegment(calendarSegment, "calendar");
  const id = decodeSegment(idSegment, "event id");
  const etag = request.headers.get("If-Match");
  if (etag === null) {
    return errorBody(
      "invalid_etag",
      "DELETE requires the exact strong ETag from get_event in the If-Match header",
      400,
    );
  }
  const seriesValues = new URL(request.url).searchParams.getAll("series");
  if (seriesValues.length > 1 || (seriesValues.length === 1 && !["true", "false"].includes(seriesValues[0]!))) {
    throw new ApiError(400, "invalid_request", "series must be true or false");
  }
  const result = await deleteEvent(
    env,
    { calendar, id, etag, series: seriesValues[0] === "true" },
    {
      principal: "bearer",
      rateLimitKey: request.headers.get("CF-Connecting-IP") ?? "unknown",
    },
  );
  return json(result);
}

/**
 * GET /healthz: prove the Worker can actually reach and authenticate to
 * imap.mail.me.com right now (LOGIN + LOGOUT, no EXAMINE, nothing else). An
 * ImapError here is a known "the mail server is having trouble" state, so it
 * gets its own 503 body instead of the generic 502/504 mapError would give;
 * anything else (ApiError, unexpected errors) still goes through mapError.
 */
function contactsDisabled(env: Env): Response | null {
  if (contactsEnabled(env)) return null;
  return errorBody("not_supported", "contacts are disabled: CONTACTS_ENABLED is not 1", 404);
}

async function handleSearchContacts(request: Request, url: URL, env: Env): Promise<Response> {
  const off = contactsDisabled(env);
  if (off) return off;
  const result = await searchContacts(
    env,
    { query: url.searchParams.get("q") ?? "", limit: queryLimit(url) },
    { principal: "bearer", rateLimitKey: request.headers.get("CF-Connecting-IP") ?? "unknown" },
  );
  return json(result);
}

async function handleGetContact(request: Request, idSegment: string, env: Env): Promise<Response> {
  const off = contactsDisabled(env);
  if (off) return off;
  const contact = await getContact(
    env,
    { id: decodeSegment(idSegment, "contact id") },
    { principal: "bearer", rateLimitKey: request.headers.get("CF-Connecting-IP") ?? "unknown" },
  );
  return json(contact);
}

async function handleHealthz(env: Env): Promise<Response> {
  try {
    const result = await healthCheck(env);
    return json(result);
  } catch (e) {
    if (e instanceof ImapError) {
      return json({ ok: false, error: { code: e.code, message: e.message } }, 503);
    }
    throw e;
  }
}

export async function handleRest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const segments = url.pathname.split("/").filter((s) => s.length > 0);

  try {
    // GET /healthz
    if (request.method === "GET" && segments.length === 1 && segments[0] === "healthz") {
      return await handleHealthz(env);
    }

    if (request.method === "POST" && segments.length === 2 && segments[0] === "v1") {
      if (segments[1] === "send") {
        const input = sendSchema.parse(await readJsonBody(request));
        return json(await sendMailFromTool(env, "bearer", input));
      }
      if (segments[1] === "drafts") {
        const input = draftSchema.parse(await readJsonBody(request));
        return json(await saveDraftFromTool(env, "bearer", input), 201);
      }
    }

    if (request.method === "GET" && url.pathname === "/v1/capabilities") {
      return json({ version: 1, operations: [
        "search", "get", "flag", "thread", "send", "draft", "archive", "reply", "forward",
        "folders", "attachment", "restore", "trash", "mark-read",
      ] });
    }

    // GET /v1/mailboxes
    if (
      request.method === "GET" &&
      segments.length === 2 &&
      segments[0] === "v1" &&
      segments[1] === "mailboxes"
    ) {
      return json({ mailboxes: listMailboxes(env) });
    }

    // GET /v1/calendars[?all=1]
    if (
      request.method === "GET" &&
      segments.length === 2 &&
      segments[0] === "v1" &&
      segments[1] === "calendars"
    ) {
      return await handleCollections(url, env);
    }

    // GET /v1/events (every allowed calendar)
    if (
      request.method === "GET" &&
      segments.length === 2 &&
      segments[0] === "v1" &&
      segments[1] === "events"
    ) {
      return await handleListEvents(url, undefined, env);
    }

    // GET /v1/calendars/:calendar/events/:id
    if (
      request.method === "GET" &&
      segments.length === 5 &&
      segments[0] === "v1" &&
      segments[1] === "calendars" &&
      segments[3] === "events"
    ) {
      return await handleGetEvent(url, segments[2], segments[4], env);
    }

    // GET /v1/calendars/:calendar/events
    if (
      request.method === "GET" &&
      segments.length === 4 &&
      segments[0] === "v1" &&
      segments[1] === "calendars" &&
      segments[3] === "events"
    ) {
      return await handleListEvents(url, segments[2], env);
    }

    // POST /v1/calendars/:calendar/events
    if (
      request.method === "POST" &&
      segments.length === 4 &&
      segments[0] === "v1" &&
      segments[1] === "calendars" &&
      segments[3] === "events"
    ) {
      return await handleCreateEvent(request, segments[2], env);
    }

    // PUT /v1/calendars/:calendar/events/:id
    if (
      request.method === "PUT" &&
      segments.length === 5 &&
      segments[0] === "v1" &&
      segments[1] === "calendars" &&
      segments[3] === "events"
    ) {
      return await handleUpdateEvent(request, segments[2], segments[4], env);
    }

    // DELETE /v1/calendars/:calendar/events/:id
    if (
      request.method === "DELETE" &&
      segments.length === 5 &&
      segments[0] === "v1" &&
      segments[1] === "calendars" &&
      segments[3] === "events"
    ) {
      return await handleDeleteEvent(request, segments[2], segments[4], env);
    }

    // GET /v1/contacts?q=
    if (
      request.method === "GET" &&
      segments.length === 2 &&
      segments[0] === "v1" &&
      segments[1] === "contacts"
    ) {
      return await handleSearchContacts(request, url, env);
    }

    // GET /v1/contacts/:id
    if (
      request.method === "GET" &&
      segments.length === 3 &&
      segments[0] === "v1" &&
      segments[1] === "contacts"
    ) {
      return await handleGetContact(request, segments[2], env);
    }

    // POST /v1/search
    if (
      request.method === "POST" &&
      segments.length === 2 &&
      segments[0] === "v1" &&
      segments[1] === "search"
    ) {
      return await handleSearch(request, env);
    }

    // POST /v1/messages/:mailbox/:uidValidity/:uid/{archive,trash,restore,read}
    if (
      request.method === "POST" &&
      segments.length === 6 &&
      segments[0] === "v1" &&
      segments[1] === "messages" &&
      (segments[5] === "archive" || segments[5] === "trash" || segments[5] === "restore" || segments[5] === "read")
    ) {
      return await handleMutation(segments.slice(2), segments[5], env);
    }

    // GET /v1/messages/:mailbox/:uidValidity/:uid/attachments/:index
    if (
      request.method === "GET" &&
      segments.length === 7 &&
      segments[0] === "v1" &&
      segments[1] === "messages" &&
      segments[5] === "attachments"
    ) {
      return await handleGetAttachment(segments.slice(2), env);
    }

    // GET /v1/messages/:mailbox/:uidValidity/:uid
    if (
      ((request.method === "GET" && (segments.length === 5 || (segments.length === 6 && segments[5] === "thread"))) ||
       (request.method === "POST" && segments.length === 6 && segments[5] === "flag")) &&
      segments[0] === "v1" &&
      segments[1] === "messages"
    ) {
      return await handleMessage(request, segments.slice(2), env);
    }

    return errorBody("not_found", "no such route", 404);
  } catch (e) {
    return mapError(e);
  }
}
