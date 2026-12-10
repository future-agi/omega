// Prompt versions in the dev store: one concern. A prompt is a row set keyed by (stamp key, prompt id): its versions are only ever
// inserted, never updated, and a tag is a movable pointer to one of them. The stamp key is the canonical serialisation of the
// scope (or the creating write's stamp) the prompt belongs to, `{}` for no scope, so two scopes can each hold the same prompt id
// and a version id resolves only inside the caller's key. Every write runs in one IMMEDIATE transaction, so the check of the
// latest version and the append are one step and two pushes on the same version cannot both win.

import { createPromptVersion, promptVersionToJson, type JsonObject, type PromptVersion } from "@omega/core";
import { invalidPrompt, StudioProtocolError, type StudioPromptSummary, type StudioPromptTagPointer, type StudioPromptVersion, type StudioPromptVersionRequest } from "@omega/studio-protocol";
import { findSecret, refusedShape, secretInPrompt } from "./secret-shapes.js";
import { sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";

/** The key of prompts nobody scoped: written without handlers or by an unscoped caller. */
export const UNSTAMPED_PROMPT_KEY = "{}";

/** A stamp or scope as its canonical key: own entries in sorted key order; none is the unstamped key. */
export function promptStampKey(record: Readonly<Record<string, string>> | undefined): string {
  if (record === undefined || Object.keys(record).length === 0) return UNSTAMPED_PROMPT_KEY;
  // Primitives only go through JSON.stringify, so no inherited toJSON can change a key.
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(record[key])}`).join(",")}}`;
}

export function setupPromptSchema(db: SqliteConnection): void {
  // Additive (schema 1 kept): prompt versions and tag pointers, both keyed by the stamp key; code before this change ignores them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_prompt_versions (
      stamp_key TEXT NOT NULL,
      prompt_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      version_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      stamp_json TEXT,
      version_json TEXT NOT NULL,
      PRIMARY KEY (stamp_key, prompt_id, version)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS studio_prompt_versions_by_id ON studio_prompt_versions (stamp_key, prompt_id, version_id);
    CREATE TABLE IF NOT EXISTS studio_prompt_tags (
      stamp_key TEXT NOT NULL,
      prompt_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      version_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (stamp_key, prompt_id, tag)
    ) WITHOUT ROWID;
  `);
}

const notFound = (promptId: string) => new StudioProtocolError("prompt_not_found", "No prompt has this id.", 404, { promptId });
const noVersion = (promptId: string, what: string) => new StudioProtocolError("version_not_found", `No version matches ${what}.`, 404, { promptId });

/** The answer of a push: the version and whether it was written. */
export interface StudioPromptPush { readonly version: StudioPromptVersion; readonly created: boolean }

function versionOf(row: { readonly version_json?: unknown } | undefined): StudioPromptVersion | undefined {
  return row === undefined ? undefined : JSON.parse(String(row.version_json)) as StudioPromptVersion;
}
const encodeCursor = (value: string | number): string => Buffer.from(JSON.stringify([value])).toString("base64url");
function decodeCursor(cursor: string, kind: "number" | "string"): string | number {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === kind) return value[0] as string | number;
  } catch { /* falls through to the refusal */ }
  throw invalidPrompt("$.cursor", "is not a cursor this server gave");
}

export class StudioPromptStore {
  constructor(private readonly db: SqliteConnection) {}

  /**
   * Appends the next version of `promptId` under `key`, or answers the latest version when the content matches it. A
   * `previousVersionId` that is not the latest (null or absent when versions exist) is a 409 naming the latest; nothing is written.
   */
  push(key: string, stamp: Readonly<Record<string, string>> | undefined, promptId: string, request: StudioPromptVersionRequest, authorId: string, at: string): StudioPromptPush {
    const found = findSecret(promptId, request);
    if (found !== undefined) throw secretInPrompt(found.field, found.shape);
    return sqliteTransaction(this.db, () => {
      const row = this.db.prepare("SELECT version_json FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id = ? ORDER BY version DESC LIMIT 1").get(key, promptId);
      const latest = versionOf(row);
      const claimed = request.previousVersionId ?? null;
      if ((latest === undefined && claimed !== null) || (latest !== undefined && claimed !== latest.id)) {
        throw new StudioProtocolError("version_conflict", "previousVersionId is not the latest version of this prompt; nothing was written.", 409,
          latest === undefined ? {} : { latestVersionId: latest.id });
      }
      let built: PromptVersion;
      try {
        built = createPromptVersion({
          promptId, name: request.name, role: request.role, template: request.template, variables: request.variables as never, authorId,
          ...(request.model === undefined ? {} : { model: request.model }), ...(request.label === undefined ? {} : { label: request.label }),
          ...(request.tags === undefined ? {} : { tags: request.tags }), ...(request.metadata === undefined ? {} : { metadata: request.metadata as JsonObject }),
          ...(latest === undefined ? {} : { previousVersionId: latest.id })
        }, latest as PromptVersion | undefined, { createdAt: at });
      } catch (error) {
        throw invalidPrompt("$", error instanceof Error ? error.message : "the prompt is not valid");
      }
      if (latest !== undefined && built.fingerprint === latest.fingerprint) return { version: latest, created: false };
      const json = promptVersionToJson(built);
      this.db.prepare(`INSERT INTO studio_prompt_versions (stamp_key, prompt_id, version, version_id, fingerprint, name, created_at, stamp_json, version_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, promptId, built.version, built.id, built.fingerprint, built.name, built.createdAt,
        stamp === undefined || Object.keys(stamp).length === 0 ? null : JSON.stringify(stamp), JSON.stringify(json));
      return { version: json as unknown as StudioPromptVersion, created: true };
    });
  }

  /** Whether the prompt has a version under the key. */
  has(key: string, promptId: string): boolean {
    return this.db.prepare("SELECT 1 FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id = ? LIMIT 1").get(key, promptId) !== undefined;
  }

  /** The prompt's versions newest first; the cursor is the version the previous page ended at. */
  versions(key: string, promptId: string, limit: number, cursor?: string): { readonly items: StudioPromptVersion[]; readonly nextCursor: string | null } {
    if (!this.has(key, promptId)) throw notFound(promptId);
    const before = cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(decodeCursor(cursor, "number"));
    const rows = this.db.prepare("SELECT version, version_json FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id = ? AND version < ? ORDER BY version DESC LIMIT ?").all(key, promptId, before, limit + 1);
    const page = rows.slice(0, limit);
    return { items: page.map((row) => versionOf(row)!), nextCursor: rows.length > limit ? encodeCursor(Number(page[page.length - 1]!.version)) : null };
  }

  /** One version by id, or the newest with `latest`. */
  version(key: string, promptId: string, versionId: string): StudioPromptVersion {
    if (!this.has(key, promptId)) throw notFound(promptId);
    const row = versionId === "latest"
      ? this.db.prepare("SELECT version_json FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id = ? ORDER BY version DESC LIMIT 1").get(key, promptId)
      : this.db.prepare("SELECT version_json FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id = ? AND version_id = ?").get(key, promptId, versionId);
    const found = versionOf(row);
    if (found === undefined) throw noVersion(promptId, "this version id");
    return found;
  }

  /** The version a tag points at. */
  tagged(key: string, promptId: string, tag: string): StudioPromptVersion {
    if (!this.has(key, promptId)) throw notFound(promptId);
    const pointer = this.db.prepare("SELECT version_id FROM studio_prompt_tags WHERE stamp_key = ? AND prompt_id = ? AND tag = ?").get(key, promptId, tag);
    if (pointer === undefined) throw noVersion(promptId, "this tag");
    return this.version(key, promptId, String(pointer.version_id));
  }

  /** The prompt's tag pointers by tag name, each with the time it last moved. */
  tags(key: string, promptId: string): StudioPromptTagPointer[] {
    if (!this.has(key, promptId)) throw notFound(promptId);
    return this.db.prepare("SELECT tag, version_id, updated_at FROM studio_prompt_tags WHERE stamp_key = ? AND prompt_id = ? ORDER BY tag").all(key, promptId)
      .map((row) => ({ tag: String(row.tag), versionId: String(row.version_id), updatedAt: String(row.updated_at) }));
  }

  /** Moves the tag to one of the prompt's versions. */
  setTag(key: string, promptId: string, tag: string, versionId: string, at: string): void {
    const shape = refusedShape(tag);
    if (shape !== undefined) throw secretInPrompt("tag", shape);
    sqliteTransaction(this.db, () => {
      if (!this.has(key, promptId)) throw notFound(promptId);
      if (this.db.prepare("SELECT 1 FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id = ? AND version_id = ?").get(key, promptId, versionId) === undefined) throw noVersion(promptId, "this version id");
      this.db.prepare(`INSERT INTO studio_prompt_tags (stamp_key, prompt_id, tag, version_id, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (stamp_key, prompt_id, tag) DO UPDATE SET version_id = excluded.version_id, updated_at = excluded.updated_at`).run(key, promptId, tag, versionId, at);
    });
  }

  /** Removes a tag pointer; the version stays. */
  deleteTag(key: string, promptId: string, tag: string): void {
    sqliteTransaction(this.db, () => {
      if (!this.has(key, promptId)) throw notFound(promptId);
      const removed = this.db.prepare("DELETE FROM studio_prompt_tags WHERE stamp_key = ? AND prompt_id = ? AND tag = ?").run(key, promptId, tag);
      if (Number(removed.changes) === 0) throw noVersion(promptId, "this tag");
    });
  }

  /** The key's prompts by id, each with its latest version and tag pointers; `tag` keeps those holding that pointer. */
  prompts(key: string, limit: number, cursor?: string, tag?: string): { readonly items: StudioPromptSummary[]; readonly nextCursor: string | null } {
    const after = cursor === undefined ? "" : String(decodeCursor(cursor, "string"));
    const ids = (tag === undefined
      ? this.db.prepare("SELECT DISTINCT prompt_id FROM studio_prompt_versions WHERE stamp_key = ? AND prompt_id > ? ORDER BY prompt_id LIMIT ?").all(key, after, limit + 1)
      : this.db.prepare(`SELECT DISTINCT v.prompt_id FROM studio_prompt_versions v JOIN studio_prompt_tags t ON t.stamp_key = v.stamp_key AND t.prompt_id = v.prompt_id
        WHERE v.stamp_key = ? AND v.prompt_id > ? AND t.tag = ? ORDER BY v.prompt_id LIMIT ?`).all(key, after, tag, limit + 1)).map((row) => String(row.prompt_id));
    const page = ids.slice(0, limit);
    const items = page.map((promptId): StudioPromptSummary => {
      const latest = this.version(key, promptId, "latest");
      const pointers = this.db.prepare("SELECT tag, version_id FROM studio_prompt_tags WHERE stamp_key = ? AND prompt_id = ? ORDER BY tag").all(key, promptId);
      return {
        promptId, name: latest.name, latestVersion: latest.version, latestVersionId: latest.id, updatedAt: latest.createdAt,
        tags: Object.fromEntries(pointers.map((row) => [String(row.tag), String(row.version_id)]))
      };
    });
    return { items, nextCursor: ids.length > limit ? encodeCursor(page[page.length - 1]!) : null };
  }
}
