/**
 * The original files an ingest saved, for `omega memory erase`, `omega memory delete --erase` and `/forget`.
 *
 * `/ingest` and `omega memory ingest` keep the PDF, image or recording they read in `.omega/media-vault`, one file per content and
 * tenant, with a `<sha256>.meta.json` beside it that lists the memories made from it. An erase deletes such a file with the last
 * memory that uses it. The file stays, and its receipts read `verified: false`, when another memory uses it or when that cannot be
 * ruled out.
 *
 * The id list alone does not answer that: a re-ingest leaves the ids it replaced in it. So an id counts as gone only when no store
 * holds it and a store's operation log shows its delete; an id no store knows may belong to a store that is not read here.
 *
 * The files go before their memories: an erase that is stopped in between finds the memories again, and with them the files.
 */
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { FileMemoryStore, type JsonObject, type MemoryRecord } from "@omega/core";
import { regExpTest } from "./own-fields.js";
import { needsPlaintextMemoryMigration } from "./user-data-migration.js";

/** Where `/ingest` and `omega memory ingest` keep the original files, unless `--vault` names another folder. */
const MEDIA_VAULT_DIR = ".omega/media-vault";

/** What a memory made from a saved file names: `mmv1:<tenant hash>:<sha256>`. */
const FILE_REFERENCE = /mmv1:([a-f0-9]{24}:[a-f0-9]{64})/gu;

/** What is read of a store that can use the vault. One can have no operation log and no parked memories. */
export interface MediaUseStore {
  list(scope: undefined, options: { readonly allTenants: true }): Promise<readonly MemoryRecord[]>;
  listTombstones?(options: {
    readonly allTenants: true;
  }): Promise<readonly { readonly id: string }[]>;
  listOperations?(query: {
    readonly kind: "record.delete";
  }): Promise<readonly { readonly memoryId?: string }[]>;
}

/** What an erase did with one original file. */
export interface ErasedMediaFile {
  /** Its path, from the project directory when it is in it. For the screen and only while the file is there: the name is the SHA-256 of its content, so no receipt holds it. */
  readonly file: string;
  /** The erased memories that were made from it. */
  readonly recordIds: readonly string[];
  readonly erased: boolean;
  /** Why the file is kept; absent when it was erased, or would be by a dry run. */
  readonly reason?: string;
  /** A memory names the file, and no vault read here has it: `file` is empty. */
  readonly isMissing?: true;
}

interface Vault {
  /** The folder, as an absolute path. */
  readonly folder: string;
  /** The folder as the answer names it. */
  readonly shown: string;
}

interface MediaFile {
  readonly vault: Vault;
  /** The file, as an absolute path. */
  readonly file: string;
  readonly ref: string;
  /** The memories its `.meta.json` lists, or undefined when that cannot be read. */
  readonly listed: readonly string[] | undefined;
  readonly recordIds: readonly string[];
}

export interface EraseMediaOptions {
  /** The selected records, as they read before the erase. */
  readonly records: readonly MemoryRecord[];
  /** The project directory: the vault in it is read, and relative store paths start there. */
  readonly root: string;
  /** The store files they are in: the vault beside each is read too. */
  readonly storePaths: readonly string[];
  /** Every store whose memories can use the vault. Called only when a file belongs to a selected record. */
  readonly stores: () => Promise<readonly MediaUseStore[]>;
  /** Whether a record that still uses a file may be named to the person who runs the erase. */
  readonly mayName: (record: MemoryRecord) => boolean;
  /** Report only: no file is touched. */
  readonly dryRun: boolean;
}

/**
 * Erases the original files of `records` that no other memory uses. The records are deleted right after, so they count as gone although
 * the stores still hold them. A failure keeps the file and says so; it never throws.
 */
export async function eraseMediaFiles(
  options: EraseMediaOptions,
): Promise<readonly ErasedMediaFile[]> {
  const files =
    options.records.length === 0
      ? []
      : vaultsOf(options).flatMap((vault) => mediaFilesOf(vault, options.records));
  const missing = missingFiles(options.records, new Set(files.map(({ ref }) => ref)));
  if (files.length === 0) return missing;
  let usedBy: (file: MediaFile) => string | undefined;
  try {
    usedBy = await readUses(options);
  } catch {
    usedBy = () => "a memory store could not be read, so another memory may use it";
  }
  const answers = files.map((media): ErasedMediaFile => {
    const reason =
      usedBy(media) ?? unsafeReason(media) ?? (options.dryRun ? undefined : remove(media.file));
    return {
      file: path.join(media.vault.shown, path.relative(media.vault.folder, media.file)),
      recordIds: media.recordIds,
      erased: !options.dryRun && reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    };
  });
  return [...answers, ...missing];
}

/** The memories that name a file which is in no vault read here: nobody can say that it is gone. */
function missingFiles(
  records: readonly MemoryRecord[],
  found: ReadonlySet<string>,
): ErasedMediaFile[] {
  return records.flatMap((record) => {
    const named = [...JSON.stringify(record).matchAll(FILE_REFERENCE)].map(([, ref = ""]) => ref);
    return named.every((ref) => found.has(ref))
      ? []
      : [{ file: "", recordIds: [record.id], erased: false, reason: MISSING, isMissing: true }];
  });
}
const MISSING =
  "it is not in the media vault read here: an erase that was stopped can have taken it before, or it was saved in another --vault folder and is still there";

/** The vaults that exist, each once. */
function vaultsOf({ root, storePaths }: EraseMediaOptions): Vault[] {
  const vaults = [
    MEDIA_VAULT_DIR,
    ...storePaths.map((file) => path.join(path.dirname(file), "media-vault")),
  ]
    .map((shown) => ({ folder: path.resolve(root, shown), shown }))
    .filter(({ folder }) => existsSync(folder));
  return [
    ...new Map(vaults.reverse().map((vault) => [realpathSync(vault.folder), vault])).values(),
  ];
}

/** The files of `vault` made from `records`: the ones that list a record's id, or that a record names. */
function mediaFilesOf(vault: Vault, records: readonly MemoryRecord[]): MediaFile[] {
  const texts = records.map((record) => ({ id: record.id, text: JSON.stringify(record) }));
  // <org>/<workspace>/<tenant hash>/<sha256>.blob
  let folders = [vault.folder];
  for (let depth = 0; depth < 3; depth += 1)
    folders = folders.flatMap((folder) => namesIn(folder).map((name) => path.join(folder, name)));
  return folders.flatMap((folder) =>
    namesIn(folder)
      .filter((name) => regExpTest(/^[a-f0-9]{64}\.blob$/u, name))
      .flatMap((name) => {
        const file = path.join(folder, name);
        const ref = `${path.basename(folder)}:${name.slice(0, 64)}`;
        const listed = listedIds(metaPath(file));
        const recordIds = texts
          .filter(({ id, text }) => listed?.includes(id) === true || text.includes(ref))
          .map(({ id }) => id);
        return recordIds.length > 0
          ? [{ vault, file, ref, listed, recordIds: [...new Set(recordIds)] }]
          : [];
      }),
  );
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder).sort();
  } catch {
    return []; // a file at this level, or a folder this user cannot read
  }
}

function metaPath(file: string): string {
  return `${file.slice(0, -".blob".length)}.meta.json`;
}

function listedIds(file: string): readonly string[] | undefined {
  try {
    const ids = (JSON.parse(readFileSync(file, "utf8")) as { readonly recordIds?: unknown })
      .recordIds;
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** Reads every store once, and answers why a file is still in use, or undefined when no memory uses it. */
async function readUses(
  options: EraseMediaOptions,
): Promise<(file: MediaFile) => string | undefined> {
  const live: MemoryRecord[] = [];
  const parked = new Set<string>();
  const deleted = new Set<string>();
  for (const store of await options.stores()) {
    live.push(...(await store.list(undefined, { allTenants: true })));
    for (const { id } of (await store.listTombstones?.({ allTenants: true })) ?? []) parked.add(id);
    for (const { memoryId } of (await store.listOperations?.({ kind: "record.delete" })) ?? [])
      if (memoryId !== undefined) deleted.add(memoryId);
  }
  const leaving = new Set(options.records.map(({ id }) => id));
  for (const id of leaving) deleted.add(id);
  const others = live
    .filter(({ id }) => !leaving.has(id))
    .map((record) => ({ record, text: JSON.stringify(record) }));
  return ({ ref, listed, recordIds }) => {
    if (listed === undefined) return "the list of memories that use it cannot be read";
    const users = others
      .filter(({ record, text }) => listed.includes(record.id) || text.includes(ref))
      .map(({ record }) => record);
    if (users.length > 0) {
      const named = users.filter(options.mayName).map((record) => record.id);
      return named.length > 0
        ? `memory ${named.slice(0, 3).join(", ")}${named.length > 3 ? ` and ${named.length - 3} more` : ""} still uses it`
        : "another memory still uses it";
    }
    if (listed.some((id) => parked.has(id))) return "a parked memory still uses it";
    if ([...listed, ...recordIds].some((id) => !deleted.has(id)))
      return "it lists a memory that no store read here holds, which another store may hold";
    return undefined;
  };
}

/** Why the file at `file` must not be opened for writing: a link would lead out of the vault, a second name shares its bytes. */
function unsafeReason({ vault, file }: MediaFile): string | undefined {
  try {
    if (lstatSync(vault.folder).isSymbolicLink()) return "it is reached through a link";
    const root = realpathSync(vault.folder);
    for (const target of [file, metaPath(file)]) {
      const stat = lstatSync(target);
      if (
        !stat.isFile() ||
        realpathSync(target) !== path.join(root, path.relative(vault.folder, target))
      )
        return "it is reached through a link";
      if (stat.nlink !== 1) return "another file name shares its content (a hard link)";
    }
    return undefined;
  } catch (error) {
    return `it could not be checked${codeOf(error)}`;
  }
}

/** Overwrites and removes the file, then its `.meta.json`; answers why when it could not. */
function remove(file: string): string | undefined {
  try {
    for (const target of [file, metaPath(file)]) {
      const fd = openSync(target, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
      try {
        const { size, nlink } = fstatSync(fd);
        if (nlink !== 1) return "another file name shares its content (a hard link)";
        const zeros = new Uint8Array(64 * 1024);
        for (let at = 0; at < size; )
          at += writeSync(fd, zeros, 0, Math.min(zeros.length, size - at), at);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      rmSync(target);
    }
    return undefined;
  } catch (error) {
    return `it could not be removed${codeOf(error)}`;
  }
}

function codeOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" ? ` (${code})` : "";
}

/** The store `omega memory erase` works on, and the records it takes from it. */
export interface SelectedMedia extends Pick<EraseMediaOptions, "records" | "mayName" | "dryRun"> {
  readonly storePath: string;
  readonly store: MediaUseStore;
}

/** {@link eraseMediaFiles} for one store. The other memory files of the project share its vault, so they are asked too. */
export function eraseSelectedMedia({
  storePath,
  store,
  ...options
}: SelectedMedia): Promise<readonly ErasedMediaFile[]> {
  const root = process.cwd();
  return eraseMediaFiles({
    ...options,
    root,
    storePaths: [storePath],
    stores: async () => [store, ...(await otherStores(root, storePath))],
  });
}

/** The same for a chat, whose `store` does not say which file it is: every memory file of the project is asked. */
export async function eraseMediaOfChat({
  env,
  store,
  ...options
}: Pick<EraseMediaOptions, "records" | "root" | "mayName"> & {
  readonly env: NodeJS.ProcessEnv;
  readonly store: MediaUseStore;
}): Promise<readonly ErasedMediaFile[]> {
  const files = await memoryFiles(options.root, env);
  const erase = (dryRun: boolean): Promise<readonly ErasedMediaFile[]> =>
    eraseMediaFiles({
      ...{ ...options, dryRun, storePaths: files },
      stores: async () => [store, ...files.map(readOnlyStore)],
    });
  const plan = await erase(true);
  if (plan.every(({ reason }) => reason !== undefined)) return plan;
  try {
    for (const file of files) accessSync(path.dirname(file), constants.W_OK);
  } catch {
    const reason = "the memory that uses it cannot be erased: its folder cannot be written";
    return plan.map((media) => ({ reason, ...media }));
  }
  return erase(false);
}

/** The memory files that are there beside `storePath`. They are only read: none is made, upgraded or written to. */
async function otherStores(root: string, storePath: string): Promise<FileMemoryStore[]> {
  const files = await memoryFiles(root, process.env, path.dirname(path.resolve(storePath)));
  const others = new Map(files.map((file) => [realpathSync(file), file]));
  if (existsSync(storePath)) others.delete(realpathSync(storePath));
  return [...others.values()].map(readOnlyStore);
}

async function memoryFiles(
  root: string,
  env: NodeJS.ProcessEnv,
  ...beside: readonly string[]
): Promise<readonly string[]> {
  const [{ loadChatConfig }, { resolveChatStateDirectory }] = await Promise.all([
    import("./chat/config.js"),
    import("./chat/state-directory.js"),
  ]);
  const { stateDir } = loadChatConfig(root, env);
  const files = [
    path.join(root, ".omega"),
    ...beside,
    resolveChatStateDirectory(root, env, stateDir),
  ]
    .flatMap((folder) => ["memory.json", "chat-memory.json"].map((name) => path.join(folder, name)))
    .filter((file) => existsSync(file));
  return [...new Set(files)];
}

const readOnlyStore = (file: string): FileMemoryStore =>
  new FileMemoryStore(file, {
    readLog: false,
    ...(needsPlaintextMemoryMigration(file) ? { encryption: false } : {}),
  });

/**
 * The `mediaFiles` field of the `--json` answer and of a receipt, or nothing when no original file belongs to the records: per
 * folder and outcome, how many files. It never holds a file name: that is the hash of the content, so a stored receipt could
 * confirm later what the file was.
 */
export function mediaBody(files: readonly ErasedMediaFile[]): {
  readonly mediaFiles?: JsonObject[];
} {
  const groups = new Map<string, ErasedMediaFile[]>();
  for (const media of files) {
    const key = JSON.stringify([path.dirname(media.file), media.erased, media.reason]);
    groups.set(key, [...(groups.get(key) ?? []), media]);
  }
  const mediaFiles = [...groups.values()].map((group): JsonObject => {
    const { file, erased, reason, isMissing } = group[0]!;
    return {
      ...(isMissing === true ? {} : { folder: path.dirname(file) }),
      files: group.length,
      recordIds: [...new Set(group.flatMap(({ recordIds }) => recordIds))],
      erased,
      ...(reason !== undefined ? { reason } : {}),
    };
  });
  return mediaFiles.length > 0 ? { mediaFiles } : {};
}

/** The original files on the screen: every one that is kept, and the first `most` others. */
export function mediaLines(
  files: readonly ErasedMediaFile[],
  most: number,
  shown: (text: string) => string,
): string[] {
  const rows = files.filter(({ reason }, index) => index < most || reason !== undefined);
  const more = files.length - rows.length;
  return [
    ...rows.map((media) => `  ${mediaLine(media, shown)}`),
    ...(more > 0 ? [`  … ${more} more original files (all with --verbose)`] : []),
  ];
}

function mediaLine(
  { file, recordIds, erased, reason, isMissing }: ErasedMediaFile,
  shown: (text: string) => string,
): string {
  if (isMissing === true)
    return `original file of memory ${recordIds.map(shown).join(", ")} NOT found: ${reason}`;
  if (erased) return `original file in ${shown(path.dirname(file))}/ erased`;
  return `original file ${shown(file)} ${reason === undefined ? "would be erased" : `NOT erased: ${reason}`}`;
}
