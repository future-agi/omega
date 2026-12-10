/**
 * Document loaders over the native SaaS connectors: GitHub files, Notion pages, Google Drive files and Microsoft 365
 * (OneDrive and SharePoint) files, each returned as {@link LoadedDocument}s.
 *
 * Each loader builds the connector's own read tools from the caller's connection options and maps their JSON to
 * documents. It copies no HTTP or authentication code, and builds no write tool, so there is no approval surface.
 * Options are read as the caller's own data: a field inherited from a prototype is not an option. Errors carry a code,
 * the loader's name and an item index only, and no token, URL, document text or file name. A read that fails for one
 * item alone (HTTP 403, 404 or 410, a type the connector refuses, an export over Drive's size limit) skips that item
 * with reason `unreadable` or `unsupported_type`; listing, search and sign-in failures end the load.
 */

import type { LoadedDocument } from "./document-loaders.js";
import { GitHubApiError, createGitHubTools, type GitHubToolsOptions } from "./connectors/github.js";
import { GoogleWorkspaceError, createGoogleWorkspaceTools, type GoogleWorkspaceToolsOptions } from "./connectors/google-workspace.js";
import { Microsoft365Error, createMicrosoft365Tools, type Microsoft365ToolsOptions } from "./connectors/microsoft-365.js";
import { NotionApiError, createNotionTools, type NotionToolsOptions } from "./connectors/notion.js";
import { ownCopy, ownField } from "./own-fields.js";
import type { ToolDefinition, ToolExecutionContext } from "./types.js";

/** Why a loader gave up. */
export type SaasDocumentLoaderErrorCode = "invalid_option" | "aborted" | "max_requests" | "request_failed";

/** A loader failure: its code, the loader that raised it and, for a list of ids, the position of the item it failed on. */
export class SaasDocumentLoaderError extends Error {
  /** What went wrong. */
  readonly code: SaasDocumentLoaderErrorCode;
  /** `github`, `notion`, `google_drive` or `microsoft_365`. */
  readonly loader: string;
  /** The zero-based position in the caller's id list, when the failure belongs to one item. */
  readonly index?: number;

  /** Builds the error; the message names only the loader and the code. */
  constructor(loader: string, code: SaasDocumentLoaderErrorCode, index?: number) {
    super(`${loader} document loader failed: ${code}.`);
    this.name = "SaasDocumentLoaderError";
    this.code = code;
    this.loader = loader;
    if (index !== undefined) this.index = index;
  }
}

/** A file a loader did not turn into a document. */
export interface SaasDocumentSkip {
  readonly id: string;
  readonly reason: "binary" | "no_text" | "unsupported_type" | "filtered" | "unreadable";
}

/** Options every loader takes. */
export interface SaasLoaderCommonOptions {
  /** The most documents to return, 1 to 1000. Default 100. */
  readonly maxFiles?: number;
  /** The most connector calls one load makes, 1 to 5000. Default 500. Reaching it throws `max_requests`. */
  readonly maxRequests?: number;
  /** Stops the load with a `SaasDocumentLoaderError` of code `aborted`, between requests or during one. */
  readonly signal?: AbortSignal;
  /** Called for each file that is left out, with the file's id and why. */
  readonly onSkip?: (skip: SaasDocumentSkip) => void;
}

/** Options for {@link loadGitHubFiles}. */
export interface GitHubLoaderOptions extends GitHubToolsOptions, SaasLoaderCommonOptions {
  /** The repository owner. */
  readonly owner: string;
  /** The repository name. */
  readonly repo: string;
  /** A branch, tag or commit. Default the repository's default branch. */
  readonly ref?: string;
  /** The directory (or one file) to load. Default the repository root. */
  readonly path?: string;
  /** Descend into subdirectories. Default `true`. */
  readonly recursive?: boolean;
  /** Keep only files ending in one of these (each 1 to 16 characters starting with `.`, compared without case); 1 to 50 entries. */
  readonly extensions?: readonly string[];
}

/** Options for {@link loadNotionPages}. Give exactly one of `dataSourceId` and `pageIds`. */
export interface NotionLoaderOptions extends NotionToolsOptions, SaasLoaderCommonOptions {
  /** Load every row of this data source. */
  readonly dataSourceId?: string;
  /** Load these pages, 1 to 1000. */
  readonly pageIds?: readonly string[];
  /** Put the page's properties in `metadata.properties`. Default `true`. */
  readonly includeProperties?: boolean;
}

/** Options for {@link loadGoogleDriveFiles}. Give exactly one of `folderId`, `fileIds` and `query`. */
export interface GoogleDriveLoaderOptions extends GoogleWorkspaceToolsOptions, SaasLoaderCommonOptions {
  /** Load the files of this folder (1 to 256 of letters, digits, `_` and `-`). */
  readonly folderId?: string;
  /** Load these files, 1 to 1000. */
  readonly fileIds?: readonly string[];
  /** Load the files a Drive search (the `files.list` `q` syntax, 1 to 2048 characters) finds. */
  readonly query?: string;
  /** With `folderId`, descend into subfolders. Default `true`. */
  readonly recursive?: boolean;
}

/** Options for {@link loadMicrosoft365Files}. Give exactly one of `itemIds` and `query`. `driveId` (inherited from the connector) selects a SharePoint library. */
export interface Microsoft365LoaderOptions extends Microsoft365ToolsOptions, SaasLoaderCommonOptions {
  /** Load these drive items, 1 to 1000. This is the bulk path. */
  readonly itemIds?: readonly string[];
  /** Load the files a drive search finds; the search returns at most 25. */
  readonly query?: string;
}

type Loader = "github" | "notion" | "google_drive" | "microsoft_365";
type Fields = Record<string, unknown>;

const MAX_FILES_DEFAULT = 100, MAX_FILES_LIMIT = 1000, MAX_REQUESTS_DEFAULT = 500, MAX_REQUESTS_LIMIT = 5000, MAX_IDS = 1000;

function invalid(loader: Loader): never {
  throw new SaasDocumentLoaderError(loader, "invalid_option");
}

/** The caller's options as own data only, in an object with no prototype, so an inherited field reads as absent. */
function ownOptions(loader: Loader, options: unknown): Fields {
  if (options === null || typeof options !== "object" || Array.isArray(options)) return invalid(loader);
  return ownCopy(options as object) as Fields;
}

function intOption(loader: Loader, options: Fields, key: string, fallback: number, max: number): number {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) return invalid(loader);
  return value;
}
const LOADER_FUNCTION: Readonly<Record<Loader, string>> = {
  github: "loadGitHubFiles", notion: "loadNotionPages", google_drive: "loadGoogleDriveFiles", microsoft_365: "loadMicrosoft365Files"
};
function boolOption(loader: Loader, options: Fields, key: string, fallback: boolean): boolean {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${LOADER_FUNCTION[loader]}: ${key} must be true or false.`);
  return value;
}
function stringOption(loader: Loader, options: Fields, key: string, max: number, allowEmpty = false): string | undefined {
  const value = options[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || (!allowEmpty && value.length === 0)) return invalid(loader);
  return value;
}
function idList(loader: Loader, options: Fields, key: string): string[] | undefined {
  const value = options[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IDS) return invalid(loader);
  const ids: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const id: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof id !== "string" || id.length < 1 || id.length > 512) return invalid(loader);
    ids.push(id);
  }
  return ids;
}
function exactlyOne(loader: Loader, present: readonly unknown[]): void {
  if (present.filter((value) => value !== undefined).length !== 1) invalid(loader);
}

interface Shared {
  readonly maxFiles: number;
  readonly maxRequests: number;
  readonly signal: AbortSignal | undefined;
  readonly onSkip: ((skip: SaasDocumentSkip) => void) | undefined;
}
function sharedOptions(loader: Loader, options: Fields): Shared {
  const signal = options.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid(loader);
  const onSkip = options.onSkip;
  if (onSkip !== undefined && typeof onSkip !== "function") invalid(loader);
  return {
    maxFiles: intOption(loader, options, "maxFiles", MAX_FILES_DEFAULT, MAX_FILES_LIMIT),
    maxRequests: intOption(loader, options, "maxRequests", MAX_REQUESTS_DEFAULT, MAX_REQUESTS_LIMIT),
    signal: signal as AbortSignal | undefined,
    onSkip: onSkip as ((skip: SaasDocumentSkip) => void) | undefined
  };
}

/** One load's connector calls: counted, checked for a stop signal before each, and with failures reduced to typed errors. */
class Run {
  private requests = 0;
  constructor(private readonly loader: Loader, private readonly shared: Shared, private readonly tools: ReadonlyMap<string, ToolDefinition>) {}

  skip(id: string, reason: SaasDocumentSkip["reason"]): void {
    this.shared.onSkip?.({ id, reason });
  }

  async call(name: string, input: Record<string, string | number>, index?: number): Promise<unknown> {
    const { signal } = this.shared;
    if (signal?.aborted === true) throw new SaasDocumentLoaderError(this.loader, "aborted", index);
    if (this.requests >= this.shared.maxRequests) throw new SaasDocumentLoaderError(this.loader, "max_requests", index);
    this.requests += 1;
    const tool = this.tools.get(name);
    if (tool === undefined) throw new SaasDocumentLoaderError(this.loader, "request_failed", index);
    try {
      // The connectors read only `signal` from the execution context.
      return await tool.execute(input, (signal === undefined ? {} : { signal }) as unknown as ToolExecutionContext);
    } catch (error) {
      if (this.shared.signal?.aborted === true) throw new SaasDocumentLoaderError(this.loader, "aborted", index);
      if (typedConnectorError(error)) throw error;
      throw new SaasDocumentLoaderError(this.loader, "request_failed", index);
    }
  }

  /** One item's read. A typed failure that belongs to this item alone is reported through onSkip and gives `undefined`. */
  async item(name: string, input: Record<string, string | number>, id: string, index?: number): Promise<unknown> {
    try {
      return await this.call(name, input, index);
    } catch (error) {
      const reason = itemSkipReason(error);
      if (reason === undefined) throw error;
      this.skip(id, reason);
      return undefined;
    }
  }
}

type ConnectorError = GitHubApiError | NotionApiError | GoogleWorkspaceError | Microsoft365Error;
function typedConnectorError(error: unknown): error is ConnectorError {
  return error instanceof GitHubApiError || error instanceof NotionApiError || error instanceof GoogleWorkspaceError || error instanceof Microsoft365Error;
}

const ITEM_STATUSES = new Set([403, 404, 410]);
/** Forbidden, gone, a type the connector refuses or an export over Drive's limit: the item is skipped, not the load. */
function itemSkipReason(error: unknown): SaasDocumentSkip["reason"] | undefined {
  if (!typedConnectorError(error)) return undefined;
  if (error.code === "unsupported_type") return "unsupported_type";
  return ITEM_STATUSES.has(error.status) || error.code === "exportSizeLimitExceeded" ? "unreadable" : undefined;
}

function pick(tools: readonly ToolDefinition[], names: readonly string[]): ReadonlyMap<string, ToolDefinition> {
  return new Map(tools.filter((tool) => names.includes(tool.name)).map((tool) => [tool.name, tool]));
}

// ---- Result readers ----------------------------------------------------------------------------------------------

function record(value: unknown): Fields | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}
function str(value: unknown, key: string): string | undefined {
  const field = record(value) === undefined ? undefined : ownField(value as object, key);
  return typeof field === "string" ? field : undefined;
}
function num(value: unknown, key: string): number | undefined {
  const field = record(value) === undefined ? undefined : ownField(value as object, key);
  return typeof field === "number" ? field : undefined;
}
function list(value: unknown, key: string): unknown[] {
  const field = record(value) === undefined ? undefined : ownField(value as object, key);
  return Array.isArray(field) ? field : [];
}
function flag(value: unknown, key: string): boolean {
  return record(value) !== undefined && ownField(value as object, key) === true;
}
function drop(fields: Fields): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
function document(pageContent: string, metadata: Fields, truncated: boolean): LoadedDocument {
  return { pageContent, metadata: truncated ? { ...drop(metadata), truncated: true } : drop(metadata) };
}

// ---- GitHub ------------------------------------------------------------------------------------------------------

function extensionList(options: Fields): string[] | undefined {
  const value = options.extensions;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) return invalid("github");
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof entry !== "string" || entry.length < 2 || entry.length > 16 || !entry.startsWith(".")) return invalid("github");
    out.push(entry.toLowerCase());
  }
  return out;
}

/**
 * Loads the text files of a GitHub repository (or one directory of it), walking directories breadth-first. Binary files
 * and files whose content GitHub does not send are skipped. Metadata: `loader`, `source`, `repository`, `path`, `ref`,
 * `sha`, `size` and `truncated`. The connector's own bounds (`maxFileBytes`, `baseUrl`, `token`) apply.
 *
 * @throws SaasDocumentLoaderError `invalid_option`, `aborted`, `max_requests` or `request_failed`; a connector's typed error passes through unless it belongs to one item, which is skipped as `unreadable`; a boolean option that is not `true` or `false` throws a `TypeError`.
 */
export async function loadGitHubFiles(options: GitHubLoaderOptions): Promise<LoadedDocument[]> {
  const o = ownOptions("github", options);
  const owner = stringOption("github", o, "owner", 200), repo = stringOption("github", o, "repo", 200);
  if (owner === undefined || repo === undefined) return invalid("github");
  const ref = stringOption("github", o, "ref", 512), root = stringOption("github", o, "path", 1024, true) ?? "";
  const recursive = boolOption("github", o, "recursive", true), extensions = extensionList(o), shared = sharedOptions("github", o);
  const factory = { ...o };
  const run = new Run("github", shared, pick(createGitHubTools(factory as GitHubToolsOptions), ["github_get_file"]));
  const hosted = ownField(o, "baseUrl") === undefined;
  const encoded = (value: string) => value.split("/").map(encodeURIComponent).join("/");
  const source = (path: string) => hosted ? `https://github.com/${encoded(owner)}/${encoded(repo)}/blob/${encoded(ref ?? "HEAD")}/${encoded(path)}` : `${owner}/${repo}/${path}`;
  const documents: LoadedDocument[] = [];
  const fetchFile = async (path: string, first?: unknown): Promise<void> => {
    const result = first ?? await run.item("github_get_file", { owner, repo, path, ...(ref === undefined ? {} : { ref }) }, path);
    if (result === undefined) return;
    if (flag(result, "binary")) return run.skip(path, "binary");
    const content = str(result, "content");
    if (content === undefined) return run.skip(path, "no_text");
    documents.push(document(content, {
      loader: "github", source: source(path), repository: `${owner}/${repo}`, path, ref, sha: str(result, "sha"), size: num(result, "size")
    }, flag(result, "truncated")));
  };
  const queue = [root];
  for (let next = 0; next < queue.length && documents.length < shared.maxFiles; next += 1) {
    const result = await run.call("github_get_file", { owner, repo, path: queue[next]!, ...(ref === undefined ? {} : { ref }) });
    if (str(result, "type") === "file") {
      await fetchFile(str(result, "path") ?? queue[next]!, result);
      continue;
    }
    for (const entry of list(result, "entries")) {
      if (documents.length >= shared.maxFiles) break;
      const path = str(entry, "path"), type = str(entry, "type");
      if (path === undefined) continue;
      if (type === "dir") {
        if (recursive) queue.push(path);
      } else if (type !== "file") {
        run.skip(path, "unsupported_type");
      } else if (extensions !== undefined && !extensions.some((extension) => path.toLowerCase().endsWith(extension))) {
        run.skip(path, "filtered");
      } else {
        await fetchFile(path);
      }
    }
  }
  return documents;
}

// ---- Notion ------------------------------------------------------------------------------------------------------

/**
 * Loads Notion pages: every row of a data source (following its cursors, 100 rows a call) or a list of page ids. The
 * document text is the page's content as plain text. Metadata: `loader`, `source` (the page URL), `pageId`, `title`,
 * `lastEditedTime`, `properties` (one nested object, unless `includeProperties` is `false`) and `truncated`.
 *
 * @throws SaasDocumentLoaderError `invalid_option`, `aborted`, `max_requests` or `request_failed`; a `NotionApiError` passes through unless it belongs to one item, which is skipped as `unreadable`; a boolean option that is not `true` or `false` throws a `TypeError`.
 */
export async function loadNotionPages(options: NotionLoaderOptions): Promise<LoadedDocument[]> {
  const o = ownOptions("notion", options);
  const dataSourceId = stringOption("notion", o, "dataSourceId", 128), pageIds = idList("notion", o, "pageIds");
  exactlyOne("notion", [dataSourceId, pageIds]);
  const includeProperties = boolOption("notion", o, "includeProperties", true), shared = sharedOptions("notion", o);
  const run = new Run("notion", shared, pick(createNotionTools({ ...o } as NotionToolsOptions), ["notion_query_database", "notion_get_page"]));
  const documents: LoadedDocument[] = [];
  const load = async (pageId: string, index?: number): Promise<void> => {
    const page = await run.item("notion_get_page", { page_id: pageId }, pageId, index);
    if (page === undefined) return;
    const text = str(page, "text");
    if (text === undefined || text.trim() === "") return run.skip(pageId, "no_text");
    documents.push(document(text, {
      loader: "notion", source: str(page, "url"), pageId: str(page, "id") ?? pageId, title: str(page, "title"), lastEditedTime: str(page, "last_edited_time"),
      properties: includeProperties ? record(record(page) === undefined ? undefined : ownField(page as object, "properties")) : undefined
    }, flag(page, "truncated")));
  };
  if (pageIds !== undefined) {
    for (let index = 0; index < pageIds.length && documents.length < shared.maxFiles; index += 1) await load(pageIds[index]!, index);
    return documents;
  }
  let cursor: string | undefined;
  do {
    const result = await run.call("notion_query_database", { data_source_id: dataSourceId!, page_size: 100, ...(cursor === undefined ? {} : { start_cursor: cursor }) });
    for (const row of list(result, "results")) {
      if (documents.length >= shared.maxFiles) return documents;
      const id = str(row, "id");
      if (id !== undefined) await load(id);
    }
    cursor = flag(result, "has_more") ? str(result, "next_cursor") : undefined;
  } while (cursor !== undefined && documents.length < shared.maxFiles);
  return documents;
}

// ---- Google Drive ------------------------------------------------------------------------------------------------

const DRIVE_FOLDER = "application/vnd.google-apps.folder";
const DRIVE_TEXT_EXPORT = new Set(["application/vnd.google-apps.document", "application/vnd.google-apps.presentation"]);
const DRIVE_CSV_EXPORT = "application/vnd.google-apps.spreadsheet";
const DRIVE_PLAIN_APPLICATION = new Set([
  "application/json", "application/xml", "application/csv", "application/x-yaml", "application/yaml", "application/javascript", "application/x-sh", "application/sql", "application/x-ndjson"
]);
/** The text types `drive_download_file` reads: `text/...`, the listed application types and `+json` / `+xml` suffixes. */
function driveTextType(mimeType: string): boolean {
  return mimeType.startsWith("text/") || DRIVE_PLAIN_APPLICATION.has(mimeType)
    || (mimeType.startsWith("application/") && (mimeType.endsWith("+json") || mimeType.endsWith("+xml")));
}

/** A Drive id or folder id is 1 to 256 of A-Z a-z 0-9 _ -, checked by a loop before it goes into a query. */
function safeDriveId(value: string): boolean {
  if (value.length < 1 || value.length > 256) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45)) return false;
  }
  return true;
}

/**
 * Loads Google Drive files from a folder (descending into subfolders unless `recursive` is `false`), from a list of file
 * ids or from a Drive search. Docs and Slides are exported as text, Sheets as CSV, text files are downloaded; any other
 * file is skipped. Metadata: `loader`, `source` (the web link), `fileId`, `name`, `mimeType`, `modifiedTime`, `truncated`.
 * Only the connector's read tools are built, whatever the options say.
 *
 * @throws SaasDocumentLoaderError `invalid_option`, `aborted`, `max_requests` or `request_failed`; a `GoogleWorkspaceError` passes through unless it belongs to one item, which is skipped as `unreadable`; a boolean option that is not `true` or `false` throws a `TypeError`.
 */
export async function loadGoogleDriveFiles(options: GoogleDriveLoaderOptions): Promise<LoadedDocument[]> {
  const o = ownOptions("google_drive", options);
  const folderId = stringOption("google_drive", o, "folderId", 256), fileIds = idList("google_drive", o, "fileIds"), query = stringOption("google_drive", o, "query", 2048);
  exactlyOne("google_drive", [folderId, fileIds, query]);
  if (folderId !== undefined && !safeDriveId(folderId)) invalid("google_drive");
  if (fileIds !== undefined && !fileIds.every(safeDriveId)) invalid("google_drive");
  const recursive = boolOption("google_drive", o, "recursive", true), shared = sharedOptions("google_drive", o);
  const names = ["drive_search_files", "drive_get_file", "drive_export_file", "drive_download_file"] as const;
  const tools = createGoogleWorkspaceTools({ ...o, tools: names, allowSend: false } as unknown as GoogleWorkspaceToolsOptions);
  const run = new Run("google_drive", shared, pick(tools, names));
  const documents: LoadedDocument[] = [];
  const read = async (file: unknown, index?: number): Promise<void> => {
    const id = str(file, "fileId"), mimeType = str(file, "mimeType") ?? "";
    if (id === undefined) return;
    if (!safeDriveId(id)) return run.skip(id, "unsupported_type");
    let result: unknown;
    if (DRIVE_TEXT_EXPORT.has(mimeType)) result = await run.item("drive_export_file", { fileId: id, mimeType: "text/plain" }, id, index);
    else if (mimeType === DRIVE_CSV_EXPORT) result = await run.item("drive_export_file", { fileId: id, mimeType: "text/csv" }, id, index);
    else if (driveTextType(mimeType)) result = await run.item("drive_download_file", { fileId: id }, id, index);
    else return run.skip(id, "unsupported_type");
    if (result === undefined) return;
    const text = str(result, "text");
    if (text === undefined || text === "") return run.skip(id, "no_text");
    documents.push(document(text, {
      loader: "google_drive", source: str(file, "webViewLink"), fileId: id, name: str(file, "name"), mimeType, modifiedTime: str(file, "modifiedTime")
    }, flag(result, "truncated")));
  };
  const search = async (q: string, descend: boolean, queue: string[]): Promise<void> => {
    let pageToken: string | undefined;
    do {
      const page = await run.call("drive_search_files", { query: q, maxResults: 100, ...(pageToken === undefined ? {} : { pageToken }) });
      for (const file of list(page, "files")) {
        if (documents.length >= shared.maxFiles) return;
        if (str(file, "mimeType") === DRIVE_FOLDER) {
          const id = str(file, "fileId");
          if (descend && id !== undefined && safeDriveId(id)) {
            if (!queue.includes(id)) queue.push(id);
          } else if (id !== undefined) run.skip(id, "unsupported_type");
        } else {
          await read(file);
        }
      }
      pageToken = str(page, "nextPageToken");
    } while (pageToken !== undefined && documents.length < shared.maxFiles);
  };
  if (fileIds !== undefined) {
    for (let index = 0; index < fileIds.length && documents.length < shared.maxFiles; index += 1) {
      const file = await run.item("drive_get_file", { fileId: fileIds[index]! }, fileIds[index]!, index);
      if (file === undefined) continue;
      if (str(file, "mimeType") === DRIVE_FOLDER) run.skip(fileIds[index]!, "unsupported_type");
      else await read(file, index);
    }
  } else if (query !== undefined) {
    await search(query, false, []);
  } else {
    const folders = [folderId!];
    for (let next = 0; next < folders.length && documents.length < shared.maxFiles; next += 1) {
      await search(`'${folders[next]}' in parents and trashed = false`, recursive, folders);
    }
  }
  return documents;
}

// ---- Microsoft 365 -----------------------------------------------------------------------------------------------

/**
 * Loads OneDrive or SharePoint files by item id (the bulk path, 1 to 1000) or from a drive search (at most 25 hits).
 * Set `driveId` to read a SharePoint document library. Folders and items without text are skipped. Metadata: `loader`,
 * `source` (the web URL), `itemId`, `name`, `mimeType`, `lastModifiedDateTime`, `driveId` and `truncated`.
 *
 * @throws SaasDocumentLoaderError `invalid_option`, `aborted`, `max_requests` or `request_failed`; a `Microsoft365Error` passes through unless it belongs to one item, which is skipped as `unreadable`.
 */
export async function loadMicrosoft365Files(options: Microsoft365LoaderOptions): Promise<LoadedDocument[]> {
  const o = ownOptions("microsoft_365", options);
  const itemIds = idList("microsoft_365", o, "itemIds"), query = stringOption("microsoft_365", o, "query", 512);
  exactlyOne("microsoft_365", [itemIds, query]);
  const shared = sharedOptions("microsoft_365", o);
  const names = ["onedrive_search_files", "onedrive_get_file_text"] as const;
  const tools = createMicrosoft365Tools({ ...o, tools: names, allowSend: false } as unknown as Microsoft365ToolsOptions);
  const run = new Run("microsoft_365", shared, pick(tools, names));
  const driveId = typeof o.driveId === "string" ? o.driveId : undefined;
  const documents: LoadedDocument[] = [];
  const load = async (itemId: string, index?: number): Promise<void> => {
    const item = await run.item("onedrive_get_file_text", { itemId }, itemId, index);
    if (item === undefined) return;
    if (str(item, "kind") === "folder") return run.skip(itemId, "unsupported_type");
    const text = str(item, "text");
    if (!flag(item, "textIncluded") || text === undefined) return run.skip(itemId, "no_text");
    documents.push(document(text, {
      loader: "microsoft_365", source: str(item, "webUrl"), itemId: str(item, "itemId") ?? itemId, name: str(item, "name"), mimeType: str(item, "mimeType"),
      lastModifiedDateTime: str(item, "lastModifiedDateTime"), driveId
    }, flag(item, "truncated")));
  };
  if (itemIds !== undefined) {
    for (let index = 0; index < itemIds.length && documents.length < shared.maxFiles; index += 1) await load(itemIds[index]!, index);
    return documents;
  }
  const found = await run.call("onedrive_search_files", { query: query!, maxResults: 25 });
  for (const entry of list(found, "files")) {
    if (documents.length >= shared.maxFiles) break;
    const id = str(entry, "itemId");
    if (id === undefined) continue;
    if (str(entry, "kind") === "folder") run.skip(id, "unsupported_type");
    else await load(id);
  }
  return documents;
}
