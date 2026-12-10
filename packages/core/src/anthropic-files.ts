/**
 * anthropic-files.ts — a client for Anthropic's Files API (`/v1/files`): upload a file once, then refer to it by
 * id in a message with a content part's `providerFileId`.
 *
 * The Files API is out of beta and takes no beta header; a `files-api-2025-04-14` value in the provider's
 * `betas` or `defaultHeaders` is dropped from these calls so every answer has the stable shape (a list answers
 * `{ data, next_page }` and pages by `page`). Source: https://platform.claude.com/docs/en/build-with-claude/files
 */
import type { AnthropicMessagesProvider } from "./models.js";
import type { ModelCall } from "./model-call-deadline.js";

/** The Files API beta value; the stable API takes none. */
const FILES_BETA = "files-api-2025-04-14";
/** The most file ids one `list` call can look up (`ids[]`). */
const MAX_LOOKUP_IDS = 100;
/** The largest file the API accepts. */
const MAX_FILE_BYTES = 500 * 1024 * 1024;

/** What an `AnthropicMessagesProvider` gives the client; use {@link createAnthropicFiles} instead of building one. */
export interface AnthropicFilesTransport {
  readonly providerId: string;
  readonly baseUrl: string;
  /** The `fetch` and signal for one call, bound to the provider's deadlines. */
  readonly call: (signal: AbortSignal | undefined) => ModelCall;
  /** The credential headers for one call, and the token they carry. */
  readonly headers: () => Promise<{ readonly headers: Record<string, string>; readonly token: string }>;
  /** Whether the provider can rotate a credential after a 401. */
  readonly canRotate: boolean;
  /** Rotates the credential that `failedToken` named. */
  readonly rotate: (failedToken: string) => Promise<void>;
}

/** A file in the Files API. */
export interface AnthropicFile {
  /** The id to give a content part as `providerFileId`. */
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** An RFC 3339 timestamp. */
  readonly createdAt: string;
  /** True only for a file a skill or the code execution tool created; an uploaded file is not downloadable. */
  readonly downloadable: boolean;
  /** An RFC 3339 timestamp, or `null` for a file that does not expire. */
  readonly expiresAt: string | null;
}

/** One page of {@link AnthropicFiles.list}, newest first. */
export interface AnthropicFilePage {
  readonly files: readonly AnthropicFile[];
  /** Pass it back as `page` for the next page; absent on the last page. */
  readonly nextPage?: string;
}

/** The bytes of a downloaded file. */
export interface AnthropicFileContent {
  readonly data: Uint8Array;
  /** The answer's `content-type`, when it has one. */
  readonly contentType?: string;
}

/** A call to the Files API that failed. The message holds the operation, status and API error type, no request or response text. */
export class AnthropicFilesError extends Error {
  constructor(
    readonly providerId: string,
    readonly operation: string,
    /** The HTTP status, or 0 when no request was sent. */
    readonly status: number,
    /** The API's error type, such as `not_found_error`. */
    readonly errorType?: string
  ) {
    super(
      status === 0
        ? `Model provider ${providerId} Files API ${operation} refused.`
        : `Model provider ${providerId} Files API ${operation} failed: ${status}${errorType !== undefined ? ` ${errorType}` : ""}`
    );
    this.name = "AnthropicFilesError";
  }
}

/** Options every {@link AnthropicFiles} call takes. */
export interface AnthropicFilesCallOptions {
  /** Aborts the call. */
  readonly signal?: AbortSignal;
}

/** Options for {@link AnthropicFiles.upload}: give `data` or `stream`. */
export interface AnthropicFileUpload extends AnthropicFilesCallOptions {
  /** The file's bytes. */
  readonly data?: Uint8Array | ArrayBuffer | Blob;
  /** The file's bytes as a stream; the client reads it fully before sending so a rotated credential can resend it. */
  readonly stream?: ReadableStream<Uint8Array>;
  readonly filename: string;
  /** The file's media type, such as `application/pdf`; the API detects one when it is absent. */
  readonly mimeType?: string;
  /** Seconds until the file expires, from 3,600 (1 hour) to 7,776,000 (90 days). */
  readonly expiresInSeconds?: number;
}

/** Options for {@link AnthropicFiles.list}. */
export interface AnthropicFileListOptions extends AnthropicFilesCallOptions {
  /** Files per page: 1 to 1,000 (20 when absent). Not valid with `ids`. */
  readonly limit?: number;
  /** The `nextPage` of the previous page. Not valid with `ids`. */
  readonly page?: string;
  /** Up to 100 file ids to look up in one call; an id that is not in the workspace is left out of the answer. */
  readonly ids?: readonly string[];
}

/** Calls the Files API with an `AnthropicMessagesProvider`'s base URL, credential, headers and deadlines. */
export class AnthropicFiles {
  constructor(private readonly transport: AnthropicFilesTransport) {}

  /** Uploads a file (`POST /v1/files`, multipart) and returns it. */
  async upload(input: AnthropicFileUpload): Promise<AnthropicFile> {
    if ((input.data === undefined) === (input.stream === undefined)) {
      throw new TypeError("AnthropicFiles.upload needs exactly one of data or stream.");
    }
    if (typeof input.filename !== "string" || input.filename === "") throw new TypeError("AnthropicFiles.upload needs a filename.");
    if (input.expiresInSeconds !== undefined && (!Number.isSafeInteger(input.expiresInSeconds) || input.expiresInSeconds < 3_600 || input.expiresInSeconds > 7_776_000)) {
      throw new RangeError("AnthropicFiles.upload expiresInSeconds must be a whole number from 3600 to 7776000.");
    }
    const blob = await toBlob(input, this.transport.providerId);
    const send = (): FormData => {
      const form = new FormData();
      form.append("file", input.mimeType !== undefined ? new Blob([blob], { type: input.mimeType }) : blob, input.filename);
      if (input.expiresInSeconds !== undefined) form.append("expires_in_seconds", String(input.expiresInSeconds));
      return form;
    };
    const response = await this.request("upload", "POST", "/v1/files", input.signal, send);
    return parseFile(this.transport.providerId, "upload", await readJson(response, this.transport.providerId, "upload"));
  }

  /** Lists files, newest first (`GET /v1/files`). */
  async list(options: AnthropicFileListOptions = {}): Promise<AnthropicFilePage> {
    const query = new URLSearchParams();
    if (options.ids !== undefined) {
      if (options.limit !== undefined || options.page !== undefined) throw new TypeError("AnthropicFiles.list takes ids or limit and page, not both.");
      if (options.ids.length > MAX_LOOKUP_IDS) throw new RangeError(`AnthropicFiles.list looks up at most ${MAX_LOOKUP_IDS} ids at once.`);
      for (const id of options.ids) query.append("ids[]", fileIdOf(id));
    }
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1_000) throw new RangeError("AnthropicFiles.list limit must be a whole number from 1 to 1000.");
      query.set("limit", String(options.limit));
    }
    if (options.page !== undefined) query.set("page", options.page);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    const response = await this.request("list", "GET", `/v1/files${suffix}`, options.signal);
    const body = await readJson(response, this.transport.providerId, "list");
    const data = isRecord(body) ? body.data : undefined;
    if (!Array.isArray(data)) throw malformed(this.transport.providerId, "list");
    const next = (body as Record<string, unknown>).next_page;
    return {
      files: data.map((entry) => parseFile(this.transport.providerId, "list", entry)),
      ...(typeof next === "string" && next !== "" ? { nextPage: next } : {})
    };
  }

  /** Reads a file's metadata (`GET /v1/files/{id}`). */
  async get(fileId: string, options: AnthropicFilesCallOptions = {}): Promise<AnthropicFile> {
    const response = await this.request("get", "GET", `/v1/files/${fileIdOf(fileId)}`, options.signal);
    return parseFile(this.transport.providerId, "get", await readJson(response, this.transport.providerId, "get"));
  }

  /** Deletes a file (`DELETE /v1/files/{id}`). */
  async delete(fileId: string, options: AnthropicFilesCallOptions = {}): Promise<void> {
    const response = await this.request("delete", "DELETE", `/v1/files/${fileIdOf(fileId)}`, options.signal);
    await response.arrayBuffer().catch(() => undefined);
  }

  /**
   * Downloads a file's bytes (`GET /v1/files/{id}/content`). Only a file the API marks `downloadable` (one a skill or
   * the code execution tool created) can be downloaded: give the file from `get` or `list` to skip the lookup, or an
   * id to look it up first. A file that is not downloadable is refused with an `AnthropicFilesError` of status 0.
   */
  async download(file: string | AnthropicFile, options: AnthropicFilesCallOptions = {}): Promise<AnthropicFileContent> {
    const meta = typeof file === "string" ? await this.get(file, options) : file;
    if (!meta.downloadable) throw new AnthropicFilesError(this.transport.providerId, "download", 0);
    const response = await this.request("download", "GET", `/v1/files/${fileIdOf(meta.id)}/content`, options.signal);
    const contentType = response.headers.get("content-type") ?? undefined;
    return { data: new Uint8Array(await response.arrayBuffer()), ...(contentType !== undefined ? { contentType } : {}) };
  }

  /** One call with the rotate-once-on-401 rule; the body is rebuilt for the retry. */
  private async request(
    operation: string,
    method: string,
    path: string,
    signal: AbortSignal | undefined,
    body?: () => FormData
  ): Promise<Response> {
    const call = this.transport.call(signal);
    let attempt = 0;
    while (true) {
      const { headers, token } = await this.transport.headers();
      const response = await call.fetch(`${this.transport.baseUrl}${path}`, {
        method,
        headers: withoutFilesBeta(headers),
        ...(body !== undefined ? { body: body() } : {}),
        ...(call.signal !== undefined ? { signal: call.signal } : {})
      });
      if (response.ok) return response;
      if (response.status === 401 && attempt === 0 && this.transport.canRotate) {
        attempt += 1;
        await response.arrayBuffer().catch(() => undefined);
        await this.transport.rotate(token);
        continue;
      }
      throw new AnthropicFilesError(this.transport.providerId, operation, response.status, await errorTypeOf(response));
    }
  }
}

/**
 * A Files client for an `AnthropicMessagesProvider`: same base URL (Anthropic's API or a pass-through gateway),
 * credential, headers, 401 rotation and deadlines. Throws for a provider with no Files API (Claude on Vertex AI).
 */
export function createAnthropicFiles(provider: AnthropicMessagesProvider): AnthropicFiles {
  return new AnthropicFiles(provider.filesTransport());
}

function fileIdOf(fileId: string): string {
  if (typeof fileId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(fileId)) throw new TypeError("A file id holds letters, digits, underscores and hyphens only.");
  return fileId;
}

/** The headers without a `files-api-2025-04-14` beta value; an `anthropic-beta` left empty is dropped. */
function withoutFilesBeta(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "anthropic-beta") {
      out[name] = value;
      continue;
    }
    const kept = value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "" && entry !== FILES_BETA);
    if (kept.length > 0) out[name] = kept.join(",");
  }
  return out;
}

async function toBlob(input: AnthropicFileUpload, providerId: string): Promise<Blob> {
  let blob: Blob;
  if (input.data !== undefined) {
    blob = input.data instanceof Blob ? input.data : new Blob([input.data as BlobPart]);
  } else {
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = input.stream!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_FILE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new AnthropicFilesError(providerId, "upload", 0);
      }
      parts.push(value);
    }
    blob = new Blob(parts as BlobPart[]);
  }
  if (blob.size > MAX_FILE_BYTES) throw new AnthropicFilesError(providerId, "upload", 0);
  return blob;
}

async function errorTypeOf(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = JSON.parse(await response.text());
    const type = isRecord(body) && isRecord(body.error) ? body.error.type : undefined;
    // Only a plain identifier: an error body can echo request text.
    return typeof type === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(type) ? type : undefined;
  } catch {
    return undefined;
  }
}

async function readJson(response: Response, providerId: string, operation: string): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown;
  } catch {
    throw malformed(providerId, operation);
  }
}

function malformed(providerId: string, operation: string): AnthropicFilesError {
  return new AnthropicFilesError(providerId, operation, 200, "malformed_response");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFile(providerId: string, operation: string, raw: unknown): AnthropicFile {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.filename !== "string" || typeof raw.mime_type !== "string" ||
    typeof raw.size_bytes !== "number" || typeof raw.created_at !== "string") {
    throw malformed(providerId, operation);
  }
  return {
    id: raw.id,
    filename: raw.filename,
    mimeType: raw.mime_type,
    sizeBytes: raw.size_bytes,
    createdAt: raw.created_at,
    downloadable: raw.downloadable === true,
    expiresAt: typeof raw.expires_at === "string" ? raw.expires_at : null
  };
}
