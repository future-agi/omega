/**
 * The native Google Workspace connector: Gmail, Drive and Sheets tools over the Google REST APIs.
 *
 * `createGoogleWorkspaceTools` returns plain {@link ToolDefinition}s that call the Gmail v1, Drive v3 and Sheets v4
 * REST APIs with an OAuth 2.0 access token the host supplies. Read tools are annotated `readOnly` and low risk. Every
 * tool that writes (create a draft, send a draft, create a file, append or update cells) is annotated `destructive`
 * and high risk, so the runtime asks the `approveTool` handler before each call and refuses the call when there is
 * none. Sending mail is on by default and asks for approval on every call; `allowSend: false` leaves out `gmail_send_draft`.
 *
 * The access token goes only into the `Authorization` header. Errors are {@link GoogleWorkspaceError}s that carry the
 * service, the HTTP status and Google's error code, never the token, the request or the response body.
 */

import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "../types.js";

/** The Google Workspace service a tool calls. */
export type GoogleWorkspaceService = "gmail" | "drive" | "sheets";

/** The names of the tools `createGoogleWorkspaceTools` can return. */
export type GoogleWorkspaceToolName =
  | "gmail_search_messages"
  | "gmail_get_message"
  | "gmail_create_draft"
  | "gmail_send_draft"
  | "drive_search_files"
  | "drive_get_file"
  | "drive_export_file"
  | "drive_download_file"
  | "drive_create_file"
  | "sheets_get_values"
  | "sheets_append_values"
  | "sheets_update_values";

/** Every tool name, in the order `createGoogleWorkspaceTools` returns them. */
export const GOOGLE_WORKSPACE_TOOL_NAMES: readonly GoogleWorkspaceToolName[] = Object.freeze([
  "gmail_search_messages",
  "gmail_get_message",
  "gmail_create_draft",
  "gmail_send_draft",
  "drive_search_files",
  "drive_get_file",
  "drive_export_file",
  "drive_download_file",
  "drive_create_file",
  "sheets_get_values",
  "sheets_append_values",
  "sheets_update_values"
] as const);

/** Options for {@link createGoogleWorkspaceTools}. Give exactly one of `accessToken` and `getAccessToken`. */
export interface GoogleWorkspaceToolsOptions {
  /** An OAuth 2.0 access token with the scopes the chosen tools need. Sent only in the `Authorization` header. */
  readonly accessToken?: string;
  /**
   * Returns a current OAuth 2.0 access token. It is called before every request, so it can refresh an expired token.
   * The signal aborts when the call times out or the run is cancelled. A throw fails the call with code
   * `token_unavailable`; the thrown error is not passed on.
   */
  readonly getAccessToken?: (signal: AbortSignal) => string | Promise<string>;
  /** The `fetch` the tools call. Defaults to `globalThis.fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * The longest one tool call may take, in milliseconds, across all of its requests. Default 30000; at most 300000.
   * The run's own cancellation signal also stops the call.
   */
  readonly timeoutMs?: number;
  /**
   * Include `gmail_send_draft`, which sends a draft. Default `true`; `false` leaves it out, so the tools can draft mail
   * but not send it. Each send asks for approval.
   */
  readonly allowSend?: boolean;
  /** Return only these tools, in the default order. Default: every tool (`gmail_send_draft` unless `allowSend` is `false`). */
  readonly tools?: readonly GoogleWorkspaceToolName[];
  /** The most bytes `drive_export_file` and `drive_download_file` read from a file. Default 1000000; at most 10000000. */
  readonly maxDownloadBytes?: number;
  /** The most bytes `drive_create_file` uploads. Default 1000000; at most 5000000 (Drive's simple-upload limit). */
  readonly maxUploadBytes?: number;
  /** The most characters of a message body `gmail_get_message` returns. Default 20000; at most 1000000. */
  readonly maxBodyChars?: number;
  /** The most cells `sheets_get_values` returns. Default 10000; at most 100000. */
  readonly maxCells?: number;
}

/**
 * Why a Google Workspace tool call failed, without the payload. `status` is the HTTP status, or `0` when there was no
 * response. `code` is Google's error code (such as `PERMISSION_DENIED` or `notFound`), or one of the connector's own:
 * `http_error` (no code in the response), `timeout`, `aborted`, `network`, `invalid_response`,
 * `response_too_large`, `token_unavailable`, `invalid_token`, `invalid_input`, `unsupported_type` and
 * `upload_too_large`.
 */
export class GoogleWorkspaceError extends Error {
  /** The service the call went to. */
  readonly service: GoogleWorkspaceService;
  /** The HTTP status, or `0` when the call failed before a response. */
  readonly status: number;
  /** Google's error code, or the connector's own code for a failure before or after the response. */
  readonly code: string;

  /** Builds the error. The message names only the service, the status and the code. */
  constructor(service: GoogleWorkspaceService, status: number, code: string) {
    super(status > 0 ? `Google ${service} request failed: HTTP ${status} (${code}).` : `Google ${service} request failed: ${code}.`);
    this.name = "GoogleWorkspaceError";
    this.service = service;
    this.status = status;
    this.code = code;
  }
}

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const DRIVE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";

const MAX_JSON_BYTES = 4_000_000;
const MAX_ERROR_BYTES = 64_000;
const GMAIL_SEARCH_DEFAULT = 10;
const GMAIL_SEARCH_MAX = 25;
const DRIVE_SEARCH_DEFAULT = 25;
const DRIVE_SEARCH_MAX = 100;
const MAX_RECIPIENTS = 50;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const PAGE_TOKEN_PATTERN = /^[\x21-\x7e]{1,2048}$/;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,8192}$/;
const VENDOR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const HEADER_UNSAFE = /[\u0000-\u001f\u007f]/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const DECIMAL = /^\d{1,16}$/;
const DOTS_ONLY = /^\.+$/;
const CHARSET = /;\s*charset\s*=\s*"?([A-Za-z0-9_.:-]{1,40})"?/i;
const MESSAGE_HEADERS = ["From", "To", "Cc", "Reply-To", "Subject", "Date", "Message-ID"] as const;
const SEARCH_HEADERS = ["From", "To", "Subject", "Date"] as const;
const EXPORT_TYPES = ["text/plain", "text/csv", "text/markdown", "text/html"] as const;
const UPLOAD_TYPES = ["text/plain", "text/csv", "text/markdown", "text/html", "application/json"] as const;
const TEXT_TYPES = /^(text\/[a-z0-9.+-]+|application\/(json|xml|csv|x-yaml|yaml|javascript|x-sh|sql|x-ndjson|[a-z0-9.+-]+\+(json|xml)))$/;

const SCOPE = {
  gmailRead: "https://www.googleapis.com/auth/gmail.readonly",
  gmailCompose: "https://www.googleapis.com/auth/gmail.compose",
  driveRead: "https://www.googleapis.com/auth/drive.readonly",
  driveFile: "https://www.googleapis.com/auth/drive.file",
  sheetsRead: "https://www.googleapis.com/auth/spreadsheets.readonly",
  sheets: "https://www.googleapis.com/auth/spreadsheets"
} as const;

interface Settings {
  readonly token: (signal: AbortSignal) => string | Promise<string>;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly maxDownloadBytes: number;
  readonly maxUploadBytes: number;
  readonly maxBodyChars: number;
  readonly maxCells: number;
}

/** One tool call's view of the settings: its signal, and the caller's signal to tell a cancel from a timeout. */
interface Call {
  readonly settings: Settings;
  readonly signal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

interface RequestSpec {
  readonly method: "GET" | "POST" | "PUT";
  readonly url: string;
  readonly body?: string;
  readonly contentType?: string;
}

/**
 * Builds the Google Workspace tools: Gmail search, read, draft and (unless `allowSend` is `false`) send; Drive search, metadata,
 * export, download and create; Sheets read, append and update. Every write tool needs approval through the runtime's
 * `approveTool` handler.
 *
 * @throws TypeError when the options give neither or both of `accessToken` and `getAccessToken`, name an unknown
 * tool, or list `gmail_send_draft` with `allowSend: false`.
 * @throws RangeError when a numeric option is not a positive integer within its bound.
 */
export function createGoogleWorkspaceTools(options: GoogleWorkspaceToolsOptions): ToolDefinition[] {
  if (options === null || typeof options !== "object") throw new TypeError("createGoogleWorkspaceTools: options must be an object.");
  const settings = readSettings(options);
  const allowSendOption = ownField(options, "allowSend");
  if (allowSendOption !== undefined && typeof allowSendOption !== "boolean") throw new TypeError("createGoogleWorkspaceTools: allowSend must be true or false.");
  const allowSend = allowSendOption !== false;
  const chosen = ownField(options, "tools");
  let names: readonly GoogleWorkspaceToolName[] = GOOGLE_WORKSPACE_TOOL_NAMES.filter((name) => name !== "gmail_send_draft" || allowSend);
  if (chosen !== undefined) {
    if (!Array.isArray(chosen)) throw new TypeError("createGoogleWorkspaceTools: tools must be an array of tool names.");
    const wanted = new Set<string>();
    for (const name of chosen as unknown[]) {
      if (typeof name !== "string" || !(GOOGLE_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name)) {
        throw new TypeError("createGoogleWorkspaceTools: tools names an unknown tool.");
      }
      if (name === "gmail_send_draft" && !allowSend) throw new TypeError("createGoogleWorkspaceTools: gmail_send_draft is left out by allowSend: false.");
      wanted.add(name);
    }
    names = names.filter((name) => wanted.has(name));
  }
  const builders = toolBuilders(settings);
  return names.map((name) => builders[name]());
}

function readSettings(options: GoogleWorkspaceToolsOptions): Settings {
  const accessToken = ownField(options, "accessToken");
  const getAccessToken = ownField(options, "getAccessToken");
  if ((accessToken === undefined) === (getAccessToken === undefined)) {
    throw new TypeError("createGoogleWorkspaceTools: give exactly one of accessToken and getAccessToken.");
  }
  if (accessToken !== undefined && (typeof accessToken !== "string" || !regExpTest(TOKEN_PATTERN, accessToken))) {
    throw new TypeError("createGoogleWorkspaceTools: accessToken must be a non-empty token string.");
  }
  if (getAccessToken !== undefined && typeof getAccessToken !== "function") {
    throw new TypeError("createGoogleWorkspaceTools: getAccessToken must be a function.");
  }
  const fetchOption = ownField(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createGoogleWorkspaceTools: fetch must be a function.");
  const fixed = accessToken as string | undefined;
  const getter = getAccessToken as ((signal: AbortSignal) => string | Promise<string>) | undefined;
  return {
    token: getter ?? (() => fixed as string),
    fetch: (fetchOption as typeof fetch | undefined) ?? ((input, init) => globalThis.fetch(input, init)),
    timeoutMs: bounded(options, "timeoutMs", 30_000, 300_000),
    maxDownloadBytes: bounded(options, "maxDownloadBytes", 1_000_000, 10_000_000),
    maxUploadBytes: bounded(options, "maxUploadBytes", 1_000_000, 5_000_000),
    maxBodyChars: bounded(options, "maxBodyChars", 20_000, 1_000_000),
    maxCells: bounded(options, "maxCells", 10_000, 100_000)
  };
}

function bounded(options: GoogleWorkspaceToolsOptions, key: keyof GoogleWorkspaceToolsOptions, fallback: number, max: number): number {
  const value = ownField(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`createGoogleWorkspaceTools: ${String(key)} must be an integer from 1 to ${max}.`);
  }
  return value;
}

// ---- Annotations -------------------------------------------------------------------------------------------------

function readAnnotations(title: string, scope: string, dataClasses: string[]): ToolAnnotations {
  return {
    title,
    readOnly: true,
    idempotent: true,
    openWorld: true,
    risk: "low",
    dataClasses,
    auth: [{ type: "oauth2", scopes: [scope], description: "Google OAuth 2.0 access token supplied by the host." }]
  };
}

function writeAnnotations(title: string, scope: string, dataClasses: string[]): ToolAnnotations {
  return {
    title,
    destructive: true,
    openWorld: true,
    risk: "high",
    dataClasses,
    auth: [{ type: "oauth2", scopes: [scope], description: "Google OAuth 2.0 access token supplied by the host." }]
  };
}

const MAIL_DATA = ["message_content", "account-data"];
const DOCUMENT_DATA = ["document", "account-data"];

// ---- Tools -------------------------------------------------------------------------------------------------------

type Builders = Record<GoogleWorkspaceToolName, () => ToolDefinition>;

function define(
  settings: Settings,
  name: GoogleWorkspaceToolName,
  description: string,
  inputSchema: JsonObject,
  annotations: ToolAnnotations,
  run: (input: JsonObject, call: Call) => Promise<JsonValue>
): ToolDefinition {
  return {
    name,
    description,
    inputSchema,
    annotations,
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const callerSignal = context !== null && typeof context === "object" ? ownField(context, "signal") : undefined;
      const caller = callerSignal instanceof AbortSignal ? callerSignal : undefined;
      const timeout = AbortSignal.timeout(settings.timeoutMs);
      const signal = caller === undefined ? timeout : AbortSignal.any([caller, timeout]);
      const call: Call = { settings, signal, callerSignal: caller };
      if (signal.aborted) throw abortError(call, serviceOf(name));
      return run(input !== null && typeof input === "object" && !Array.isArray(input) ? input : {}, call);
    }
  };
}

function serviceOf(name: GoogleWorkspaceToolName): GoogleWorkspaceService {
  return name.startsWith("gmail_") ? "gmail" : name.startsWith("drive_") ? "drive" : "sheets";
}

function toolBuilders(settings: Settings): Builders {
  return {
    gmail_search_messages: () => define(
      settings,
      "gmail_search_messages",
      `Search the user's Gmail with a Gmail search query (the same syntax as the Gmail search box, such as "from:alice is:unread"). Returns each message's id, thread id, From, To, Subject, Date and snippet, at most ${GMAIL_SEARCH_MAX} per call, plus nextPageToken for the next page.`,
      closed({
        query: { type: "string", minLength: 1, maxLength: 2048, description: "Gmail search query." },
        maxResults: { type: "integer", minimum: 1, maximum: GMAIL_SEARCH_MAX, description: `Messages to return. Default ${GMAIL_SEARCH_DEFAULT}.` },
        pageToken: { type: "string", description: "nextPageToken from an earlier call." }
      }, ["query"]),
      readAnnotations("Search Gmail", SCOPE.gmailRead, MAIL_DATA),
      async (input, call) => {
        const query = text(input, "query", "gmail", 2048);
        const limit = count(input, "maxResults", "gmail", GMAIL_SEARCH_DEFAULT, GMAIL_SEARCH_MAX);
        const params = new URLSearchParams({ q: query, maxResults: String(limit) });
        const pageToken = optionalPageToken(input, "gmail");
        if (pageToken !== undefined) params.set("pageToken", pageToken);
        const list = await requestJson(call, "gmail", { method: "GET", url: `${GMAIL}/messages?${params}` });
        const refs = arrayField(list, "messages", "gmail").slice(0, limit);
        const messages: JsonObject[] = [];
        for (const ref of refs) {
          const id = idOf(ref, "id", "gmail");
          const meta = new URLSearchParams({ format: "metadata" });
          for (const header of SEARCH_HEADERS) meta.append("metadataHeaders", header);
          let message: unknown;
          try {
            message = await requestJson(call, "gmail", { method: "GET", url: `${GMAIL}/messages/${id}?${meta}` });
          } catch (error) {
            // Deleted between the list and this read: leave it out rather than fail the whole search.
            if (error instanceof GoogleWorkspaceError && error.status === 404) continue;
            throw error;
          }
          const headers = headerMap(objectField(message, "payload"));
          messages.push(compact({
            id,
            threadId: stringField(message, "threadId"),
            from: headers.get("from"),
            to: headers.get("to"),
            subject: headers.get("subject"),
            date: headers.get("date"),
            snippet: stringField(message, "snippet")
          }));
        }
        return compact({ messages, nextPageToken: stringField(list, "nextPageToken") });
      }
    ),

    gmail_get_message: () => define(
      settings,
      "gmail_get_message",
      "Read one Gmail message by id: its From, To, Cc, Reply-To, Subject, Date and Message-ID headers, its text/plain body, and the names, types and sizes of its attachments (not their content).",
      closed({ messageId: { type: "string", pattern: ID_PATTERN.source, description: "Message id from gmail_search_messages." } }, ["messageId"]),
      readAnnotations("Read a Gmail message", SCOPE.gmailRead, MAIL_DATA),
      async (input, call) => {
        const id = idInput(input, "messageId", "gmail");
        const message = await requestJson(call, "gmail", { method: "GET", url: `${GMAIL}/messages/${id}?format=full` });
        const payload = objectField(message, "payload");
        const headers = headerMap(payload);
        const parts = { text: undefined as string | undefined, attachments: [] as JsonObject[] };
        walkParts(payload, parts, 0);
        const body = parts.text ?? "";
        const truncated = body.length > call.settings.maxBodyChars;
        const result: JsonObject = compact({
          id,
          threadId: stringField(message, "threadId"),
          labelIds: stringArray(message, "labelIds"),
          headers: compact(Object.fromEntries(MESSAGE_HEADERS.map((name) => [name, headers.get(name.toLowerCase())]))),
          body: truncated ? textStart(body, call.settings.maxBodyChars) : body,
          hasPlainText: parts.text !== undefined,
          attachments: parts.attachments
        });
        if (truncated) result.truncated = true;
        return result;
      }
    ),

    gmail_create_draft: () => define(
      settings,
      "gmail_create_draft",
      "Create a plain-text Gmail draft. It does not send anything. Give threadId and inReplyTo (the original's Message-ID header) to draft a reply in a thread. Needs approval.",
      closed({
        to: recipients("Recipients, such as \"alice@example.com\" or \"Alice <alice@example.com>\"."),
        cc: recipients("Cc recipients."),
        bcc: recipients("Bcc recipients."),
        subject: { type: "string", maxLength: 998, description: "Subject line." },
        body: { type: "string", maxLength: 1_000_000, description: "Plain-text body." },
        threadId: { type: "string", pattern: ID_PATTERN.source, description: "Thread to put the draft in." },
        inReplyTo: { type: "string", maxLength: 998, description: "Message-ID header of the message this replies to." }
      }, ["to", "subject", "body"]),
      writeAnnotations("Create a Gmail draft", SCOPE.gmailCompose, MAIL_DATA),
      async (input, call) => {
        const raw = mimeMessage(input);
        const message: JsonObject = { raw };
        const threadId = optionalId(input, "threadId", "gmail");
        if (threadId !== undefined) message.threadId = threadId;
        const draft = await requestJson(call, "gmail", {
          method: "POST",
          url: `${GMAIL}/drafts`,
          body: JSON.stringify({ message }),
          contentType: "application/json"
        });
        const sent = objectField(draft, "message");
        return compact({ draftId: stringField(draft, "id"), messageId: stringField(sent, "id"), threadId: stringField(sent, "threadId") });
      }
    ),

    gmail_send_draft: () => define(
      settings,
      "gmail_send_draft",
      "Send an existing Gmail draft by its draft id. This sends real email. Needs approval, and the approval request shows only the draft id: review the draft (as gmail_create_draft returned it, or in Gmail) before approving.",
      closed({ draftId: { type: "string", pattern: ID_PATTERN.source, description: "Draft id from gmail_create_draft." } }, ["draftId"]),
      writeAnnotations("Send a Gmail draft", SCOPE.gmailCompose, MAIL_DATA),
      async (input, call) => {
        const id = idInput(input, "draftId", "gmail");
        const sent = await requestJson(call, "gmail", {
          method: "POST",
          url: `${GMAIL}/drafts/send`,
          body: JSON.stringify({ id }),
          contentType: "application/json"
        });
        return compact({ messageId: stringField(sent, "id"), threadId: stringField(sent, "threadId"), labelIds: stringArray(sent, "labelIds") });
      }
    ),

    drive_search_files: () => define(
      settings,
      "drive_search_files",
      `Search the user's Google Drive with a Drive query (such as "name contains 'budget' and trashed = false"). Returns each file's id, name, MIME type, modified time, size and link, at most ${DRIVE_SEARCH_MAX} per call, plus nextPageToken for the next page. It searches the user corpus only (files the user owns, opened or has been given), not every file of a shared drive.`,
      closed({
        query: { type: "string", minLength: 1, maxLength: 2048, description: "Drive search query (the files.list q syntax)." },
        maxResults: { type: "integer", minimum: 1, maximum: DRIVE_SEARCH_MAX, description: `Files to return. Default ${DRIVE_SEARCH_DEFAULT}.` },
        pageToken: { type: "string", description: "nextPageToken from an earlier call." }
      }, ["query"]),
      readAnnotations("Search Google Drive", SCOPE.driveRead, DOCUMENT_DATA),
      async (input, call) => {
        const query = text(input, "query", "drive", 2048);
        const limit = count(input, "maxResults", "drive", DRIVE_SEARCH_DEFAULT, DRIVE_SEARCH_MAX);
        const params = new URLSearchParams({
          q: query,
          pageSize: String(limit),
          fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink)",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true"
        });
        const pageToken = optionalPageToken(input, "drive");
        if (pageToken !== undefined) params.set("pageToken", pageToken);
        const list = await requestJson(call, "drive", { method: "GET", url: `${DRIVE}/files?${params}` });
        const files = arrayField(list, "files", "drive").slice(0, limit).map((file) => fileSummary(file));
        return compact({ files, nextPageToken: stringField(list, "nextPageToken") });
      }
    ),

    drive_get_file: () => define(
      settings,
      "drive_get_file",
      "Get one Google Drive file's metadata by id: name, MIME type, size, created and modified times, owners, parent folders and link. Does not read the content.",
      closed({ fileId: { type: "string", pattern: ID_PATTERN.source, description: "File id from drive_search_files." } }, ["fileId"]),
      readAnnotations("Get Google Drive file metadata", SCOPE.driveRead, DOCUMENT_DATA),
      async (input, call) => {
        const id = idInput(input, "fileId", "drive");
        const params = new URLSearchParams({
          fields: "id,name,mimeType,size,createdTime,modifiedTime,owners(displayName,emailAddress),parents,webViewLink",
          supportsAllDrives: "true"
        });
        const file = await requestJson(call, "drive", { method: "GET", url: `${DRIVE}/files/${id}?${params}` });
        const owners = arrayField(file, "owners", "drive").map((owner) => compact({
          displayName: stringField(owner, "displayName"),
          emailAddress: stringField(owner, "emailAddress")
        }));
        return compact({
          ...fileSummary(file),
          createdTime: stringField(file, "createdTime"),
          owners,
          parents: stringArray(file, "parents")
        });
      }
    ),

    drive_export_file: () => define(
      settings,
      "drive_export_file",
      "Export a Google Docs, Sheets or Slides file as text: text/plain (Docs and Slides), text/csv (the first sheet of a spreadsheet), text/markdown (Docs) or text/html (Docs). Without mimeType it reads the file's type first and picks text/csv for a spreadsheet and text/plain otherwise. Returns the text, cut at the connector's download cap with truncated: true. Drive refuses to export a file whose export is over 10 MB (HTTP 403, exportSizeLimitExceeded).",
      closed({
        fileId: { type: "string", pattern: ID_PATTERN.source, description: "Id of a Google Docs, Sheets or Slides file." },
        mimeType: { type: "string", enum: [...EXPORT_TYPES], description: "Export format. Default: text/csv for a spreadsheet, text/plain otherwise." }
      }, ["fileId"]),
      readAnnotations("Export a Google Drive document as text", SCOPE.driveRead, DOCUMENT_DATA),
      async (input, call) => {
        const id = idInput(input, "fileId", "drive");
        let mimeType: string = choice(input, "mimeType", "drive", EXPORT_TYPES, "text/plain");
        if (ownField(input, "mimeType") === undefined) {
          const file = await requestJson(call, "drive", { method: "GET", url: `${DRIVE}/files/${id}?fields=mimeType&supportsAllDrives=true` });
          if (stringField(file, "mimeType") === "application/vnd.google-apps.spreadsheet") mimeType = "text/csv";
        }
        const params = new URLSearchParams({ mimeType });
        const read = await requestText(call, "drive", { method: "GET", url: `${DRIVE}/files/${id}/export?${params}` }, call.settings.maxDownloadBytes);
        return textResult({ fileId: id, mimeType, text: read.text }, read.truncated);
      }
    ),

    drive_download_file: () => define(
      settings,
      "drive_download_file",
      "Download a text file (plain text, CSV, Markdown, JSON, XML, YAML, code) stored in Google Drive. Refuses Google Docs, Sheets and Slides (use drive_export_file) and binary files. Returns the text, cut at the connector's download cap with truncated: true.",
      closed({ fileId: { type: "string", pattern: ID_PATTERN.source, description: "Id of a text file in Drive." } }, ["fileId"]),
      readAnnotations("Download a text file from Google Drive", SCOPE.driveRead, DOCUMENT_DATA),
      async (input, call) => {
        const id = idInput(input, "fileId", "drive");
        const file = await requestJson(call, "drive", { method: "GET", url: `${DRIVE}/files/${id}?fields=id%2Cname%2CmimeType%2Csize&supportsAllDrives=true` });
        const mimeType = stringField(file, "mimeType") ?? "";
        if (!regExpTest(TEXT_TYPES, mimeType)) throw new GoogleWorkspaceError("drive", 0, "unsupported_type");
        const read = await requestText(call, "drive", { method: "GET", url: `${DRIVE}/files/${id}?alt=media&supportsAllDrives=true` }, call.settings.maxDownloadBytes);
        return textResult(compact({ fileId: id, name: stringField(file, "name"), mimeType, text: read.text }), read.truncated);
      }
    ),

    drive_create_file: () => define(
      settings,
      "drive_create_file",
      "Create a new text file in Google Drive, in a folder when parentId is given. Returns the new file's id, name, MIME type and link. Needs approval.",
      closed({
        name: { type: "string", minLength: 1, maxLength: 1024, description: "File name." },
        content: { type: "string", description: "The file's text content." },
        mimeType: { type: "string", enum: [...UPLOAD_TYPES], description: "Content type. Default text/plain." },
        parentId: { type: "string", pattern: ID_PATTERN.source, description: "Folder to create the file in." }
      }, ["name", "content"]),
      writeAnnotations("Create a Google Drive file", SCOPE.driveFile, DOCUMENT_DATA),
      async (input, call) => {
        const name = text(input, "name", "drive", 1024);
        const content = text(input, "content", "drive", Number.MAX_SAFE_INTEGER, true);
        const mimeType = choice(input, "mimeType", "drive", UPLOAD_TYPES, "text/plain");
        const parentId = optionalId(input, "parentId", "drive");
        if (new TextEncoder().encode(content).byteLength > call.settings.maxUploadBytes) {
          throw new GoogleWorkspaceError("drive", 0, "upload_too_large");
        }
        const metadata: JsonObject = { name, mimeType };
        if (parentId !== undefined) metadata.parents = [parentId];
        const boundary = `omega-${crypto.randomUUID()}`;
        const body = [
          `--${boundary}`,
          "Content-Type: application/json; charset=UTF-8",
          "",
          JSON.stringify(metadata),
          `--${boundary}`,
          `Content-Type: ${mimeType}; charset=UTF-8`,
          "Content-Transfer-Encoding: base64",
          "",
          wrap76(Buffer.from(content, "utf8").toString("base64")),
          `--${boundary}--`,
          ""
        ].join("\r\n");
        const params = new URLSearchParams({ uploadType: "multipart", fields: "id,name,mimeType,webViewLink", supportsAllDrives: "true" });
        const file = await requestJson(call, "drive", {
          method: "POST",
          url: `${DRIVE_UPLOAD}/files?${params}`,
          body,
          contentType: `multipart/related; boundary=${boundary}`
        });
        return compact({
          fileId: stringField(file, "id"),
          name: stringField(file, "name"),
          mimeType: stringField(file, "mimeType"),
          webViewLink: stringField(file, "webViewLink")
        });
      }
    ),

    sheets_get_values: () => define(
      settings,
      "sheets_get_values",
      "Read the cell values of a Google Sheets range in A1 notation (such as \"Sheet1!A1:D20\"), as rows of formatted values. Returns at most the connector's cell cap, with truncated: true when rows were left out.",
      closed({
        spreadsheetId: { type: "string", pattern: ID_PATTERN.source, description: "Spreadsheet id (from its URL or drive_search_files)." },
        range: { type: "string", minLength: 1, maxLength: 512, description: "A1 range, such as \"Sheet1!A1:D20\"." }
      }, ["spreadsheetId", "range"]),
      readAnnotations("Read Google Sheets values", SCOPE.sheetsRead, DOCUMENT_DATA),
      async (input, call) => {
        const id = idInput(input, "spreadsheetId", "sheets");
        const range = rangeInput(input);
        const params = new URLSearchParams({ majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" });
        // Over the JSON cap, keep the rows that arrived whole (a hard memory bound) and mark the result truncated.
        const read = await requestJsonRead(call, "sheets", { method: "GET", url: `${SHEETS}/${id}/values/${encodeURIComponent(range)}?${params}` }, completeRowsPrefix);
        const data = read.value;
        const rows: JsonValue[][] = [];
        let cells = 0;
        let truncated = read.truncated;
        for (const row of optionalArray(data, "values", "sheets")) {
          const values = Array.isArray(row) ? (row as unknown[]).map(cellValue) : [];
          if (cells + values.length > call.settings.maxCells) {
            truncated = true;
            break;
          }
          cells += values.length;
          rows.push(values);
        }
        const result: JsonObject = compact({ range: stringField(data, "range"), values: rows });
        if (truncated) result.truncated = true;
        return result;
      }
    ),

    sheets_append_values: () => define(
      settings,
      "sheets_append_values",
      "Append rows after the last row of the table in a Google Sheets range. Values are stored as given (RAW) unless valueInputOption is USER_ENTERED, which parses them as if typed, formulas included. Needs approval.",
      valuesSchema(),
      writeAnnotations("Append Google Sheets rows", SCOPE.sheets, DOCUMENT_DATA),
      async (input, call) => {
        const id = idInput(input, "spreadsheetId", "sheets");
        const range = rangeInput(input);
        const values = rowsInput(input, call.settings.maxCells);
        const valueInputOption = choice(input, "valueInputOption", "sheets", ["RAW", "USER_ENTERED"] as const, "RAW");
        const params = new URLSearchParams({ valueInputOption, insertDataOption: "INSERT_ROWS" });
        const data = await requestJson(call, "sheets", {
          method: "POST",
          url: `${SHEETS}/${id}/values/${encodeURIComponent(range)}:append?${params}`,
          body: JSON.stringify({ range, majorDimension: "ROWS", values }),
          contentType: "application/json"
        });
        const updates = objectField(data, "updates");
        return compact({
          updatedRange: stringField(updates, "updatedRange"),
          updatedRows: numberField(updates, "updatedRows"),
          updatedCells: numberField(updates, "updatedCells")
        });
      }
    ),

    sheets_update_values: () => define(
      settings,
      "sheets_update_values",
      "Overwrite the cells of a Google Sheets range with the given rows. Values are stored as given (RAW) unless valueInputOption is USER_ENTERED, which parses them as if typed, formulas included. A null cell is sent as an empty string, which clears it. Needs approval.",
      valuesSchema(),
      writeAnnotations("Update Google Sheets values", SCOPE.sheets, DOCUMENT_DATA),
      async (input, call) => {
        const id = idInput(input, "spreadsheetId", "sheets");
        const range = rangeInput(input);
        // Sheets leaves a cell unchanged for null; "" is Google's way to clear it.
        const values = rowsInput(input, call.settings.maxCells).map((row) => row.map((cell) => cell === null ? "" : cell));
        const valueInputOption = choice(input, "valueInputOption", "sheets", ["RAW", "USER_ENTERED"] as const, "RAW");
        const params = new URLSearchParams({ valueInputOption });
        const data = await requestJson(call, "sheets", {
          method: "PUT",
          url: `${SHEETS}/${id}/values/${encodeURIComponent(range)}?${params}`,
          body: JSON.stringify({ range, majorDimension: "ROWS", values }),
          contentType: "application/json"
        });
        return compact({
          updatedRange: stringField(data, "updatedRange"),
          updatedRows: numberField(data, "updatedRows"),
          updatedColumns: numberField(data, "updatedColumns"),
          updatedCells: numberField(data, "updatedCells")
        });
      }
    )
  };
}

// ---- Schemas -----------------------------------------------------------------------------------------------------

function closed(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function recipients(description: string): JsonObject {
  return { type: "array", items: { type: "string", minLength: 3, maxLength: 320 }, minItems: 1, maxItems: MAX_RECIPIENTS, description };
}

function valuesSchema(): JsonObject {
  return closed({
    spreadsheetId: { type: "string", pattern: ID_PATTERN.source, description: "Spreadsheet id." },
    range: { type: "string", minLength: 1, maxLength: 512, description: "A1 range, such as \"Sheet1!A1\"." },
    values: {
      type: "array",
      minItems: 1,
      items: { type: "array", items: { type: ["string", "number", "boolean", "null"] } },
      description: "Rows of cell values."
    },
    valueInputOption: { type: "string", enum: ["RAW", "USER_ENTERED"], description: "RAW (default) or USER_ENTERED." }
  }, ["spreadsheetId", "range", "values"]);
}

// ---- Input checks (a model's or a direct caller's arguments) -----------------------------------------------------

function invalid(service: GoogleWorkspaceService): GoogleWorkspaceError {
  return new GoogleWorkspaceError(service, 0, "invalid_input");
}

function text(input: JsonObject, key: string, service: GoogleWorkspaceService, maxLength: number, allowEmpty = false): string {
  const value = ownField(input, key);
  if (typeof value !== "string" || value.length > maxLength || (!allowEmpty && value.length === 0)) throw invalid(service);
  return value;
}

function count(input: JsonObject, key: string, service: GoogleWorkspaceService, fallback: number, max: number): number {
  const value = ownField(input, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw invalid(service);
  return value;
}

function idInput(input: JsonObject, key: string, service: GoogleWorkspaceService): string {
  const value = ownField(input, key);
  if (typeof value !== "string" || !regExpTest(ID_PATTERN, value)) throw invalid(service);
  return value;
}

function optionalId(input: JsonObject, key: string, service: GoogleWorkspaceService): string | undefined {
  return ownField(input, key) === undefined ? undefined : idInput(input, key, service);
}

function optionalPageToken(input: JsonObject, service: GoogleWorkspaceService): string | undefined {
  const value = ownField(input, "pageToken");
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !regExpTest(PAGE_TOKEN_PATTERN, value)) throw invalid(service);
  return value;
}

function choice<T extends string>(input: JsonObject, key: string, service: GoogleWorkspaceService, allowed: readonly T[], fallback: T): T {
  const value = ownField(input, key);
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw invalid(service);
  return value as T;
}

function rangeInput(input: JsonObject): string {
  const range = text(input, "range", "sheets", 512);
  // A range of only dots would be a "." or ".." path segment, which URL parsing resolves away from /values/.
  if (regExpTest(HEADER_UNSAFE, range) || regExpTest(DOTS_ONLY, range)) throw invalid("sheets");
  return range;
}

function rowsInput(input: JsonObject, maxCells: number): JsonValue[][] {
  const rows = ownField(input, "values");
  if (!Array.isArray(rows) || rows.length === 0) throw invalid("sheets");
  let cells = 0;
  const out: JsonValue[][] = [];
  for (const row of rows as unknown[]) {
    if (!Array.isArray(row)) throw invalid("sheets");
    const values: JsonValue[] = [];
    for (const cell of row as unknown[]) {
      if (cell !== null && typeof cell !== "string" && typeof cell !== "boolean" && !(typeof cell === "number" && Number.isFinite(cell))) {
        throw invalid("sheets");
      }
      values.push(cell as JsonValue);
    }
    cells += values.length;
    if (cells > maxCells) throw invalid("sheets");
    out.push(values);
  }
  return out;
}

function addressList(input: JsonObject, key: string, required: boolean): string | undefined {
  const value = ownField(input, key);
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RECIPIENTS) throw invalid("gmail");
  const addresses: string[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "string" || entry.length < 3 || entry.length > 320 || regExpTest(HEADER_UNSAFE, entry) || !entry.includes("@") || entry.includes(",")) {
      throw invalid("gmail");
    }
    addresses.push(entry.trim());
  }
  return addresses.join(", ");
}

/** The RFC 2822 message for a draft, base64url-encoded as Gmail's `raw` field. Header values never hold CR or LF. */
function mimeMessage(input: JsonObject): string {
  const to = addressList(input, "to", true) as string;
  const cc = addressList(input, "cc", false);
  const bcc = addressList(input, "bcc", false);
  const subject = text(input, "subject", "gmail", 998, true);
  const body = text(input, "body", "gmail", 1_000_000, true);
  const inReplyToValue = ownField(input, "inReplyTo");
  if (regExpTest(HEADER_UNSAFE, subject)) throw invalid("gmail");
  let inReplyTo: string | undefined;
  if (inReplyToValue !== undefined) {
    if (typeof inReplyToValue !== "string" || inReplyToValue.length === 0 || inReplyToValue.length > 998 || regExpTest(HEADER_UNSAFE, inReplyToValue)) {
      throw invalid("gmail");
    }
    inReplyTo = inReplyToValue;
  }
  const lines = [`To: ${to}`];
  if (cc !== undefined) lines.push(`Cc: ${cc}`);
  if (bcc !== undefined) lines.push(`Bcc: ${bcc}`);
  lines.push(`Subject: ${encodeHeader(subject)}`);
  if (inReplyTo !== undefined) lines.push(`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`);
  lines.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=\"UTF-8\"", "Content-Transfer-Encoding: base64", "");
  const message = `${lines.join("\r\n")}\r\n${wrap76(Buffer.from(body, "utf8").toString("base64"))}\r\n`;
  return Buffer.from(message, "utf8").toString("base64url");
}

/** A header value as itself when it is printable ASCII, or as an RFC 2047 UTF-8 encoded word otherwise. */
function encodeHeader(value: string): string {
  return regExpTest(PRINTABLE_ASCII, value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function wrap76(base64: string): string {
  const lines: string[] = [];
  for (let index = 0; index < base64.length; index += 76) lines.push(base64.slice(index, index + 76));
  return lines.join("\r\n");
}

// ---- HTTP --------------------------------------------------------------------------------------------------------

function abortError(call: Call, service: GoogleWorkspaceService): GoogleWorkspaceError {
  return new GoogleWorkspaceError(service, 0, call.callerSignal?.aborted === true ? "aborted" : "timeout");
}

/**
 * `promise`, or a rejection as soon as the call's signal fires: host code (a token getter, an injected `fetch`, a body
 * stream) that ignores the signal cannot hold a call past its timeout or a cancel. Callers map the rejection to
 * `timeout` or `aborted`.
 */
function raced<T>(call: Call, promise: Promise<T>): Promise<T> {
  if (call.signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("aborted"));
    call.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        call.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        call.signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

async function bearer(call: Call, service: GoogleWorkspaceService): Promise<string> {
  let token: unknown;
  try {
    token = await raced(call, Promise.resolve().then(() => call.settings.token(call.signal)));
  } catch {
    if (call.signal.aborted) throw abortError(call, service);
    throw new GoogleWorkspaceError(service, 0, "token_unavailable");
  }
  if (typeof token !== "string" || !regExpTest(TOKEN_PATTERN, token)) throw new GoogleWorkspaceError(service, 0, "invalid_token");
  return token;
}

async function send(call: Call, service: GoogleWorkspaceService, spec: RequestSpec, accept: string): Promise<Response> {
  if (call.signal.aborted) throw abortError(call, service);
  const token = await bearer(call, service);
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept };
  if (spec.contentType !== undefined) headers["content-type"] = spec.contentType;
  let response: Response;
  try {
    response = await raced(call, call.settings.fetch(spec.url, {
      method: spec.method,
      headers,
      ...(spec.body !== undefined ? { body: spec.body } : {}),
      signal: call.signal
    }));
  } catch {
    if (call.signal.aborted) throw abortError(call, service);
    throw new GoogleWorkspaceError(service, 0, "network");
  }
  if (!(response instanceof Response) && (response === null || typeof response !== "object")) {
    throw new GoogleWorkspaceError(service, 0, "invalid_response");
  }
  if (!response.ok) {
    const status = typeof response.status === "number" ? response.status : 0;
    throw new GoogleWorkspaceError(service, status, await vendorCode(call, response));
  }
  return response;
}

/** Google's error code from an error body (`error.status`, else `error.errors[0].reason`), when it is a plain identifier. */
async function vendorCode(call: Call, response: Response): Promise<string> {
  let parsed: unknown;
  try {
    const read = await readCapped(call, response, MAX_ERROR_BYTES);
    parsed = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    // The deadline or a cancel cut the error body short: say so, rather than a generic HTTP error.
    if (call.signal.aborted) return call.callerSignal?.aborted === true ? "aborted" : "timeout";
    return "http_error";
  }
  const error = objectField(parsed, "error");
  const status = stringField(error, "status");
  if (status !== undefined && regExpTest(VENDOR_CODE_PATTERN, status)) return status;
  const errors = error === undefined ? undefined : ownField(error, "errors");
  const reason = Array.isArray(errors) ? stringField((errors as unknown[])[0], "reason") : undefined;
  return reason !== undefined && regExpTest(VENDOR_CODE_PATTERN, reason) ? reason : "http_error";
}

async function requestJson(call: Call, service: GoogleWorkspaceService, spec: RequestSpec): Promise<unknown> {
  return (await requestJsonRead(call, service, spec)).value;
}

/**
 * Reads a JSON object response up to the JSON cap. Over the cap it fails with `response_too_large`, unless `recover`
 * turns the bytes that arrived into a value; that value comes back with `truncated: true`.
 */
async function requestJsonRead(
  call: Call,
  service: GoogleWorkspaceService,
  spec: RequestSpec,
  recover?: (text: string) => unknown
): Promise<{ value: unknown; truncated: boolean }> {
  const response = await send(call, service, spec, "application/json");
  let read: { bytes: Uint8Array; truncated: boolean };
  try {
    read = await readCapped(call, response, MAX_JSON_BYTES);
  } catch (error) {
    if (error instanceof GoogleWorkspaceError) throw error;
    if (call.signal.aborted) throw abortError(call, service);
    throw new GoogleWorkspaceError(service, 0, "network");
  }
  if (read.truncated) {
    const value = recover?.(new TextDecoder().decode(read.bytes, { stream: true }));
    if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new GoogleWorkspaceError(service, response.status, "response_too_large");
    }
    return { value, truncated: true };
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(read.bytes));
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return { value, truncated: false };
  } catch {
    throw new GoogleWorkspaceError(service, response.status, "invalid_response");
  }
}

/**
 * A Sheets values response cut short: the JSON object up to its last complete row of the top-level `values` array,
 * closed again, or `undefined` when no row arrived whole. It scans strings and nesting, so brackets in cell text are
 * not taken for structure.
 */
function completeRowsPrefix(text: string): unknown {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let lastKey: string | undefined;
  let keyStart = -1;
  let valuesDepth = -1;
  let cut = -1;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") {
        inString = false;
        if (depth === 1 && keyStart >= 0) lastKey = text.slice(keyStart, index);
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      keyStart = depth === 1 ? index + 1 : -1;
    } else if (ch === "{" || ch === "[") {
      depth++;
      if (ch === "[" && depth === 2 && lastKey === "values") valuesDepth = 2;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (valuesDepth === 2 && depth === 2) cut = index + 1;
      if (valuesDepth === 2 && depth < 2) return undefined; // the array closed: the body was not cut inside it
    }
  }
  if (cut < 0) return undefined;
  try {
    return JSON.parse(`${text.slice(0, cut)}]}`) as unknown;
  } catch {
    return undefined;
  }
}

async function requestText(call: Call, service: GoogleWorkspaceService, spec: RequestSpec, cap: number): Promise<{ text: string; truncated: boolean }> {
  const response = await send(call, service, spec, "*/*");
  let read: { bytes: Uint8Array; truncated: boolean };
  try {
    read = await readCapped(call, response, cap);
  } catch {
    if (call.signal.aborted) throw abortError(call, service);
    throw new GoogleWorkspaceError(service, 0, "network");
  }
  // In the charset the response names (UTF-8 otherwise); `stream: true` holds back a sequence the cap cut in half.
  const decoded = decodeBody(read.bytes, response.headers.get("content-type") ?? undefined, read.truncated);
  return { text: decoded, truncated: read.truncated };
}

/** Reads at most `cap` bytes of the body, then cancels the rest. `truncated` is true when the body had more. */
async function readCapped(call: Call, response: Response, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const stream = response.body;
  if (stream === null) return { bytes: new Uint8Array(0), truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      if (call.signal.aborted) throw new Error("aborted");
      const { done, value } = await raced(call, reader.read());
      if (done) break;
      if (size + value.byteLength > cap) {
        chunks.push(value.subarray(0, cap - size));
        size = cap;
        truncated = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    if (truncated || call.signal.aborted) void reader.cancel().catch(() => undefined); // not awaited: a stream that ignores cancel cannot hold the call
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

// ---- Response projection (own fields only; Google's JSON is untrusted shape) -------------------------------------

function objectField(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const field = ownField(value, key);
  return field !== null && typeof field === "object" && !Array.isArray(field) ? field : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const field = ownField(value, key);
  return typeof field === "string" ? field : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const field = ownField(value, key);
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function stringArray(value: unknown, key: string): string[] | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const field = ownField(value, key);
  return Array.isArray(field) ? (field as unknown[]).filter((item): item is string => typeof item === "string") : undefined;
}

function optionalArray(value: unknown, key: string, service: GoogleWorkspaceService): unknown[] {
  if (value === null || typeof value !== "object") return [];
  const field = ownField(value, key);
  if (field === undefined) return [];
  if (!Array.isArray(field)) throw new GoogleWorkspaceError(service, 200, "invalid_response");
  return field as unknown[];
}

/** A list field that may be absent (Google leaves out an empty list) but, when present, is an array. */
function arrayField(value: unknown, key: string, service: GoogleWorkspaceService): unknown[] {
  return optionalArray(value, key, service);
}

function idOf(value: unknown, key: string, service: GoogleWorkspaceService): string {
  const id = stringField(value, key);
  if (id === undefined || !regExpTest(ID_PATTERN, id)) throw new GoogleWorkspaceError(service, 200, "invalid_response");
  return id;
}

/** Lower-cased header name → first value, from a Gmail message part's `headers`. */
function headerMap(payload: unknown): Map<string, string> {
  const map = new Map<string, string>();
  for (const header of optionalArray(payload, "headers", "gmail")) {
    const name = stringField(header, "name");
    const value = stringField(header, "value");
    if (name !== undefined && value !== undefined && !map.has(name.toLowerCase())) map.set(name.toLowerCase(), value);
  }
  return map;
}

/**
 * Finds the first text/plain body that is not an attachment, and lists attachments, depth-first in part order. It does
 * not descend into an attachment or a forwarded message (message/rfc822).
 */
function walkParts(part: unknown, found: { text: string | undefined; attachments: JsonObject[] }, depth: number): void {
  if (part === undefined || depth > 20) return;
  const mimeType = stringField(part, "mimeType") ?? "";
  const filename = stringField(part, "filename") ?? "";
  const body = objectField(part, "body");
  if (filename.length > 0 || mimeType === "message/rfc822") {
    // An attachment or a forwarded message: list it, and never read its text as this message's body.
    found.attachments.push(compact({ filename, mimeType, size: numberField(body, "size") }));
    return;
  } else if (mimeType === "text/plain" && found.text === undefined) {
    const data = stringField(body, "data");
    if (data !== undefined) found.text = decodeBody(Buffer.from(data, "base64url"), headerMap(part).get("content-type"));
  }
  for (const child of optionalArray(part, "parts", "gmail")) walkParts(child, found, depth + 1);
}

/** A body part's bytes as text in the charset its Content-Type names; UTF-8 when it names none or an unknown one. */
function decodeBody(bytes: Uint8Array, contentType: string | undefined, stream = false): string {
  const charset = contentType === undefined ? undefined : regExpExec(CHARSET, contentType)?.[1];
  if (charset !== undefined) {
    try {
      return new TextDecoder(charset).decode(bytes, { stream });
    } catch {
      // An unknown label: fall through to UTF-8.
    }
  }
  return new TextDecoder().decode(bytes, { stream });
}

function fileSummary(file: unknown): JsonObject {
  const size = stringField(file, "size");
  return compact({
    fileId: stringField(file, "id"),
    name: stringField(file, "name"),
    mimeType: stringField(file, "mimeType"),
    modifiedTime: stringField(file, "modifiedTime"),
    size: size !== undefined && regExpTest(DECIMAL, size) ? Number(size) : undefined,
    webViewLink: stringField(file, "webViewLink")
  });
}

function cellValue(cell: unknown): JsonValue {
  return typeof cell === "string" || typeof cell === "boolean" || (typeof cell === "number" && Number.isFinite(cell)) ? cell : null;
}

function textResult(result: JsonObject, truncated: boolean): JsonObject {
  if (truncated) result.truncated = true;
  return result;
}

/** A copy of `value` without its `undefined` fields, so results stay valid compact JSON. */
function compact(value: Record<string, JsonValue | undefined>): JsonObject {
  const out: JsonObject = {};
  for (const [key, field] of Object.entries(value)) if (field !== undefined) out[key] = field;
  return out;
}
import { textStart } from "../society-text-cut.js";
