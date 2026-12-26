import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { OMEGA_USER_DATA_SCHEMA_VERSION } from "../user-data-migration.js";
import { dataVersionOf, OMEGA_DATA_VERSION } from "./data-version.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("changes together with the schemas it stands for", () => {
  // When this fails: can the last release still read what this one writes? If not, raise OMEGA_DATA_VERSION, so an
  // update does not start a version whose data an open older window cannot read. Then write the new numbers here.
  const sqlite = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../core/src/sqlite.ts"),
    "utf8",
  );
  const memorySchema = Math.max(
    ...[...sqlite.matchAll(/PRAGMA user_version = (\d+)/gu)].map((match) => Number(match[1])),
  );
  expect({ OMEGA_DATA_VERSION, memorySchema, userData: OMEGA_USER_DATA_SCHEMA_VERSION }).toEqual({
    OMEGA_DATA_VERSION: 1,
    memorySchema: 4,
    userData: 2,
  });
});

it("reads the number a package names, and 1 for one that names none or something else", () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-data-version-"));
  roots.push(root);
  const named = (manifest: string): number => {
    const dir = path.join(root, "pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), manifest);
    return dataVersionOf(dir);
  };
  expect(named('{"omegaDataVersion":3}')).toBe(3);
  for (const other of ["{}", '{"omegaDataVersion":"3"}', '{"omegaDataVersion":0}', "not json"])
    expect(named(other), other).toBe(1);
  expect(dataVersionOf(path.join(root, "missing"))).toBe(1);
});
