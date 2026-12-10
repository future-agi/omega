// The mask set the servers of one deployment share through its run store URL, never in clear. A value one server masks (a
// manifest env value, or one a worker announced) is stored here encrypted, so a server of another revision that streams or
// reads a run the first one executed masks it too. The key is the deployment's own (OMEGA_RUN_STORE_MASK_KEY, minted once by
// the deployer and handed to each revision by env name): it is never written to this database.
//
//   value_id   = HMAC-SHA256(K_id, aad, exact, value): the row's identity, so a value is stored once (a keyed digest, not a
//                plain hash a short secret could be found from)
//   ciphertext = AES-256-GCM(K_enc, value) with a random 96-bit nonce and the AAD below, followed by its 16-byte tag
//   aad        = "studio_secret_masks/v1" and the deployment name: a row cannot be moved to another deployment or reused
//   K_enc, K_id: HKDF-SHA256 of the 32-byte key
//
// Writes are queued and fail closed: every write of run content on this server awaits `barrier()` first (postgres-connection.ts
// barrierPool), which throws while a queued mask could not be stored, so no event or checkpoint is stored before the mask of a
// value it may carry. Reads load the whole set (`load()`): a server reloads it before it sends stored run content.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { openPostgresPool, postgresSchemaName, type PostgresPool } from "./postgres-connection.js";

/** The environment variable that carries the deployment's mask key to each of its servers. */
export const MASK_KEY_ENV = "OMEGA_RUN_STORE_MASK_KEY";
const PURPOSE = "studio_secret_masks/v1";
const KEY_BYTES = 32, NONCE_BYTES = 12, TAG_BYTES = 16;

/** Thrown for a key that is not 32 bytes; its message never carries the value. */
export class StudioMaskKeyError extends Error {
  constructor() {
    super(`${MASK_KEY_ENV} must be 32 bytes, written as 64 hexadecimal characters or as base64.`);
    this.name = "StudioMaskKeyError";
  }
}

/** A new mask key, as the deployer writes it: 64 hexadecimal characters. */
export function mintStudioMaskKey(): string {
  return randomBytes(KEY_BYTES).toString("hex");
}

/** The key's 32 bytes from its text (64 hex characters, or base64 / base64url of 32 bytes). */
export function parseStudioMaskKey(text: string): Buffer {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(trimmed)) {
    // Node's base64 decoder reads the url-safe alphabet too.
    const bytes = Buffer.from(trimmed, "base64");
    if (bytes.length === KEY_BYTES) return bytes;
  }
  throw new StudioMaskKeyError();
}

/** The mask scope every server of `deployment` holding `key` writes on the runs it executes (what PostgresStudioSharedMasks uses). */
export function studioSharedMaskScope(key: Buffer, deployment: string): string {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new StudioMaskKeyError();
  const idKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `${PURPOSE}/id`, KEY_BYTES));
  return `masks:${createHmac("sha256", idKey).update(Buffer.from(`${PURPOSE}\n${deployment}`, "utf8")).update("\nscope").digest("hex").slice(0, 32)}`;
}

/** The masks a load read: the values (and the inline-floor ones), and how many of this deployment's rows did not decrypt. */
export interface StudioLoadedMasks {
  readonly values: readonly string[];
  readonly exactValues: readonly string[];
  /** Rows of this deployment that did not decrypt with this key (counted, never named). */
  readonly undecryptable: number;
}

/** The shared mask set as Studio uses it (one per server process). */
export interface StudioSharedMasks {
  /** A scope every server holding this key shares: written on each run this server executes (runs/postgres-run-index.ts mask_scope). */
  maskScope(): string;
  /** Queues values to store; never throws (a failure is held until `barrier()`). */
  persist(values: readonly string[], exactValues?: readonly string[]): void;
  /** Resolves once every queued value is stored; throws, value-free, while one cannot be stored (it is retried on each call). */
  barrier(): Promise<void>;
  /** Every value of this deployment's set, decrypted in memory. */
  load(): Promise<StudioLoadedMasks>;
  /** Removes this deployment's rows (the deployment is being removed). */
  deleteAll(): Promise<number>;
  close(): Promise<void>;
}

interface PendingRow { readonly valueId: Buffer; readonly exact: boolean; readonly nonce: Buffer; readonly ciphertext: Buffer }

/** The shared mask set of `deployment` on the run store in `schema`, with its own small pool (so a write that waits on it never starves). */
export class PostgresStudioSharedMasks implements StudioSharedMasks {
  private readonly scopeName: string;
  private readonly encKey: Buffer;
  private readonly idKey: Buffer;
  private readonly aad: Buffer;
  /** Value ids already stored (or queued) by this process: each value is written once. */
  private readonly stored = new Set<string>();
  private queue: PendingRow[] = [];
  private failed: PendingRow[] = [];
  private flushing: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly pool: PostgresPool, key: Buffer, private readonly deployment: string) {
    if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new StudioMaskKeyError();
    if (typeof deployment !== "string" || deployment.length === 0) throw new Error("The shared mask set needs its deployment's name.");
    this.encKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `${PURPOSE}/enc`, KEY_BYTES));
    this.idKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `${PURPOSE}/id`, KEY_BYTES));
    this.aad = Buffer.from(`${PURPOSE}\n${deployment}`, "utf8");
    this.scopeName = studioSharedMaskScope(key, deployment);
  }

  maskScope(): string { return this.scopeName; }

  persist(values: readonly string[], exactValues: readonly string[] = []): void {
    if (this.closed) return;
    const rows: PendingRow[] = [];
    for (const [list, exact] of [[values, false], [exactValues, true]] as const) {
      for (const value of list) {
        if (typeof value !== "string" || value.length === 0) continue;
        const valueId = this.valueId(value, exact);
        const id = `${exact ? "e" : "o"}:${valueId.toString("hex")}`;
        if (this.stored.has(id)) continue;
        this.stored.add(id);
        rows.push({ valueId, exact, ...this.seal(value) });
      }
    }
    if (rows.length === 0) return;
    this.queue.push(...rows);
    this.kick();
  }

  async barrier(): Promise<void> {
    if (this.flushing !== undefined) await this.flushing;
    if (this.failed.length > 0) {
      // Retried here, so one failed write does not hold every later one forever.
      const retry = this.failed;
      this.failed = [];
      try { await this.insert(retry); }
      catch { this.failed.push(...retry); }
    }
    if (this.failed.length > 0) throw new Error("Studio could not store a secret mask in the run store, so it stored nothing that could carry the value.");
  }

  async load(): Promise<StudioLoadedMasks> {
    const result = await this.pool.query("SELECT exact, nonce, ciphertext FROM studio_secret_masks WHERE deployment = $1", [this.deployment]);
    const values: string[] = [], exactValues: string[] = [];
    let undecryptable = 0;
    for (const row of result.rows) {
      const nonce = row.nonce, ciphertext = row.ciphertext;
      const value = Buffer.isBuffer(nonce) && Buffer.isBuffer(ciphertext) ? this.open(nonce, ciphertext) : undefined;
      if (value === undefined) { undecryptable += 1; continue; }
      const exact = row.exact === true;
      (exact ? exactValues : values).push(value);
      // Already in the set: this process never writes it again.
      this.stored.add(`${exact ? "e" : "o"}:${this.valueId(value, exact).toString("hex")}`);
    }
    return { values, exactValues, undecryptable };
  }

  async deleteAll(): Promise<number> {
    return (await this.pool.query("DELETE FROM studio_secret_masks WHERE deployment = $1", [this.deployment])).rowCount ?? 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flushing?.catch(() => undefined);
    await this.pool.end();
  }

  private valueId(value: string, exact: boolean): Buffer {
    return createHmac("sha256", this.idKey).update(this.aad).update(exact ? "\ne\n" : "\no\n").update(value, "utf8").digest();
  }

  private seal(value: string): { readonly nonce: Buffer; readonly ciphertext: Buffer } {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, nonce);
    cipher.setAAD(this.aad);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { nonce, ciphertext };
  }

  private open(nonce: Buffer, ciphertext: Buffer): string | undefined {
    if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.encKey, nonce, { authTagLength: 16 });
      decipher.setAAD(this.aad);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES));
      return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_BYTES)), decipher.final()]).toString("utf8");
    } catch { return undefined; }
  }

  private kick(): void {
    if (this.flushing !== undefined) return;
    this.flushing = (async () => {
      try {
        while (this.queue.length > 0) {
          const batch = this.queue;
          this.queue = [];
          try { await this.insert(batch); }
          catch { this.failed.push(...batch); }
        }
      } finally { this.flushing = undefined; }
    })();
  }

  private async insert(rows: readonly PendingRow[]): Promise<void> {
    if (rows.length === 0) return;
    const values: unknown[] = [], tuples: string[] = [];
    for (const row of rows) {
      const n = values.length;
      tuples.push(`($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5})`);
      values.push(this.deployment, row.valueId, row.exact, row.nonce, row.ciphertext);
    }
    await this.pool.query(`INSERT INTO studio_secret_masks (deployment, value_id, exact, nonce, ciphertext) VALUES ${tuples.join(", ")}
      ON CONFLICT (deployment, value_id, exact) DO NOTHING`, values);
  }
}

/** Opens the shared mask set of `deployment` on the run store at `url` (schema `schema`), on a pool of its own. */
export async function openPostgresStudioSharedMasks(url: string, schema: string, key: Buffer, deployment: string): Promise<PostgresStudioSharedMasks> {
  const pool = await openPostgresPool(url, postgresSchemaName(schema), 2);
  try { return new PostgresStudioSharedMasks(pool, key, deployment); }
  catch (error) { await pool.end().catch(() => undefined); throw error; }
}

/**
 * The migration that adds the shared mask set and each run's mask scope (the masks its executing servers used), and pins the
 * trigger functions' search_path to the store's schema (they ran with the caller's otherwise).
 */
export const SECRET_MASKS_MIGRATION = `
  CREATE TABLE studio_secret_masks (
    deployment text COLLATE "C" NOT NULL,
    value_id bytea NOT NULL,
    exact boolean NOT NULL,
    nonce bytea NOT NULL,
    ciphertext bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (deployment, value_id, exact)
  );
  ALTER TABLE studio_runs ADD COLUMN mask_scope text;
  DO $masks$ BEGIN
    EXECUTE format('ALTER FUNCTION studio_cron_run_evidence() SET search_path = %I, pg_temp', current_schema());
    EXECUTE format('ALTER FUNCTION studio_admission_ledger_append_only() SET search_path = %I, pg_temp', current_schema());
    EXECUTE format('ALTER FUNCTION studio_admission_ledgered() SET search_path = %I, pg_temp', current_schema());
  END $masks$;
`;
