// Run presets in the dev store: one concern. A preset row holds its entry, name, description and active
// version; its versions are rows that are only ever inserted, never updated, so a version, once written,
// is what it was. Each version also records the preset's name, description and entry with it, so activating
// it brings them back; a version written before versions kept these has NULL for each and changes none of
// them. One row per entry names its default preset. Every write runs in one IMMEDIATE
// transaction, so two edits never get the same version number.

import { randomBytes } from "node:crypto";
import type { JsonObject } from "@omega/core";
import {
  stableJson, type StudioPreset, type StudioPresetConfig, type StudioPresetFilter, type StudioPresetSearchRequest, type StudioPresetVersion
} from "@omega/studio-protocol";
import { changes, sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";

/** A random id for one incarnation of a preset: the server makes it, a client does not name it. */
export function newIncarnation(): string { return randomBytes(16).toString("base64url"); }

export function setupPresetSchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_presets (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      active_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_presets_by_entry ON studio_presets (entry_id);
    CREATE TABLE IF NOT EXISTS studio_preset_versions (
      preset_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      config_json TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (preset_id, version)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS studio_entry_presets (
      entry_id TEXT PRIMARY KEY,
      default_preset_id TEXT NOT NULL
    );
  `);
  // Preset-level metadata and tags (assistant parity) came later: an older dev store gains the columns, NULL = never set.
  const columns = new Set(db.prepare("PRAGMA table_info(studio_presets)").all().map((column) => String(column.name)));
  // Additive (schema 1 kept): nullable incarnation on studio_presets, the id of this creation of the preset; code before this change ignores it.
  // Additive (schema 1 kept): nullable stamp_json, the authorization decision's stamp (omega serve); a preset written before it is unstamped
  // (shown only to unscoped callers). Code before this change ignores it.
  for (const column of ["metadata_json", "tags_json", "incarnation", "stamp_json"]) if (!columns.has(column)) db.exec(`ALTER TABLE studio_presets ADD COLUMN ${column} TEXT`);
  // Every preset has an incarnation (a created-again id is another preset): one is made for each row that has none.
  for (const row of db.prepare("SELECT id FROM studio_presets WHERE incarnation IS NULL").all()) {
    db.prepare("UPDATE studio_presets SET incarnation = ? WHERE id = ? AND incarnation IS NULL").run(newIncarnation(), String(row.id));
  }
  // A version records its preset's name, description and entry: NULL on rows written before it.
  const versionColumns = new Set(db.prepare("PRAGMA table_info(studio_preset_versions)").all().map((column) => String(column.name)));
  // Additive (schema 1 kept): nullable name, description, entry_id on studio_preset_versions; code before this change ignores them.
  for (const column of ["name", "description", "entry_id"]) {
    if (!versionColumns.has(column)) db.exec(`ALTER TABLE studio_preset_versions ADD COLUMN ${column} TEXT`);
  }
}

/** A scope matches only equal own values of the server's stamp; an unstamped preset satisfies no scope. */
export function stampCovers(stampJson: unknown, scope: Readonly<Record<string, string>> | undefined): boolean {
  // No scope, or the front's empty scope (an explicit unrestricted allow): everything, unstamped presets included.
  if (scope === undefined || Object.keys(scope).length === 0) return true;
  if (typeof stampJson !== "string") return false;
  let stamp: unknown;
  try { stamp = JSON.parse(stampJson); } catch { return false; }
  if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) return false;
  return Object.entries(scope).every(([key, value]) => Object.hasOwn(stamp, key) && (stamp as Record<string, unknown>)[key] === value);
}

/** What a version records of its preset: its name, description and entry with that version. */
export interface StudioPresetVersionOwner {
  readonly name: string;
  readonly description: string | null;
  readonly entryId: string;
}

export interface StudioPresetCreate {
  readonly id: string;
  readonly entryId: string;
  readonly name: string;
  readonly description: string | null;
  readonly config: StudioPresetConfig;
  readonly note: string | null;
  readonly makeDefault: boolean;
  readonly at: string;
  readonly metadata?: JsonObject;
  readonly tags?: readonly string[];
  /** The authorization decision's stamp (omega serve), never taken from a request body; absent when none. */
  readonly stamp?: Readonly<Record<string, string>> | undefined;
}

/** What an update writes: each field only when it changed. `description: null` clears it. */
export interface StudioPresetChange {
  readonly name?: string;
  readonly description?: string | null;
  readonly config?: StudioPresetConfig;
  /**
   * The next configuration computed from the ACTIVE version's inside the write (the transaction holds the store's write lock), so
   * an update that lands first is merged into and kept. It returns the configuration to store, or undefined to keep the
   * active one; a version is written only when the result differs from it. Not given together with `config`.
   */
  readonly mergeConfig?: (active: StudioPresetConfig) => StudioPresetConfig | undefined;
  readonly note: string | null;
}

export class StudioPresetStore {
  constructor(private readonly db: SqliteConnection) {}

  create(input: StudioPresetCreate): StudioPreset {
    return this.createIfAbsent(input).preset;
  }

  /** Creates the preset unless one already has its id (checked in the same transaction); `created` says which. */
  createIfAbsent(input: StudioPresetCreate): { readonly preset: StudioPreset; readonly created: boolean } {
    const created = sqliteTransaction(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM studio_presets WHERE id = ?").get(input.id) !== undefined) return false;
      this.db.prepare(`INSERT INTO studio_presets (id, entry_id, name, description, active_version, created_at, updated_at, metadata_json, tags_json, incarnation, stamp_json)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(input.id, input.entryId, input.name, input.description, input.at, input.at,
        input.metadata === undefined ? null : JSON.stringify(input.metadata), input.tags === undefined ? null : JSON.stringify(input.tags), newIncarnation(),
        input.stamp === undefined ? null : JSON.stringify(input.stamp));
      this.insertVersion(input.id, 1, input.config, input.note, input.at, input);
      if (input.makeDefault) this.writeDefault(input.entryId, input.id);
      return true;
    });
    return { preset: this.get(input.id)!, created };
  }

  get(id: string): StudioPreset | undefined {
    const row = this.db.prepare("SELECT * FROM studio_presets WHERE id = ?").get(id);
    return row === undefined ? undefined : this.preset(row);
  }

  /** The entry a preset is on: one row read, with no versions, so a hit and a miss do the same work. */
  entryOf(id: string): string | undefined {
    const row = this.db.prepare("SELECT entry_id FROM studio_presets WHERE id = ?").get(id);
    return row === undefined ? undefined : String(row.entry_id);
  }

  /** Whether the preset is in the scope (always without one); a missing or unstamped preset is in none. */
  covered(id: string, scope: Readonly<Record<string, string>> | undefined): boolean {
    const row = this.db.prepare("SELECT stamp_json FROM studio_presets WHERE id = ?").get(id);
    if (scope === undefined || Object.keys(scope).length === 0) return true;
    return row !== undefined && stampCovers(row.stamp_json, scope);
  }

  /** The entry's presets (every entry's without one), oldest first; under a scope, only those stamped into it. */
  list(entryId?: string, scope?: Readonly<Record<string, string>>): StudioPreset[] {
    const rows = entryId === undefined ? this.db.prepare("SELECT * FROM studio_presets ORDER BY created_at, id").all()
      : this.db.prepare("SELECT * FROM studio_presets WHERE entry_id = ? ORDER BY created_at, id").all(entryId);
    return rows.filter((row) => stampCovers(row.stamp_json, scope)).map((row) => this.preset(row));
  }

  /** The presets that match a search's filters, in its order (ties by id). */
  search(query: StudioPresetFilter & Partial<Pick<StudioPresetSearchRequest, "sortBy" | "sortOrder">>, scope?: Readonly<Record<string, string>>): StudioPreset[] {
    const needle = query.name?.toLowerCase();
    const matching = this.list(query.entryId, scope).filter((preset) => {
      const metadata = preset.versions.find((version) => version.version === preset.activeVersion)?.config.metadata ?? {};
      return (needle === undefined || preset.name.toLowerCase().includes(needle)) && Object.entries(query.metadata ?? {})
        .every(([key, value]) => Object.hasOwn(metadata, key) && stableJson(metadata[key]) === stableJson(value));
    });
    const sortBy = query.sortBy ?? "createdAt", direction = (query.sortOrder ?? "desc") === "asc" ? 1 : -1;
    const key = (preset: StudioPreset) => sortBy === "name" ? preset.name.toLowerCase() : preset[sortBy];
    return matching.sort((a, b) => direction * (key(a).localeCompare(key(b)) || a.id.localeCompare(b.id)));
  }

  /**
   * Adds the next version (it becomes active); undefined when no preset has the id. `owner` is the preset's name,
   * description and entry with it (the preset's own when left out); a new entry moves the preset there.
   */
  addVersion(id: string, config: StudioPresetConfig, note: string | null, at: string, owner?: StudioPresetVersionOwner): StudioPreset | undefined {
    const added = sqliteTransaction(this.db, () => {
      const preset = this.db.prepare("SELECT entry_id, name, description FROM studio_presets WHERE id = ?").get(id);
      const row = this.db.prepare("SELECT MAX(version) AS latest FROM studio_preset_versions WHERE preset_id = ?").get(id);
      const latest = Number(row?.latest ?? 0);
      if (preset === undefined || latest === 0) return false;
      const next = owner ?? ownerOf(preset);
      this.insertVersion(id, latest + 1, config, note, at, next);
      this.writeOwner(id, next, String(preset.entry_id));
      this.db.prepare("UPDATE studio_presets SET active_version = ?, updated_at = ? WHERE id = ?").run(latest + 1, at, id);
      return true;
    });
    return added ? this.get(id) : undefined;
  }

  /**
   * One update in one transaction: the preset's name and/or description, and/or the next version (it becomes active).
   * Undefined when no preset has the id; nothing is written then.
   */
  update(id: string, change: StudioPresetChange, at: string): StudioPreset | undefined {
    const done = sqliteTransaction(this.db, () => {
      const row = this.db.prepare("SELECT MAX(version) AS latest FROM studio_preset_versions WHERE preset_id = ?").get(id);
      const latest = Number(row?.latest ?? 0);
      const preset = this.db.prepare("SELECT entry_id, name, description FROM studio_presets WHERE id = ?").get(id);
      if (latest === 0 || preset === undefined) return false;
      let config = change.config;
      if (config === undefined && change.mergeConfig !== undefined) {
        const held = this.get(id);
        const active = held?.versions.find((version) => version.version === held.activeVersion)?.config;
        if (active === undefined) return false;
        const merged = change.mergeConfig(active);
        if (merged !== undefined && stableJson(merged) !== stableJson(active)) config = merged;
      }
      const changed = config !== undefined || change.name !== undefined || change.description !== undefined;
      if (config !== undefined) {
        // The version records the name and description the preset has once this update is written.
        const owner = ownerOf({
          ...preset, name: change.name ?? preset.name, description: change.description === undefined ? preset.description : change.description
        });
        this.insertVersion(id, latest + 1, config, change.note, at, owner);
        this.db.prepare("UPDATE studio_presets SET active_version = ? WHERE id = ?").run(latest + 1, id);
      }
      if (change.name !== undefined) this.db.prepare("UPDATE studio_presets SET name = ? WHERE id = ?").run(change.name, id);
      if (change.description !== undefined) this.db.prepare("UPDATE studio_presets SET description = ? WHERE id = ?").run(change.description, id);
      if (config === undefined && (change.name !== undefined || change.description !== undefined)) {
        // No version is written, so the active version records the new name and description: the preset and its active
        // version agree, and activating that version again (or rolling forward to it) keeps the rename.
        const named = ownerOf({
          ...preset, name: change.name ?? preset.name, description: change.description === undefined ? preset.description : change.description
        });
        const active = this.db.prepare("SELECT active_version FROM studio_presets WHERE id = ?").get(id);
        this.db.prepare("UPDATE studio_preset_versions SET name = ?, description = ?, entry_id = ? WHERE preset_id = ? AND version = ?")
          .run(named.name, named.description, named.entryId, id, Number(active?.active_version));
      }
      if (changed) this.db.prepare("UPDATE studio_presets SET updated_at = ? WHERE id = ?").run(at, id);
      return true;
    });
    return done ? this.get(id) : undefined;
  }

  /**
   * Makes `version` the active one, with the name, description and entry it recorded (a version that recorded none
   * leaves them as they are); false when the preset has no such version.
   */
  activate(id: string, version: number, at: string): boolean {
    return sqliteTransaction(this.db, () => {
      const row = this.db.prepare("SELECT name, description, entry_id FROM studio_preset_versions WHERE preset_id = ? AND version = ?").get(id, version);
      const preset = this.db.prepare("SELECT entry_id FROM studio_presets WHERE id = ?").get(id);
      if (row === undefined || preset === undefined) return false;
      if (row.name !== null && row.entry_id !== null) this.writeOwner(id, ownerOf(row), String(preset.entry_id));
      return changes(this.db.prepare("UPDATE studio_presets SET active_version = ?, updated_at = ? WHERE id = ?").run(version, at, id)) === 1;
    });
  }

  /** The name, description and entry `version` recorded; undefined when it recorded none (or there is no such version). */
  versionOwner(id: string, version: number): StudioPresetVersionOwner | undefined {
    const row = this.db.prepare("SELECT name, description, entry_id FROM studio_preset_versions WHERE preset_id = ? AND version = ?").get(id, version);
    return row === undefined || row.name === null || row.entry_id === null ? undefined : ownerOf(row);
  }

  /** The preset a run of the entry that names none uses, or null (the entry as written). */
  defaultOf(entryId: string): string | null {
    const row = this.db.prepare("SELECT default_preset_id FROM studio_entry_presets WHERE entry_id = ?").get(entryId);
    return row === undefined ? null : String(row.default_preset_id);
  }

  setDefault(entryId: string, presetId: string | null): void {
    sqliteTransaction(this.db, () => {
      if (presetId === null) this.db.prepare("DELETE FROM studio_entry_presets WHERE entry_id = ?").run(entryId);
      else this.writeDefault(entryId, presetId);
    });
  }

  /** Deletes the preset and its versions (and the entry's default when it was that); undefined when there was none. */
  delete(id: string): { readonly entryId: string; readonly versions: number; readonly wasDefault: boolean } | undefined {
    return sqliteTransaction(this.db, () => {
      const row = this.db.prepare("SELECT entry_id FROM studio_presets WHERE id = ?").get(id);
      if (row === undefined) return undefined;
      const entryId = String(row.entry_id);
      const versions = changes(this.db.prepare("DELETE FROM studio_preset_versions WHERE preset_id = ?").run(id));
      const wasDefault = changes(this.db.prepare("DELETE FROM studio_entry_presets WHERE entry_id = ? AND default_preset_id = ?").run(entryId, id)) > 0;
      this.db.prepare("DELETE FROM studio_presets WHERE id = ?").run(id);
      return { entryId, versions, wasDefault };
    });
  }

  private insertVersion(id: string, version: number, config: StudioPresetConfig, note: string | null, at: string, owner: StudioPresetVersionOwner): void {
    this.db.prepare(`INSERT INTO studio_preset_versions (preset_id, version, config_json, note, created_at, name, description, entry_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, version, JSON.stringify(config), note, at, owner.name, owner.description, owner.entryId);
  }

  /** Sets the preset's name, description and entry; moving it off `fromEntryId` clears that entry's default when it was this preset. */
  private writeOwner(id: string, owner: StudioPresetVersionOwner, fromEntryId: string): void {
    this.db.prepare("UPDATE studio_presets SET name = ?, description = ?, entry_id = ? WHERE id = ?").run(owner.name, owner.description, owner.entryId, id);
    if (owner.entryId !== fromEntryId) {
      this.db.prepare("DELETE FROM studio_entry_presets WHERE entry_id = ? AND default_preset_id = ?").run(fromEntryId, id);
    }
  }

  private writeDefault(entryId: string, presetId: string): void {
    this.db.prepare(`INSERT INTO studio_entry_presets (entry_id, default_preset_id) VALUES (?, ?)
      ON CONFLICT (entry_id) DO UPDATE SET default_preset_id = excluded.default_preset_id`).run(entryId, presetId);
  }

  private preset(row: Record<string, unknown>): StudioPreset {
    const id = String(row.id);
    const entryId = String(row.entry_id);
    const versions = this.db.prepare("SELECT * FROM studio_preset_versions WHERE preset_id = ? ORDER BY version").all(id)
      .map((item): StudioPresetVersion => ({
        version: Number(item.version), config: JSON.parse(String(item.config_json)) as StudioPresetConfig,
        createdAt: String(item.created_at), note: item.note === null ? null : String(item.note),
        name: textOrNull(item.name), description: textOrNull(item.description), entryId: textOrNull(item.entry_id)
      }));
    return {
      id, entryId, name: String(row.name), description: row.description === null ? null : String(row.description),
      activeVersion: Number(row.active_version), latestVersion: versions.at(-1)?.version ?? 1, incarnation: String(row.incarnation), default: this.defaultOf(entryId) === id,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), versions,
      ...(typeof row.metadata_json === "string" ? { metadata: JSON.parse(row.metadata_json) as JsonObject } : {}),
      ...(typeof row.tags_json === "string" ? { tags: JSON.parse(row.tags_json) as string[] } : {})
    };
  }
}

const textOrNull = (value: unknown): string | null => value === null || value === undefined ? null : String(value);

function ownerOf(row: Record<string, unknown>): StudioPresetVersionOwner {
  return { name: String(row.name), description: textOrNull(row.description), entryId: String(row.entry_id) };
}
