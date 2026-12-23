/**
 * browser-upload-attachments.ts — the chat host's answer to the browser provider's `resolveUploadAttachment`.
 *
 * The browser's `browser_upload_file` tool takes an `attachmentId`, never a local path. This store is where the
 * chat session records the files the user attached (the `@image.png` refs of a turn): each gets an opaque,
 * unguessable id that the model sees, and the browser provider resolves that id back to `{ name, mimeType, bytes }`.
 *
 * The checks the provider documents for a host resolver are made here:
 *   • ownership: only an id this store issued resolves. One store belongs to one chat session (the tool runtime
 *     makes it), so an id from another session, or an invented one, is refused.
 *   • session binding: the store remembers the browser session it was made for (`undefined` for the cli, which
 *     binds none) and refuses a request from any other session.
 *   • bounded reads: the bytes are held in memory, copied in and out, at most 10 MiB per file (the provider's cap)
 *     and at most {@link CHAT_UPLOAD_ATTACHMENT_MAX_COUNT} files (the oldest is dropped first).
 * `name` is a base file name only; the attached file's directory never leaves the store.
 *
 * When `persistenceRoot` is supplied, the same validated files are also kept in a small local artifact library.
 * The current-turn resolver remains ephemeral, while `/artifacts` can list, open, re-attach and delete the durable
 * copies. The catalog and files are written with owner-only permissions and never trust a persisted path. Two chats
 * of one folder share the library: each change is made under a lock, on the catalog as it is on disk.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withFileLockSync, type ToolApprovalDecision, type ToolApprovalRequest } from "@omega/core";
import { containedWorkspaceDir } from "./contained-workspace-dir.js";

/** The largest file the store keeps, in bytes: the browser provider's upload cap (10 MiB). */
export const CHAT_UPLOAD_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** The browser provider's bounded download handoff cap (25 MiB). */
export const CHAT_BROWSER_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** How many attachments one chat session keeps for uploads; adding one more drops the oldest. */
export const CHAT_UPLOAD_ATTACHMENT_MAX_COUNT = 32;
/** How many named uploads the local artifact library retains. */
export const CHAT_SAVED_ATTACHMENT_MAX_COUNT = 128;

/** One attached file, as the browser provider's `resolveUploadAttachment` returns it. */
export interface ChatUploadAttachment {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** A file the user attached, as the chat surface registers it. `name` may be a path; only its base name is kept. */
export interface ChatUploadAttachmentInput {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface ChatSavedAttachment {
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly createdAt: string;
}

export interface ChatUploadAttachmentStore {
  /** Register a file the user attached in this session. Returns its id, or `undefined` when the file is refused. */
  add(file: ChatUploadAttachmentInput): string | undefined;
  /** The browser provider's resolver: the file for an id this store issued, for the session it was made for. */
  resolve(attachmentId: string, sessionId: string | undefined): ChatUploadAttachment | undefined;
  /** What a held file is, for the approval card: base name, MIME type and size in bytes. Never its bytes. */
  describe(attachmentId: string): { readonly name: string; readonly mimeType: string; readonly size: number } | undefined;
  /** Forget every current-turn attachment. Durable library entries and queued re-attachments are retained. */
  clear(): void;
  /** How many attachments are held for the current turn. */
  readonly size: number;
  /** Whether this store has the local library behind the members below. */
  readonly hasLibrary?: boolean;
  /** Durable uploads, newest first. Present when the store has a local artifact library. */
  readonly listSaved?: () => readonly ChatSavedAttachment[];
  /** Queue one durable upload for the next model turn. Returns false when the name is unknown or unreadable. */
  readonly queueSaved?: (name: string) => boolean;
  /** Materialize one durable upload at a safe path under the artifact library. */
  readonly openSaved?: (name: string) => string | undefined;
  /** Delete one durable upload by its display name. */
  readonly deleteSaved?: (name: string) => boolean;
  /** Consume files queued by `/artifacts attach` before registering the next turn. */
  readonly takeQueuedAttachments?: () => readonly ChatUploadAttachmentInput[];
}

export interface ChatUploadAttachmentStoreOptions {
  /** The browser session the store answers for. Omitted: the unbound session (the cli binds none). */
  readonly sessionId?: string;
  /** Maximum bytes accepted by this store. Defaults to the browser upload cap. */
  readonly maxBytes?: number;
  /** Id source, for tests. Default `randomUUID`. */
  readonly newId?: () => string;
  /** Local `.omega/artifacts` directory for durable uploads. Omit for an ephemeral test or host resolver. */
  readonly persistenceRoot?: string;
  /** Read before each save: false (an incognito chat) keeps new uploads in memory only. Default: always save. */
  readonly persistUploads?: () => boolean;
}

interface PersistedAttachment {
  readonly file: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly createdAt: string;
}

const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/u;
const PERSISTED_FILE = /^[0-9a-f-]{36}\.bin$/u;
const CATALOG_FILE = "uploads.json";
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/u;

function baseName(name: string): string | undefined {
  const base = path.basename(name.replace(/\\/gu, "/"));
  if (base.length === 0 || base.length > 255 || base === "." || base === ".." || CONTROL.test(base)) return undefined;
  return base;
}

function validMimeType(mimeType: unknown): mimeType is string {
  return typeof mimeType === "string" && mimeType.length > 0 && mimeType.length <= 255 && MIME_TYPE.test(mimeType);
}

function validPersistedAttachment(value: unknown, root: string): value is PersistedAttachment {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<PersistedAttachment>;
  if (typeof entry.file !== "string" || !PERSISTED_FILE.test(entry.file)) return false;
  if (typeof entry.name !== "string" || baseName(entry.name) !== entry.name || !validMimeType(entry.mimeType)) return false;
  const size = entry.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > CHAT_UPLOAD_ATTACHMENT_MAX_BYTES) return false;
  if (typeof entry.createdAt !== "string" || entry.createdAt.length === 0) return false;
  try {
    const info = lstatSync(path.join(root, entry.file));
    return info.isFile() && !info.isSymbolicLink() && info.size === size;
  } catch {
    return false;
  }
}

function isRealDirectory(dir: string): boolean {
  const info = lstatSync(dir);
  return info.isDirectory() && !info.isSymbolicLink();
}

function savedView(entry: PersistedAttachment): ChatSavedAttachment {
  return { name: entry.name, mimeType: entry.mimeType, size: entry.size, createdAt: entry.createdAt };
}

function sortSaved(entries: Iterable<PersistedAttachment>): PersistedAttachment[] {
  return [...entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.name.localeCompare(b.name));
}

/** Where the chats of a folder keep the uploads they save. */
export function uploadLibraryRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "artifacts");
}

/** Whether a saved upload, or an opened copy of one, is in the library at `root`. One that cannot be looked at counts as there. */
export function hasUploads(root: string): boolean {
  const names = (dir: string): readonly string[] => {
    try {
      return readdirSync(dir);
    } catch (error) {
      return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? [] : [`${randomUUID()}.bin`];
    }
  };
  return names(root).some((name) => PERSISTED_FILE.test(name)) || names(path.join(root, "opened")).length > 0;
}

/** An entry for each file of the library, under its own name. */
function unnamedUploads(root: string): PersistedAttachment[] {
  try {
    return readdirSync(root).filter((file) => PERSISTED_FILE.test(file)).flatMap((file) => {
      const info = lstatSync(path.join(root, file));
      const entry = { file, name: file, mimeType: "application/octet-stream", size: info.size, createdAt: info.mtime.toISOString() };
      return validPersistedAttachment(entry, root) ? [entry] : [];
    });
  } catch {
    return [];
  }
}

/** A per-session store of the files the user attached, for `browser_upload_file`. */
export function createChatUploadAttachmentStore(options: ChatUploadAttachmentStoreOptions = {}): ChatUploadAttachmentStore {
  const boundSessionId = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
  const maxBytes = (Object.hasOwn(options, "maxBytes") ? options.maxBytes : undefined) ?? CHAT_UPLOAD_ATTACHMENT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("Chat attachment store maxBytes must be a non-negative safe integer.");
  }
  const newId = (Object.hasOwn(options, "newId") ? options.newId : undefined) ?? randomUUID;
  const persistenceRoot = typeof options.persistenceRoot === "string" && path.isAbsolute(options.persistenceRoot)
    ? path.resolve(options.persistenceRoot)
    : undefined;
  const catalogPath = persistenceRoot === undefined ? undefined : path.join(persistenceRoot, CATALOG_FILE);
  const files = new Map<string, ChatUploadAttachment>();
  const saved = new Map<string, PersistedAttachment>();
  const queued: ChatUploadAttachmentInput[] = [];

  /** Takes the catalog as it is on disk: another chat of this folder may have changed it. */
  const readCatalog = (): void => {
    if (persistenceRoot === undefined || catalogPath === undefined) return;
    let entries: unknown[] = [];
    try {
      const raw: unknown = JSON.parse(readFileSync(catalogPath, "utf8"));
      const listed = raw !== null && typeof raw === "object" ? (raw as { entries?: unknown }).entries : undefined;
      if (Array.isArray(listed)) entries = listed;
    } catch (error) {
      // A missing or damaged catalog lists nothing. One that cannot be read now changes nothing.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== undefined && code !== "ENOENT") return;
    }
    saved.clear();
    for (const value of entries) {
      if (validPersistedAttachment(value, persistenceRoot)) {
        const entry = value as PersistedAttachment;
        const previous = saved.get(entry.name);
        if (previous === undefined || previous.createdAt.localeCompare(entry.createdAt) < 0) saved.set(entry.name, entry);
      }
    }
    // A file the catalog does not name is listed by its own name, so that `/artifacts` can still delete it.
    const named = new Set([...saved.values()].map(({ file }) => file));
    for (const entry of unnamedUploads(persistenceRoot)) if (!named.has(entry.file)) saved.set(entry.name, entry);
  };
  readCatalog();

  /** Runs `change` on the catalog as it is on disk, with no other chat of this folder between the read and the write. */
  const changeCatalog = <T>(change: () => T): T => {
    if (persistenceRoot === undefined || catalogPath === undefined) return change();
    mkdirSync(persistenceRoot, { recursive: true, mode: 0o700 });
    return withFileLockSync(`${catalogPath}.lock`, () => {
      readCatalog();
      return change();
    });
  };

  const writeCatalog = (): void => {
    if (persistenceRoot === undefined || catalogPath === undefined) return;
    mkdirSync(persistenceRoot, { recursive: true, mode: 0o700 });
    const temporary = `${catalogPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ format: 1, entries: sortSaved(saved.values()) })}\n`, { flag: "wx", mode: 0o600 });
      renameSync(temporary, catalogPath);
    } finally {
      try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
    }
  };

  const persist = (file: ChatUploadAttachment): void => {
    // The library refuses to load a file over the upload cap, so a larger one stays with this turn only.
    if (persistenceRoot === undefined || file.bytes.byteLength > CHAT_UPLOAD_ATTACHMENT_MAX_BYTES || options.persistUploads?.() === false) return;
    const entry: PersistedAttachment = {
      file: `${randomUUID()}.bin`,
      name: file.name,
      mimeType: file.mimeType,
      size: file.bytes.byteLength,
      createdAt: new Date().toISOString()
    };
    const target = path.join(persistenceRoot, entry.file);
    try {
      mkdirSync(persistenceRoot, { recursive: true, mode: 0o700 });
      writeFileSync(target, file.bytes, { flag: "wx", mode: 0o600 });
      changeCatalog(() => {
        saved.delete(entry.file);
        const replaced = saved.get(entry.name);
        saved.set(entry.name, entry);
        const stale = sortSaved(saved.values()).slice(CHAT_SAVED_ATTACHMENT_MAX_COUNT);
        for (const { name } of stale) saved.delete(name);
        writeCatalog();
        // The files go after the catalog that no longer names them.
        for (const old of [...stale, ...(replaced !== undefined ? [replaced] : [])]) {
          try { rmSync(path.join(persistenceRoot, old.file), { force: true }); } catch { /* best effort */ }
        }
      });
    } catch {
      try { rmSync(target, { force: true }); } catch { /* best effort */ }
      readCatalog();
    }
  };

  const readSaved = (name: string): ChatUploadAttachmentInput | undefined => {
    readCatalog();
    const entry = saved.get(name);
    if (entry === undefined || persistenceRoot === undefined) return undefined;
    try {
      const filePath = path.join(persistenceRoot, entry.file);
      const info = lstatSync(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.size) return undefined;
      const bytes = readFileSync(filePath);
      if (bytes.byteLength !== entry.size || bytes.byteLength > CHAT_UPLOAD_ATTACHMENT_MAX_BYTES) return undefined;
      return { name: entry.name, mimeType: entry.mimeType, bytes: Uint8Array.from(bytes) };
    } catch {
      return undefined;
    }
  };

  return {
    hasLibrary: persistenceRoot !== undefined,
    add(file) {
      if (typeof file !== "object" || file === null) return undefined;
      const name = typeof file.name === "string" ? baseName(file.name) : undefined;
      if (name === undefined) return undefined;
      if (!validMimeType(file.mimeType)) return undefined;
      if (!(file.bytes instanceof Uint8Array) || file.bytes.byteLength > maxBytes) return undefined;
      const id = `att-${newId()}`;
      if (files.has(id)) return undefined;
      const held = { name, mimeType: file.mimeType, bytes: Uint8Array.from(file.bytes) };
      files.set(id, held);
      persist(held);
      while (files.size > CHAT_UPLOAD_ATTACHMENT_MAX_COUNT) {
        const oldest = files.keys().next().value;
        if (oldest === undefined) break;
        files.delete(oldest);
      }
      return id;
    },
    resolve(attachmentId, sessionId) {
      if (sessionId !== boundSessionId) return undefined;
      if (typeof attachmentId !== "string") return undefined;
      const file = files.get(attachmentId);
      if (file === undefined) return undefined;
      return { name: file.name, mimeType: file.mimeType, bytes: Uint8Array.from(file.bytes) };
    },
    describe(attachmentId) {
      const file = typeof attachmentId === "string" ? files.get(attachmentId) : undefined;
      return file === undefined ? undefined : { name: file.name, mimeType: file.mimeType, size: file.bytes.byteLength };
    },
    clear() {
      files.clear();
    },
    listSaved() {
      readCatalog();
      return sortSaved(saved.values()).map(savedView);
    },
    queueSaved(name) {
      const file = readSaved(name);
      if (file === undefined) return false;
      queued.push(file);
      return true;
    },
    openSaved(name) {
      const file = readSaved(name);
      if (file === undefined || persistenceRoot === undefined) return undefined;
      const openedRoot = path.join(persistenceRoot, "opened");
      const target = path.join(openedRoot, file.name);
      const temporary = path.join(openedRoot, `.${randomUUID()}.tmp`);
      try {
        mkdirSync(openedRoot, { recursive: true, mode: 0o700 });
        // Never write through a planted symlink: the bytes go to a fresh file (O_EXCL) that is renamed over
        // the target, which replaces a link there instead of following it.
        if (!isRealDirectory(persistenceRoot) || !isRealDirectory(openedRoot)) return undefined;
        writeFileSync(temporary, file.bytes, { flag: "wx", mode: 0o600 });
        renameSync(temporary, target);
        return target;
      } catch {
        return undefined;
      } finally {
        try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
      }
    },
    deleteSaved(name) {
      if (persistenceRoot === undefined) return false;
      try {
        return changeCatalog(() => {
          const entry = saved.get(name), openedRoot = path.join(persistenceRoot, "opened"), copy = path.join(openedRoot, name);
          // The copy `/artifacts open` made goes too, also one whose upload is gone.
          const opened = baseName(name) === name && existsSync(copy) && isRealDirectory(persistenceRoot) && isRealDirectory(openedRoot);
          if (opened) rmSync(copy, { force: true });
          if (entry === undefined) return opened;
          saved.delete(name);
          writeCatalog();
          try {
            rmSync(path.join(persistenceRoot, entry.file), { force: true });
          } catch (error) {
            saved.set(name, entry);
            writeCatalog();
            throw error;
          }
          return true;
        });
      } catch {
        readCatalog();
        return false;
      }
    },
    takeQueuedAttachments() {
      const next = queued.splice(0, queued.length);
      return next.map((file) => ({ ...file, bytes: Uint8Array.from(file.bytes) }));
    },
    get size() {
      return files.size;
    }
  };
}

/**
 * The line the model reads to learn the ids of this turn's attachments. Names are left out: the prompt keeps no
 * local file name (the chat history rule), and the ids are listed in the order the files were attached.
 */
export function uploadAttachmentPromptText(attachments: ReadonlyArray<{ readonly id: string; readonly mimeType: string }>): string {
  if (attachments.length === 0) return "";
  const list = attachments.map((attachment, index) => `${index + 1}. attachmentId "${attachment.id}" (${attachment.mimeType})`).join("; ");
  return `[Attached files the browser_upload_file tool can upload, in the order attached: ${list}]`;
}

/** A browser download handed to the chat host after the browser tool's approval. */
export interface ChatBrowserDownloadedFile {
  readonly name: string;
  readonly mimeType?: string;
  readonly bytes: Uint8Array;
  readonly pageUrl: string;
}

export type ChatBrowserDownloadAcceptor = (
  file: ChatBrowserDownloadedFile,
  sessionId: string | undefined
) => string | undefined | Promise<string | undefined>;

/** Store a browser download in the workspace after the browser tool's approval has been granted. */
export function createWorkspaceBrowserDownloadAcceptor(workspaceRoot: string): ChatBrowserDownloadAcceptor {
  return (file) => {
    const name = typeof file?.name === "string" ? baseName(file.name) : undefined;
    if (
      name === undefined ||
      !(file.bytes instanceof Uint8Array) ||
      file.bytes.byteLength > CHAT_BROWSER_DOWNLOAD_MAX_BYTES
    ) return undefined;
    const downloadName = `${randomUUID()}-${name}`;
    const relativePath = `.omega-artifacts/browser-downloads/${downloadName}`;
    try {
      const dir = containedWorkspaceDir(workspaceRoot, [".omega-artifacts", "browser-downloads"]);
      if (dir === undefined) return undefined;
      // O_EXCL|O_NOFOLLOW: a new regular file only, never through a link planted at the name.
      const fd = openSync(path.join(dir, downloadName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeFileSync(fd, file.bytes);
      } finally {
        closeSync(fd);
      }
      return relativePath;
    } catch {
      return undefined;
    }
  };
}

/**
 * Add a turn's attached files to the session's upload store and return the model input with their ids appended.
 * Only the current turn's files stay uploadable: the store is emptied first, so an earlier turn's ids (and a page
 * that talks the model into uploading an earlier private file) stop resolving, also on a turn with no file.
 * Durable files explicitly queued by `/artifacts attach` are included in this turn before new browser files.
 * No store (uploads off, or no browser) or no file: the input is returned as is. `isCurrent` answers whether this
 * turn still owns the session; a turn that no longer does neither clears nor registers.
 */
export function registerTurnUploadAttachments(
  modelInput: string,
  files: readonly ChatUploadAttachmentInput[],
  store: ChatUploadAttachmentStore | undefined,
  isCurrent: () => boolean = () => true
): string {
  if (store === undefined) return modelInput;
  // A turn that was superseded or aborted while its files loaded leaves the store to the turn that replaced it.
  if (!isCurrent()) return modelInput;
  store.clear();
  const queued = store.takeQueuedAttachments?.() ?? [];
  if (files.length === 0 && queued.length === 0) return modelInput;
  const added: Array<{ id: string; mimeType: string }> = [];
  for (const file of [...queued, ...files]) {
    const id = store.add(file);
    if (id !== undefined) added.push({ id, mimeType: file.mimeType });
  }
  const note = uploadAttachmentPromptText(added);
  if (note.length === 0) return modelInput;
  return modelInput.trim().length > 0 ? `${modelInput}\n\n${note}` : note;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Wrap a chat approval handler so the card for `browser_upload_file` names the file. The model's call carries only
 * the opaque `attachmentId`; the handler is shown the same call plus `file` (base name), `type` and `size` read
 * from the store. The decision is the inner handler's, unchanged, and the call that runs is not altered.
 */
export function withUploadApprovalPreview<TContext>(
  inner: (request: ToolApprovalRequest, context: TContext) => ToolApprovalDecision | Promise<ToolApprovalDecision>,
  getStore: () => ChatUploadAttachmentStore | undefined
): (request: ToolApprovalRequest, context: TContext) => Promise<ToolApprovalDecision> {
  return async (request, context) => {
    if (String(request.toolName) === "browser_upload_file") {
      const id = (request.arguments as Record<string, unknown> | undefined)?.["attachmentId"];
      const held = typeof id === "string" ? getStore()?.describe(id) : undefined;
      if (held !== undefined) {
        // The card shows the first few arguments only, so the store's fields come first and win over a model key of
        // the same name; the model's own arguments follow.
        const rest: Record<string, unknown> = { ...request.arguments };
        for (const key of ["file", "type", "size"]) delete rest[key];
        return inner(
          { ...request, arguments: { file: held.name, type: held.mimeType, size: formatSize(held.size), ...rest } } as ToolApprovalRequest,
          context
        );
      }
    }
    return inner(request, context);
  };
}
