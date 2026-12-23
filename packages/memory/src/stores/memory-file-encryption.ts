/**
 * Encryption at rest for a `FileMemoryStore` document.
 *
 * The whole document (records, blocks, links, and the operation log, which keeps copies of record content)
 * is sealed with AES-256-GCM before it is written, so no record text is in the file's bytes. The data key is
 * per store: a 32-byte key kept in a keyfile beside the store (`<file>.key`, mode 0600, created on the first
 * write), or one you configure (`key`, `keyFile`, or the `OMEGA_MEMORY_FILE_KEY` environment variable).
 *
 * LOSING THE KEY LOSES THE STORE. The sealed file cannot be read without it, and there is no recovery path.
 * Back the keyfile up apart from the store (`omega memory key export` prints it), or keep the key in a source
 * you already back up.
 *
 * A sealed store never falls back to clear text: any existing, non-empty file that is not a valid envelope
 * (damaged, truncated, or a clear-text file someone put in its place) is refused with `sealed_damaged`. A
 * clear-text document from an earlier release is read only through the explicit one-time `migratePlaintext: true`
 * option, and the next save writes it sealed. `encryption: false` opts out and reads and writes clear text.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { refuseLinkedDocument, resolveStoreTarget, syncDirectory, writeSynced } from "../memory-file-durability.js";

/** Where a `FileMemoryStore` takes its data key from. Each field is read as the object's own data. */
export interface FileMemoryEncryptionKeySource {
  /** The 32-byte data key itself: raw bytes, or a base64 or hex string. Takes precedence over `keyFile`. */
  readonly key?: string | Uint8Array;
  /** A file holding the key as base64 (or hex). Created, mode 0600, on the first write when it is missing. */
  readonly keyFile?: string;
}

/**
 * `FileMemoryStoreOptions.encryption`: omitted or an object ⇒ the document is encrypted at rest (a key from
 * the object, else `OMEGA_MEMORY_FILE_KEY`, else the keyfile beside the store); `false` ⇒ clear text.
 */
export type FileMemoryEncryption = false | FileMemoryEncryptionKeySource;

/** The environment variable that holds a base64 (or hex) data key when no `key` or `keyFile` is configured. */
export const MEMORY_FILE_KEY_ENV = "OMEGA_MEMORY_FILE_KEY";

/**
 * The file is sealed and this process cannot open it: no key, or the wrong one, or the file is not a valid envelope.
 * The message never names a file or keyfile path (it can reach a tenant). Operators get the path on `path`, a
 * non-enumerable property: it is not in `Object.keys`, `JSON.stringify` or a spread.
 */
export class MemoryFileKeyError extends Error {
  readonly code: "key_missing" | "key_mismatch" | "key_invalid" | "sealed_damaged";
  declare readonly path?: string;
  constructor(code: MemoryFileKeyError["code"], message: string, path?: string) {
    super(message);
    this.name = "MemoryFileKeyError";
    this.code = code;
    if (path !== undefined) Object.defineProperty(this, "path", { value: path, enumerable: false });
  }
}

const ENVELOPE_MARK = "omegaMemoryEncrypted";
const ALGORITHM = "aes-256-gcm";
const AAD = Buffer.from("omega-memory-file/v1", "utf8");
const KEY_BYTES = 32;
const IV_BYTES = 12;
/** The GCM tag is pinned to 16 bytes on seal and open: a shorter tag in a file would weaken authentication. */
const TAG_BYTES = 16;

interface Envelope {
  readonly omegaMemoryEncrypted: 1;
  readonly alg: typeof ALGORITHM;
  readonly keyId: string;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
  /** A random per-document id (32 hex digits), created at the document's first seal and kept in every later seal of it. */
  readonly documentId?: string;
  /** Authenticates `documentId` as part of this envelope: an HMAC under the data key over the id, the iv and the tag, so the id cannot be edited or moved into another envelope. */
  readonly documentIdTag?: string;
}

/** The tag that ties a document identity to the envelope that carries it (see {@link Envelope.documentIdTag}). The document's associated data stays the constant of earlier releases, so an older reader still opens the file. */
function documentIdTag(key: Buffer, documentId: string, iv: string, tag: string): string {
  return createHmac("sha256", key).update(JSON.stringify(["omega-memory-file/v1", "document-id", documentId, iv, tag]), "utf8").digest("hex");
}

function keyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function decodeKey(value: string | Uint8Array, source: string, keyPath?: string): Buffer {
  let key: Buffer | undefined;
  if (typeof value === "string") {
    const text = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) key = Buffer.from(text, "hex");
    else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) key = Buffer.from(text, "base64");
  } else {
    key = Buffer.from(value);
  }
  if (key === undefined || key.length !== KEY_BYTES) {
    throw new MemoryFileKeyError("key_invalid", `The memory file key from ${source} must be ${KEY_BYTES} bytes (base64 or hex when given as text).`, keyPath);
  }
  return key;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** True when `raw` (the file's text) is a sealed envelope rather than a clear-text document. */
export function isSealedMemoryFile(raw: string): boolean {
  if (!raw.startsWith("{")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, ENVELOPE_MARK);
}

/** Seals and opens one store's document. One per `FileMemoryStore`; the key is resolved once and cached. */
export class MemoryFileCipher {
  /** False when the store opted out with `encryption: false`: it writes clear text (and still opens a sealed file). */
  readonly enabled: boolean;
  private readonly source: FileMemoryEncryptionKeySource;
  private resolved: Promise<Buffer> | undefined;
  private warnedEmpty = false;

  /** True for one explicit migration: a clear-text file is read (and the next save seals it) instead of refused. */
  private readonly migratePlaintext: boolean;

  constructor(private readonly filePath: string, option?: FileMemoryEncryption | null, migratePlaintext = false) {
    this.enabled = option !== false;
    this.migratePlaintext = migratePlaintext;
    const given = option === false || option === undefined || option === null ? undefined : option;
    // Own data only: an accessor or an inherited value is never invoked or taken.
    const key = given === undefined ? undefined : ownDataField(given, "key");
    const keyFile = given === undefined ? undefined : ownDataField(given, "keyFile");
    this.source = Object.freeze({
      ...(typeof key === "string" || key instanceof Uint8Array ? { key } : {}),
      ...(typeof keyFile === "string" && keyFile !== "" ? { keyFile } : {})
    });
  }

  /** Where the key lives when the store keeps it in a file: the configured `keyFile`, or the file beside the store. */
  get keyFilePath(): string | undefined {
    if (this.source.key !== undefined) return undefined;
    if (this.source.keyFile !== undefined) return path.resolve(this.source.keyFile);
    if (process.env[MEMORY_FILE_KEY_ENV] !== undefined && process.env[MEMORY_FILE_KEY_ENV] !== "") return undefined;
    return `${this.filePath}.key`;
  }

  /** The sealed text for `plain` (one line, newline-terminated), creating the keyfile on first use. */
  async seal(plain: string): Promise<string> {
    const key = await this.key(true);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(AAD);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const documentId = this.ensureDocumentId(), ivText = iv.toString("base64"), tagText = cipher.getAuthTag().toString("base64");
    const head: Omit<Envelope, "data"> = { omegaMemoryEncrypted: 1, alg: ALGORITHM, keyId: keyId(key), iv: ivText, tag: tagText };
    const tail: Pick<Envelope, "documentId" | "documentIdTag"> = { documentId, documentIdTag: documentIdTag(key, documentId, ivText, tagText) };
    // The same line `JSON.stringify` gives for the whole envelope.
    // Base64 needs no escape, and looking for one took most of
    // the time of a large file's seal, on every write.
    return `${JSON.stringify(head).slice(0, -1)},"data":"${data.toString("base64")}",${JSON.stringify(tail).slice(1)}\n`;
  }

  /** The identity the document on disk carries, as the last open or confirmed publish of this store object saw it. */
  private publishedIdentity: string | undefined;
  /** An identity created for the next seal that no open or publish has confirmed. */
  private pendingIdentity: string | undefined;

  /**
   * @internal The identity the document durably carries, as this store object read it from disk or published it; `undefined` for a
   * document that carries none, and for one whose identity was created but whose publish is not confirmed. A sidecar is bound to this
   * value only.
   */
  get documentId(): string | undefined {
    return this.publishedIdentity;
  }

  /** @internal The identity the next seal writes: the published one, else one created here (random, 128 bits) and kept as pending. */
  ensureDocumentId(): string {
    if (this.publishedIdentity !== undefined) return this.publishedIdentity;
    this.pendingIdentity ??= randomBytes(16).toString("hex");
    return this.pendingIdentity;
  }

  /** @internal Called after a seal of this document was published: the identity that seal wrote is on disk. */
  confirmDocumentId(): void {
    if (this.publishedIdentity === undefined && this.pendingIdentity !== undefined) this.publishedIdentity = this.pendingIdentity;
    this.pendingIdentity = undefined;
  }

  /**
   * The document text in `raw`. A sealed file is opened. Anything else is refused with `sealed_damaged` when
   * the store seals (the default), unless the store opted out (`encryption: false`) or is migrating a clear-text
   * file once (`migratePlaintext: true`); only then is it returned as it is.
   */
  async open(raw: string): Promise<string> {
    if (!isSealedMemoryFile(raw)) {
      if (this.enabled && !this.migratePlaintext) {
        throw new MemoryFileKeyError("sealed_damaged", "The memory file is not a valid sealed envelope: it is damaged or is not sealed. It was not read as clear text (see migratePlaintext for a one-time migration).", this.filePath);
      }
      return raw;
    }
    const envelope = JSON.parse(raw) as Partial<Envelope>;
    if (envelope.omegaMemoryEncrypted !== 1 || envelope.alg !== ALGORITHM || typeof envelope.iv !== "string"
      || typeof envelope.tag !== "string" || typeof envelope.data !== "string" || typeof envelope.keyId !== "string") {
      throw new MemoryFileKeyError("sealed_damaged", "The sealed memory file is in a shape this release does not read.", this.filePath);
    }
    const key = await this.key(false);
    if (keyId(key) !== envelope.keyId) {
      throw new MemoryFileKeyError("key_mismatch", `The memory file is sealed with a different key (id ${envelope.keyId}) than the one found (id ${keyId(key)}).${this.keyFilePath === undefined && this.source.key === undefined ? ` That key comes from ${MEMORY_FILE_KEY_ENV}, which Omega uses for every memory it opens: start it without that variable for a memory that has a key of its own.` : ""}`, this.filePath);
    }
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new MemoryFileKeyError("sealed_damaged", "The sealed memory file did not authenticate: its iv or tag has the wrong length.", this.filePath);
    }
    let text: string;
    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      text = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new MemoryFileKeyError("sealed_damaged", "The sealed memory file did not authenticate: it was changed or damaged.", this.filePath);
    }
    // The document on disk decides: one without an identity gets one at its next seal. A present identity must authenticate.
    if (envelope.documentId !== undefined) {
      const named = validDocumentId(envelope.documentId);
      const expected = named === undefined ? undefined : Buffer.from(documentIdTag(key, named, envelope.iv, envelope.tag), "hex");
      const given = typeof envelope.documentIdTag === "string" && /^[0-9a-f]{64}$/.test(envelope.documentIdTag) ? Buffer.from(envelope.documentIdTag, "hex") : undefined;
      if (named === undefined || expected === undefined || given === undefined || !timingSafeEqual(expected, given)) {
        throw new MemoryFileKeyError("sealed_damaged", "The sealed memory file did not authenticate: its document identity was changed or damaged.", this.filePath);
      }
    }
    this.publishedIdentity = validDocumentId(envelope.documentId);
    this.pendingIdentity = undefined;
    return text;
  }

  /** The document in `raw` as parsed JSON: an empty file is a new store (`{}`), anything else goes through {@link open}. */
  async parse(raw: string): Promise<unknown> {
    if (raw.trim() === "") {
      await this.warnIfTruncated();
      return {};
    }
    return JSON.parse(await this.open(raw));
  }

  /**
   * An empty file reads as a new store, so a truncated sealed store would reset silently. When this store seals and
   * its keyfile exists, say so once per store object. The warning names no path and carries no key.
   */
  private async warnIfTruncated(): Promise<void> {
    if (!this.enabled || this.warnedEmpty) return;
    const keyFile = this.source.key !== undefined ? undefined
      : this.source.keyFile !== undefined ? path.resolve(this.source.keyFile)
      : (process.env[MEMORY_FILE_KEY_ENV] ?? "") !== "" ? undefined
      : await this.defaultKeyFile();
    if (keyFile === undefined || !(await exists(keyFile) || (this.source.keyFile === undefined && claimedKeyId(await resolveStoreTarget(this.filePath)) !== undefined))) return;
    this.warnedEmpty = true;
    process.emitWarning("A sealed memory store file is empty although its key file exists. It was read as a new store, and the next save replaces it. If the file was truncated, restore it from a backup.", { type: "OmegaMemoryWarning", code: "OMEGA_MEMORY_EMPTY_SEALED_STORE" });
  }

  /**
   * The data key as base64, for backup (`omega memory key export`). Never creates a key. The store must exist and
   * be sealed, and the key found must be the one that sealed it (its id equals the envelope's `keyId`), so a key
   * from the wrong source is refused instead of being printed as a backup.
   */
  async exportKey(): Promise<string> {
    let raw = "";
    try {
      raw = await readStoreDocumentNoFollow(await resolveStoreTarget(this.filePath));
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (!isSealedMemoryFile(raw)) {
      throw new MemoryFileKeyError("key_missing", "The memory file has no key to export: it does not exist, is empty, or is not sealed.", this.filePath);
    }
    const sealedWith = (JSON.parse(raw) as { keyId?: unknown }).keyId;
    const key = await this.key(false);
    if (typeof sealedWith !== "string" || keyId(key) !== sealedWith) {
      throw new MemoryFileKeyError("key_mismatch", `The key found (id ${keyId(key)}) is not the key that sealed the memory file (id ${String(sealedWith)}). Nothing was exported.`, this.filePath);
    }
    return key.toString("base64");
  }

  private key(create: boolean): Promise<Buffer> {
    // A failure is not cached: a keyfile restored later is picked up by the next call. Calls share one lookup, but one that may create the key does not take over the "missing" of a running one that may not.
    if (this.resolved === undefined || (create && !this.resolvedMayCreate)) this.resolved = this.lookUpKey(create, this.resolved); // the resolved key is kept for the sidecar seal
    return this.resolved;
  }

  private async resolveKey(create: boolean): Promise<Buffer> {
    if (this.source.key !== undefined) return decodeKey(this.source.key, "the `key` option", this.filePath);
    const file = this.source.keyFile !== undefined ? path.resolve(this.source.keyFile) : undefined;
    if (file === undefined) {
      const fromEnv = process.env[MEMORY_FILE_KEY_ENV];
      if (fromEnv !== undefined && fromEnv !== "") return decodeKey(fromEnv, `the ${MEMORY_FILE_KEY_ENV} environment variable`, this.filePath);
    }
    const keyFile = file ?? await this.defaultKeyFile();
    const beside = await readKeyFile(keyFile, file === undefined).then((text) => ({ text }), (refusal: unknown) => ({ refusal }));
    if ("text" in beside) return decodeKey(beside.text, "the key file", keyFile);
    const kept = file === undefined ? await this.keyInHome(keyFile, create, beside.refusal) : undefined; if (kept !== undefined) return kept;
    if (!missing(beside.refusal)) throw beside.refusal;
    if (!create) {
      throw new MemoryFileKeyError("key_missing", "The memory file is encrypted and its key file is missing. Restore the key (see omega memory key export) or the file cannot be read.", keyFile);
    }
    // Never create a key over sealed data: a new key could not open the file, and the old one would be lost.
    if (await this.storeIsSealed()) {
      throw new MemoryFileKeyError("key_missing", "The memory file is encrypted and its key file is missing. A new key is not created over an existing sealed file. Restore the key (see omega memory key export).", keyFile);
    }
    await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const fresh = randomBytes(KEY_BYTES);
    try {
      const real = file === undefined ? keyFile : await inConfiguredFolder(file);
      await this.writeKeyFileDurably(real, fresh);
      return real === keyFile ? fresh : decodeKey(await readKeyFile(keyFile), "the key file", keyFile); // through a link: seal only with the key that the configured name gives
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Another process created it between our read and write: use theirs.
      return decodeKey(await readKeyFile(keyFile, file === undefined), "the key file", keyFile);
    }
  }

  /**
   * The keyfile beside the store, at the store's REAL path so every alias of one store (a symlink, or the target)
   * shares one key. A keyfile an earlier release created beside the symlink is still used when none exists at the real path.
   */
  private async defaultKeyFile(): Promise<string> {
    const beside = `${await resolveStoreTarget(this.filePath)}.key`;
    const legacy = `${path.resolve(this.filePath)}.key`;
    const chosen = legacy !== beside && !(await exists(beside)) && (await exists(legacy)) ? legacy : beside;
    refuseLinkedDocument(chosen); return chosen; // a link at the key file name (dangling or not) is refused, never read through or created through
  }

  /** True when the store file exists and holds a sealed envelope (read at its real path). */
  private async storeIsSealed(): Promise<boolean> {
    try {
      return isSealedMemoryFile(await readStoreDocumentNoFollow(await resolveStoreTarget(this.filePath)));
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  /**
   * Publish `keyFile` whole: write a temp file beside it (mode 0600), force its bytes to stable storage, link it
   * into place (exclusive: EEXIST when another writer won), then force the directory entry. A reader sees no
   * keyfile or a complete one, and a failed write leaves no keyfile behind.
   */
  private async writeKeyFileDurably(keyFile: string, key: Buffer): Promise<void> {
    const held = HeldStoreDirectory.openSync(path.dirname(keyFile)), published = held.entry(path.basename(keyFile)); // the key stays in one directory (see `HeldStoreDirectory`)
    const temp = `${published}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    holdStoreTemp(temp); // a temp sweep under the store lock leaves a temp this writer holds
    try {
      await writeSynced(temp, `${key.toString("base64")}\n`);
      try {
        await link(temp, published);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EACCES" && code !== "EPERM" && code !== "ENOSYS" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw error;
        // A filesystem without hard links (Android answers EACCES): a rename replaces what is there, so only one writer at a time looks whether the name is free and renames.
        refuseKeyOthersCanRead(keyFile, await lstat(temp));
        await onceFileIsFree(() => rm(temp, { force: true }));
        await writeKeyUnderLock(held, keyFile, async () => await keyFileText(published, key));
      }
      held.refuseUnlandedSync(path.basename(keyFile), undefined);
      await onceFileIsFree(() => rm(temp, { force: true }));
      await syncDirectory(held.entry("."));
    } catch (error) { await onceFileIsFree(() => rm(temp, { force: true })); throw held.namedByPath(error); } finally {
      releaseStoreTemp(temp);
      held.closeSync();
    }
  }

  /** The data key once a seal or open resolved it. The tombstone sidecar is sealed and opened with it inside the store's lock. */
  private keyBuffer: Buffer | undefined;

  /** @internal The data key, when a seal or open of this store has resolved it; `undefined` before. */
  get resolvedKey(): Buffer | undefined {
    return this.keyBuffer;
  }

  /**
   * @internal Resolve the data key before the store's lock is taken, so the tombstone sidecar can be sealed or opened inside it:
   * `create` as {@link seal} resolves it (a keyfile is created on first use), otherwise as {@link open} does.
   */
  async readyKey(create: boolean): Promise<Buffer> {
    return await this.key(create);
  }

  /**
   * The key of a memory whose disk gives every file the same rights, from the Omega home (`memory-home-keys.ts`); undefined when that is not where it is.
   * With `create`, the first save on such a disk makes it there. `refusal` is why the key file beside the memory gave no key.
   */
  private async keyInHome(keyFile: string, create: boolean, refusal: unknown): Promise<Buffer | undefined> {
    if (!missing(refusal) && !(refusal instanceof MemoryFileKeyError)) return undefined;
    const store = await resolveStoreTarget(this.filePath);
    const sealed = await this.storeIsSealed();
    if (sealed) {
      const id = sealedMemoryFileKeyId(await readStoreDocumentNoFollow(store));
      if (!isKeyId(id)) return undefined;
      const key = await readHomeKey(id);
      if (key === undefined && missing(refusal) && await rightsAreFixed(keyFile)) throw new MemoryFileKeyError("key_missing", keyIsNotHere(id), keyFile);
      return key;
    }
    if (!create || (!missing(refusal) && await exists(`${store}.tombstones.json`))) return undefined; // that file is sealed with the key beside it
    await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    if (!(await rightsAreFixed(keyFile))) return undefined;
    try {
      return await firstHomeKey(store);
    } catch (error) {
      throw error instanceof MemoryFileKeyError ? error : new MemoryFileKeyError("key_invalid", noPlaceForKey("and its key could not be saved in the Omega home either, so nothing was saved"), keyFile);
    }
  }

  /**
   * @internal Copies the key file beside the sealed memory at `filePath`, which other users can read, into the Omega home, and gives the two names; undefined
   * when there is nothing to copy: the home has it, or the key does not open this memory. The caller has asked whether the disk gives every file the same
   * rights, and whether the memory may be used at all: one that came with a project nobody trusts must not get here.
   */
  static async keepKeyInHome(filePath: string): Promise<{ readonly beside: string; readonly kept: string } | undefined> {
    const store = await resolveStoreTarget(filePath), raw = await readStoreDocumentNoFollow(store), id = sealedMemoryFileKeyId(raw);
    if (!isKeyId(id) || await exists(homeKeyFile(id))) return undefined;
    const beside = await new MemoryFileCipher(filePath).defaultKeyFile(), { bytes, stats } = await readStoreFileDescriptor(beside, { allowHardlink: false });
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return undefined;
    const key = decodeKey(bytes.toString("utf8"), "the key file", beside);
    if (keyId(key) !== id) return undefined;
    await new MemoryFileCipher(filePath, { key }).open(raw); // it opens this memory, or this throws
    const kept = writeHomeKey(id, key.toString("base64"));
    if (!claimKey(store, id)) {
      const earlier = claimedKeyId(store); // of a memory that was here before this one
      if (earlier !== undefined && earlier !== id) { dropClaim(store, earlier); claimKey(store, id); }
    }
    return { beside, kept };
  }

  /** Whether {@link resolved} may create the key. */
  private resolvedMayCreate = false;

  /** One lookup of the key, begun when `running` (one that may not create it) has failed, so there is never more than one that creates. */
  private lookUpKey(create: boolean, running: Promise<Buffer> | undefined): Promise<Buffer> {
    this.resolvedMayCreate = create;
    // A key is on disk before any sealed byte. So when a file is sealed and its key was missing, another writer may have made both in between: look once more.
    const look = (): Promise<Buffer> => this.resolveKey(create).catch((error: unknown) => {
      if (create && error instanceof MemoryFileKeyError && error.code === "key_missing") return this.resolveKey(create);
      throw error;
    });
    const lookup: Promise<Buffer> = (running === undefined ? look() : running.catch(look)).then(
      (key) => (this.keyBuffer = key),
      (error: unknown) => { if (this.resolved === lookup) this.resolved = undefined; throw error; }
    );
    return lookup;
  }
}

/**
 * The text of an existing keyfile, after checking that only its owner can use it: no group or other permission bits,
 * and owned by the process user. Windows has no `getuid` and no POSIX mode bits, so the check is skipped there.
 */
async function readKeyFile(keyFile: string, noFollow = false): Promise<string> {
  if (noFollow) return await readKeyFileNoFollow(keyFile);
  const handle = await open(keyFile, CONFIGURED_KEY_READ_FLAGS); // a configured keyFile follows a symlink (a deployment secret mount); see `refuseConfiguredKeyFile`
  try {
    const stats = await configuredKeyStats(keyFile, handle); if (typeof process.getuid === "function" && process.platform !== "win32") await refuseSharedKeyFile(keyFile, stats);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Throw when the keyfile's `stats` show group or other permission bits, or an owner other than the process user. */
async function refuseSharedKeyFile(keyFile: string, info: { readonly mode: number; readonly uid: number }): Promise<void> {
  if (process.platform === "win32") return;
  if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    if (info.uid === process.getuid?.() && await rightsAreFixed(keyFile)) throw new MemoryFileKeyError("key_invalid", KEY_ON_DISK_WITH_FIXED_RIGHTS, keyFile);
    throw new MemoryFileKeyError("key_invalid", "The memory key file is readable by other users or is owned by another user. Run chmod 600 on it (as its owner) before it is used.", keyFile);
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** `options.encryption` as a `FileMemoryStore` reads it: the options' own data property only. */
export function memoryFileEncryptionOption(options: object | undefined): FileMemoryEncryption | undefined {
  const value = options === undefined ? undefined : ownDataField(options, "encryption");
  return value === false ? false : value !== null && typeof value === "object" ? (value as FileMemoryEncryptionKeySource) : undefined;
}

/** `options.migratePlaintext` as a `FileMemoryStore` reads it: the options' own data property, `true` only. */
export function memoryFilePlaintextMigrationOption(options: object | undefined): boolean {
  return options !== undefined && ownDataField(options, "migratePlaintext") === true;
}

/** A data property's value, never an accessor's result and never an inherited value. */
function ownDataField(source: object, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, name);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

// The tombstone sidecar's seal (`memory-tombstones.ts`), appended so that no cited line above moves.
/** The purpose bound into a sealed tombstone sidecar's associated data. */
const SIDECAR_PURPOSE = "tombstones";

/** A document identity as an envelope may carry it: 32 lowercase hex digits. Anything else is no identity. */
function validDocumentId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value) ? value : undefined;
}

/**
 * The associated data of a sealed tombstone sidecar: the document's associated data, the purpose and the store's key id, so a
 * document ciphertext does not open as a sidecar and a sidecar does not open as the document. The rest names the document:
 * - a sidecar sealed by this release binds the document's random identity (see {@link Envelope.documentId}), which a move, a copy
 *   and a restore keep and no other document shares, so the sidecar of another document does not open beside this one, whatever
 *   file name or path either has;
 * - a sidecar an earlier release sealed binds the document's file name (`documentId` undefined). Such a sidecar still opens beside
 *   the document it was named from and is re-sealed bound to the identity at the next locked write.
 */
function sidecarAad(key: Buffer, documentPath: string, documentId: string | undefined): Buffer {
  const document = documentId === undefined ? [path.basename(documentPath)] : ["document-id", documentId];
  return Buffer.from(JSON.stringify([AAD.toString("utf8"), SIDECAR_PURPOSE, keyId(key), ...document]), "utf8");
}

/**
 * @internal Seal a tombstone sidecar's text with the store's key: the document's envelope with its own IV, bound to the store, the
 * purpose "tombstones" and the document: by its identity when `documentId` is given (and written into the envelope), else, in the
 * form an earlier release wrote, by the document's file name.
 */
export function sealMemoryTombstoneSidecar(key: Buffer, documentPath: string, plain: string, documentId?: string): string {
  const bound = validDocumentId(documentId);
  if (documentId !== undefined && bound === undefined) throw new TypeError("A document identity is 32 lowercase hex digits.");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(sidecarAad(key, documentPath, bound));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const envelope: Envelope = {
    omegaMemoryEncrypted: 1, alg: ALGORITHM, keyId: keyId(key),
    iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"),
    ...(bound === undefined ? {} : { documentId: bound })
  };
  return `${JSON.stringify(envelope)}\n`;
}

/** @internal The key id a sealed envelope names, or `undefined` for text that is not one. */
export function sealedMemoryFileKeyId(raw: string): string | undefined {
  if (!isSealedMemoryFile(raw)) return undefined;
  const named = (JSON.parse(raw) as Partial<Envelope>).keyId;
  return typeof named === "string" ? named : undefined;
}

/** @internal The document identity a sealed envelope carries, or `undefined` for text that is not one or carries none (a sidecar of an earlier release). */
export function sealedMemoryFileDocumentId(raw: string): string | undefined {
  if (!isSealedMemoryFile(raw)) return undefined;
  return validDocumentId((JSON.parse(raw) as Partial<Envelope>).documentId);
}

/** @internal The key id of `key`, as an envelope names it. */
export function memoryFileKeyId(key: Buffer): string {
  return keyId(key);
}

/**
 * @internal Open a sealed tombstone sidecar. Throws {@link MemoryFileKeyError}: `key_mismatch` for another key, `sealed_damaged`
 * for an envelope that does not authenticate as this store's sidecar (a document ciphertext, another document's sidecar, a change).
 * An envelope that carries a document identity opens only for a document with that identity (`documentId`); one that carries none
 * (an earlier release) opens under the document's file name.
 */
export function openMemoryTombstoneSidecar(key: Buffer, documentPath: string, raw: string, sidecarPath: string, documentId?: string): string {
  const envelope = JSON.parse(raw) as Partial<Envelope>;
  if (envelope.omegaMemoryEncrypted !== 1 || envelope.alg !== ALGORITHM || typeof envelope.iv !== "string"
    || typeof envelope.tag !== "string" || typeof envelope.data !== "string" || typeof envelope.keyId !== "string") {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed tombstone file is in a shape this release does not read.", sidecarPath);
  }
  if (keyId(key) !== envelope.keyId) {
    throw new MemoryFileKeyError("key_mismatch", `The tombstone file is sealed with a different key (id ${envelope.keyId}) than the store's (id ${keyId(key)}).`, sidecarPath);
  }
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed tombstone file did not authenticate: its iv or tag has the wrong length.", sidecarPath);
  }
  const named = validDocumentId(envelope.documentId);
  if (envelope.documentId !== undefined && named === undefined) {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed tombstone file is in a shape this release does not read.", sidecarPath);
  }
  if (named !== undefined && named !== documentId) {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed tombstone file belongs to another document: it names a document identity this document does not have.", sidecarPath);
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(sidecarAad(key, documentPath, named));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed tombstone file did not authenticate as this store's tombstone file: it was changed, damaged, or belongs to another document.", sidecarPath);
  }
}

// ---- R6-F-D: the keyfile temp is held while its writer lives ----
import { HeldStoreDirectory, holdStoreTemp, releaseStoreTemp } from "../store-file-write.js"; import { onceFileIsFree } from "../windows-open-file.js";

// ---- R6 R5-P3-a: the default key file is opened without following a link ----
import { readStoreFileDescriptor } from "../store-file-read.js"; import { readStoreDocumentNoFollow } from "../memory-file-durability.js"; // R6 P1-1: the document read refuses a second hard link

/**
 * Read the default key file (the one beside the store, checked by `refuseLinkedDocument`) through the store's no-follow read (`readStoreFileDescriptor`):
 * a link planted after that check is refused (value-free, a read wording), not read through, and the descriptor must be a regular file with one name
 * (R6 P1-1: a second hard link is refused, `target_is_hardlinked`, as it may be another store's key). Its owner and mode are checked on that descriptor's
 * `fstat`. A configured `keyFile` is opened as named.
 */
async function readKeyFileNoFollow(keyFile: string): Promise<string> {
  const { bytes, stats } = await readStoreFileDescriptor(keyFile, { allowHardlink: false }).catch((refusal: unknown) => readKeyFileBeingPublished(keyFile, refusal));
  if (typeof process.getuid === "function" && process.platform !== "win32") await refuseSharedKeyFile(keyFile, stats);
  return bytes.toString("utf8");
}

// ---- R6 P1-1: a configured keyFile resolves to a regular file with one name ----
import { constants as fsConstants } from "node:fs";
import { StoreFileRefusedError } from "../store-file-write.js";

/** The flags of a configured keyFile's open: it follows a symlink (a secret mount is one); `O_NONBLOCK` makes the open of a FIFO return at once, and the fstat check refuses it. */
const CONFIGURED_KEY_READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK;

/**
 * Refuse a configured keyFile whose resolved target is not a regular file (`target_is_not_a_file`) or has a second hard link (`target_is_hardlinked`),
 * value-free and in a read wording, checked on the opened descriptor's `fstat`. A symlink at the configured name is followed: deployment secret mounts
 * (a Kubernetes secret volume) are symlinks, and where the configured name points is the deployment's responsibility.
 */
function refuseConfiguredKeyFile(stats: { isFile(): boolean; readonly nlink: number }): void {
  if (!stats.isFile()) throw new StoreFileRefusedError("target_is_not_a_file", "read");
  if (stats.nlink > 1) throw new StoreFileRefusedError("target_is_hardlinked", "read");
}

/**
 * The configured `keyFile`, named in the real folder when its folder is a link: the deployment's own choice, like a link at the key's name on a read.
 * The folder is resolved here, once, and the write holds the real one, so a link that takes its place meanwhile gets no key. The name itself is not
 * resolved. The key file beside a store does not come here: its folder is the store's resolved root.
 */
async function inConfiguredFolder(keyFile: string): Promise<string> {
  const folder = path.dirname(keyFile);
  return (await lstat(folder)).isSymbolicLink() ? path.join(await realpath(folder), path.basename(keyFile)) : keyFile;
}

// ---- A key file that another writer is putting in place ----
import { lstat, readdir, realpath } from "node:fs/promises";

/**
 * `writeKeyFileDurably` links a whole temp to the key's name and then removes the temp, so for a moment (for good, when the process ends there) the key
 * has a second name. That one name is accepted: `<key file>.<pid>.<12 hex digits>.tmp`, in the same directory, of the same file. Any other second name, or
 * a third one, is refused as before.
 */
async function readKeyFileBeingPublished(keyFile: string, refusal: unknown): Promise<Awaited<ReturnType<typeof readStoreFileDescriptor>>> {
  if (!(refusal instanceof StoreFileRefusedError) || refusal.reason !== "target_is_hardlinked") throw refusal;
  const read = await readStoreFileDescriptor(keyFile, { allowHardlink: true }), { dev, ino, nlink } = read.stats;
  if (nlink === 1) return read; // the temp is gone
  if (nlink === 2 && await hasPublishingTemp(keyFile, dev, ino)) return read;
  return await readStoreFileDescriptor(keyFile, { allowHardlink: false }); // removed while this looked, or refused
}

/** Whether the temp that `writeKeyFileDurably` links to `keyFile` is there and is the file `dev`/`ino`. */
async function hasPublishingTemp(keyFile: string, dev: unknown, ino: unknown): Promise<boolean> {
  const directory = path.dirname(keyFile), name = path.basename(keyFile);
  for (const entry of await readdir(directory).catch(() => [] as string[])) {
    if (!entry.startsWith(name) || !/^\.\d+\.[0-9a-f]{12}\.tmp$/.test(entry.slice(name.length))) continue;
    const temp = await lstat(path.join(directory, entry)).catch(() => undefined);
    if (temp?.isFile() === true && temp.dev === dev && temp.ino === ino) return true;
  }
  return false;
}

/** The stats of an opened configured keyFile, or the refusal ({@link refuseConfiguredKeyFile}); the temp of a key that is being put in place is accepted. */
async function configuredKeyStats(keyFile: string, handle: Awaited<ReturnType<typeof open>>) {
  const stats = await handle.stat();
  if (stats.isFile() && stats.nlink === 2 && await hasPublishingTemp(await realpath(keyFile), stats.dev, stats.ino)) return stats;
  const now = await handle.stat(); refuseConfiguredKeyFile(now); // the temp can be removed while this looked
  return now;
}

// ---- A filesystem without hard links ----
import { writeFileExclusively } from "../memory-file-lock.js";
import { pinnedWriteOptions, StoreDirectoryPin } from "../store-file-write.js";

/** Write the key file under its lock in the directory `held` holds: a directory that took its place gets neither a lock, a temp nor a key. */
async function writeKeyUnderLock(held: HeldStoreDirectory, keyFile: string, text: () => Promise<string>): Promise<void> {
  const pin = new StoreDirectoryPin(await realpath(path.dirname(keyFile)));
  try {
    held.refuseOtherThan(pin.identitySync());
    await writeFileExclusively(path.join(pin.directory, path.basename(keyFile)), text, pinnedWriteOptions(() => pin));
  } finally { pin.release(); }
}

/** The text of a new key file, or `EEXIST` when another writer made one first. */
async function keyFileText(published: string, key: Buffer): Promise<string> {
  if (await exists(published)) throw Object.assign(new Error("EEXIST: key file exists"), { code: "EEXIST" });
  return `${key.toString("base64")}\n`;
}
/** A FAT disk gives every file the permissions it was mounted with. A key that others can read there would be refused at its next use, and with it the memory. */
function refuseKeyOthersCanRead(keyFile: string, made: { readonly mode: number }): void {
  if (process.platform === "win32" || (made.mode & 0o077) === 0) return;
  throw new MemoryFileKeyError("key_invalid", noPlaceForKey("and nothing was saved"), keyFile);
}

// ---- a disk that gives every file the same rights (FAT, NTFS): chmod changes nothing there ----
const KEY_ON_DISK_WITH_FIXED_RIGHTS =
  "The memory key file is on a disk that gives every file the same rights, so other users can read it and chmod does not change that. " +
  `Nothing is lost. To use this memory, start Omega with ${MEMORY_FILE_KEY_ENV}="$(cat <key file>)", where <key file> is usually the name of the memory file with .key at its end, ` +
  "or move both files to an ordinary disk and run chmod 600 on the key file there.";

/**
 * Whether the disk of the key file cannot keep a file private. A new empty file beside it is asked, and removed again;
 * the key file itself is never changed, because another Omega may be reading it. Without an answer, the disk counts as an ordinary one.
 */
async function rightsAreFixed(keyFile: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  let probe: string | undefined;
  try {
    const name = path.join(await realpath(keyFile).then(path.dirname, () => realpath(path.dirname(keyFile))), `.omega-rights-${randomBytes(12).toString("hex")}`);
    const handle = await open(name, "wx", 0o600);
    probe = name;
    try {
      return ((await handle.stat()).mode & 0o077) !== 0;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  } finally {
    if (probe !== undefined) await rm(probe, { force: true }).catch(() => undefined);
  }
}

// ---- the key of a memory on such a disk is in the Omega home ----
import { claimedKeyId, claimKey, dropClaim, homeKeyFile, isKeyId, writeHomeKey } from "../memory-home-keys.js";

const noPlaceForKey = (what: string): string =>
  `This disk gives every file the same rights, so it cannot keep the memory's key file private, ${what}. Keep the memory on an ordinary disk, or give it a key of your own in ${MEMORY_FILE_KEY_ENV}, the same one at every start: 32 bytes as base64, for example from \`openssl rand -base64 32\`.`;

/** For a disk that was taken to another computer. */
const keyIsNotHere = (id: string): string =>
  `The key of this memory is not on this computer. Nothing is lost: the key is on the computer where the memory was made, in the Omega home (usually ~/.omega) as memory-store-keys/${id}.key. ` +
  `Copy that file to the same place on this computer, or start Omega with ${MEMORY_FILE_KEY_ENV} set to the text in that file.`;

/** The key `id` from the Omega home, or undefined. A home on a disk that gives every file the same rights keeps it as well as that disk can. */
async function readHomeKey(id: string): Promise<Buffer | undefined> {
  const file = homeKeyFile(id);
  const read = await readStoreFileDescriptor(file, { allowHardlink: false }).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (read === undefined) return undefined;
  const ours = typeof process.getuid !== "function" || read.stats.uid === process.getuid();
  if (!ours || ((read.stats.mode & 0o077) !== 0 && !(await rightsAreFixed(file)))) await refuseSharedKeyFile(file, read.stats);
  const key = decodeKey(read.bytes.toString("utf8"), "the key file in the Omega home", file);
  if (keyId(key) !== id) throw new MemoryFileKeyError("key_invalid", "The key file of this memory in the Omega home holds another key.", file);
  return key;
}

/** The key of the first save at `store`: the one another process has just made there, else a new one. */
async function firstHomeKey(store: string): Promise<Buffer> {
  for (let tries = 0; tries < 5; tries += 1) {
    const claimed = claimedKeyId(store);
    if (claimed !== undefined) {
      const key = await readHomeKey(claimed);
      if (key !== undefined) return key;
      dropClaim(store, claimed); // its key was removed, and no memory is sealed with it here
    }
    const fresh = randomBytes(KEY_BYTES), id = keyId(fresh), file = writeHomeKey(id, fresh.toString("base64")); // the key is there before anything names it
    if (claimKey(store, id)) return fresh;
    await rm(file, { force: true });
  }
  throw new Error("no key could be made");
}
