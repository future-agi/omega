import { describe, expect, it } from "vitest";
import {
  applyConfigMigrations,
  applyConfigMigrationsWith,
  CONFIG_MIGRATIONS,
  CONFIG_VERSION_KEY,
  CURRENT_CONFIG_VERSION,
  readConfigVersion,
  type ConfigMigration
} from "./config-migrations.js";

describe("readConfigVersion", () => {
  it("treats an unstamped or malformed version as 0 (pre-versioning)", () => {
    expect(readConfigVersion(undefined)).toBe(0);
    expect(readConfigVersion({})).toBe(0);
    expect(readConfigVersion({ [CONFIG_VERSION_KEY]: "1" })).toBe(0);
    expect(readConfigVersion({ [CONFIG_VERSION_KEY]: -3 })).toBe(0);
    expect(readConfigVersion({ [CONFIG_VERSION_KEY]: 1.5 })).toBe(0);
  });

  it("reads a valid stamped version", () => {
    expect(readConfigVersion({ [CONFIG_VERSION_KEY]: 2 })).toBe(2);
  });
});

describe("applyConfigMigrations (built-in chain)", () => {
  it("stamps an unversioned config to the current version without changing fields", () => {
    const input = { model: "gemini", backend: "vertex" };
    const outcome = applyConfigMigrations(input);
    expect(outcome.changed).toBe(true);
    expect(outcome.fromVersion).toBe(0);
    expect(outcome.toVersion).toBe(CURRENT_CONFIG_VERSION);
    expect(outcome.target[CONFIG_VERSION_KEY]).toBe(CURRENT_CONFIG_VERSION);
    // fields untouched
    expect(outcome.target.model).toBe("gemini");
    expect(outcome.target.backend).toBe("vertex");
    // named change is present and honest
    expect(outcome.applied).toHaveLength(1);
    expect(outcome.applied[0]!.summary).toMatch(/schema version 1/i);
    expect(outcome.applied[0]!.keys).toEqual([]);
  });

  it("does not mutate the caller's input object", () => {
    const input: Record<string, unknown> = { model: "gemini" };
    applyConfigMigrations(input);
    expect(input[CONFIG_VERSION_KEY]).toBeUndefined();
  });

  it("is idempotent — an already-current config is a no-op", () => {
    const input = { model: "gemini", [CONFIG_VERSION_KEY]: CURRENT_CONFIG_VERSION };
    const outcome = applyConfigMigrations(input);
    expect(outcome.changed).toBe(false);
    expect(outcome.applied).toEqual([]);
    expect(outcome.target).toBe(input); // same reference, untouched
  });

  it("the built-in chain is contiguous and ends at CURRENT_CONFIG_VERSION", () => {
    const versions = CONFIG_MIGRATIONS.map((migration) => migration.version).sort((a, b) => a - b);
    expect(versions[versions.length - 1]).toBe(CURRENT_CONFIG_VERSION);
    versions.forEach((version, index) => expect(version).toBe(index + 1));
  });
});

describe("applyConfigMigrationsWith (injected chain names real field changes)", () => {
  // A synthetic future migration set proving the runner applies + NAMES real transforms in order.
  const synthetic: readonly ConfigMigration[] = [
    {
      version: 1,
      name: "rename-vim-to-keymap",
      migrate: (target) => {
        if (typeof target.vim === "boolean") {
          target.keymap = target.vim ? "vim" : "default";
          delete target.vim;
          return { summary: 'renamed legacy "vim" → "keymap"', keys: ["vim", "keymap"] };
        }
        return { summary: 'no legacy "vim" key to rename', keys: [] };
      }
    },
    {
      version: 2,
      name: "drop-deprecated-plain",
      migrate: (target) => {
        if ("plain" in target) {
          delete target.plain;
          return { summary: 'removed deprecated "plain" flag', keys: ["plain"] };
        }
        return { summary: 'no deprecated "plain" flag present', keys: [] };
      }
    }
  ];

  it("applies every pending migration in order and reports each named change", () => {
    const outcome = applyConfigMigrationsWith({ vim: true, plain: false, model: "m" }, synthetic);
    expect(outcome.changed).toBe(true);
    expect(outcome.fromVersion).toBe(0);
    expect(outcome.toVersion).toBe(2);
    expect(outcome.target).toMatchObject({ keymap: "vim", model: "m", [CONFIG_VERSION_KEY]: 2 });
    expect(outcome.target.vim).toBeUndefined();
    expect(outcome.target.plain).toBeUndefined();
    expect(outcome.applied.map((migration) => migration.name)).toEqual([
      "rename-vim-to-keymap",
      "drop-deprecated-plain"
    ]);
    expect(outcome.applied[0]!.keys).toEqual(["vim", "keymap"]);
    expect(outcome.applied[1]!.summary).toMatch(/removed deprecated "plain"/);
  });

  it("only runs migrations newer than the stamped version", () => {
    const outcome = applyConfigMigrationsWith({ [CONFIG_VERSION_KEY]: 1, plain: true }, synthetic);
    expect(outcome.fromVersion).toBe(1);
    expect(outcome.toVersion).toBe(2);
    expect(outcome.applied.map((migration) => migration.version)).toEqual([2]);
    expect(outcome.target.plain).toBeUndefined();
  });

  it("applies migrations in version order even if the list is unsorted", () => {
    const reversed = [...synthetic].reverse();
    const outcome = applyConfigMigrationsWith({ vim: false, plain: true }, reversed);
    expect(outcome.applied.map((migration) => migration.version)).toEqual([1, 2]);
    expect(outcome.target).toMatchObject({ keymap: "default", [CONFIG_VERSION_KEY]: 2 });
  });
});
