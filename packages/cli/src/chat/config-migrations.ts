/**
 * W3-09 — chat config schema versioning. This module is the PURE half: a stamped
 * `_configVersion` plus an ordered list of migrations, each of which NAMES what it changed so a
 * migration is never a silent rewrite. The file I/O (read-safe, atomic write, history receipt)
 * lives in `config.ts` so this module stays a dependency-free transform library that is trivial to
 * unit-test with synthetic migrations.
 *
 * Contract:
 *  - A document with no `_configVersion` is treated as version 0 (pre-versioning).
 *  - `applyConfigMigrationsWith` applies every migration whose `version` is greater than the
 *    document's current version, in order, then stamps the document to the latest version.
 *  - Each migration returns a human-readable `summary` and the list of config `keys` it touched —
 *    that is the "who/what" the forensics history records. A migration MUST NOT claim a change it
 *    did not make (an already-migrated document short-circuits before any migration runs).
 *  - The input object is never mutated; a fresh object is returned.
 */

/** The key stamped into the chat-config target object recording its schema version. */
export const CONFIG_VERSION_KEY = "_configVersion";

/** The version every freshly-loaded config is migrated up to. Bump when adding a migration. */
export const CURRENT_CONFIG_VERSION = 1;

/** A migration the runner applied, with the true, human-readable description of what it changed. */
export interface AppliedConfigMigration {
  readonly version: number;
  readonly name: string;
  /** Names the change (e.g. `renamed "vim" → "keymap"`); shown verbatim in the config history. */
  readonly summary: string;
  /** Config keys this migration added/renamed/removed (may be empty for a pure version stamp). */
  readonly keys: readonly string[];
}

export interface ConfigMigrationOutcome {
  /** The migrated chat-config target (a new object; the caller's input is untouched). */
  readonly target: Record<string, unknown>;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly AppliedConfigMigration[];
  /** True when the target/version differs from the input — the ONLY case the caller writes back. */
  readonly changed: boolean;
}

/**
 * One migration step. `migrate` mutates the (already-cloned) target in place and returns the true
 * description of what it did. It only runs when the document's version is below `version`, so it may
 * assume the pre-`version` shape.
 */
export interface ConfigMigration {
  readonly version: number;
  readonly name: string;
  readonly migrate: (target: Record<string, unknown>) => { readonly summary: string; readonly keys: readonly string[] };
}

/** The start of a config file Omega creates: new data, so the next launch has nothing to upgrade or back up in it. */
export function newConfigFile(): Record<string, unknown> {
  return { [CONFIG_VERSION_KEY]: CURRENT_CONFIG_VERSION };
}

/** Read the stamped schema version (non-negative integer); an unstamped/invalid value is 0. */
export function readConfigVersion(target: Record<string, unknown> | undefined): number {
  if (target === undefined) {
    return 0;
  }
  const raw = target[CONFIG_VERSION_KEY];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

/**
 * The built-in migration chain. Version 1 introduces `_configVersion` itself — a pure stamp with no
 * field changes, so upgrading an existing config is non-destructive. Later migrations that DO
 * transform fields append here (bump {@link CURRENT_CONFIG_VERSION}); the runner + history machinery
 * already name them. Example of a real future migration is kept in the test as a synthetic chain.
 */
export const CONFIG_MIGRATIONS: readonly ConfigMigration[] = [
  {
    version: 1,
    name: "introduce-config-version",
    migrate: () => ({
      summary: "stamped config schema version 1 (enables provenance + migration tracking; no field changes)",
      keys: [],
    }),
  },
];

/**
 * Apply an explicit migration list to `target` (dependency-injected so tests can drive real field
 * transforms). Pure: clones the input, applies every pending migration in order, stamps the latest
 * version. Returns `changed: false` (and the untouched input) when the document is already current.
 */
export function applyConfigMigrationsWith(
  target: Record<string, unknown>,
  migrations: readonly ConfigMigration[]
): ConfigMigrationOutcome {
  const fromVersion = readConfigVersion(target);
  const latest = migrations.reduce((max, migration) => Math.max(max, migration.version), 0);
  if (fromVersion >= latest) {
    return { target, fromVersion, toVersion: fromVersion, applied: [], changed: false };
  }
  const next: Record<string, unknown> = { ...target };
  const applied: AppliedConfigMigration[] = [];
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (migration.version <= fromVersion) {
      continue;
    }
    const change = migration.migrate(next);
    applied.push({ version: migration.version, name: migration.name, summary: change.summary, keys: [...change.keys] });
  }
  next[CONFIG_VERSION_KEY] = latest;
  return { target: next, fromVersion, toVersion: latest, applied, changed: true };
}

/** Apply the built-in {@link CONFIG_MIGRATIONS} chain to `target`. */
export function applyConfigMigrations(target: Record<string, unknown>): ConfigMigrationOutcome {
  return applyConfigMigrationsWith(target, CONFIG_MIGRATIONS);
}
