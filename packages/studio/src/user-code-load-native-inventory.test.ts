// KI-09 native text inventory only. The TypeScript caller census is a separate track.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Sources = ReadonlyMap<string, string>;
const root = fileURLToPath(new URL("../../../", import.meta.url));

interface NativeLine { line: number; text: string }
interface NativeEntry { file: string; matchingLines: NativeLine[]; class: "TEST_ONLY"; invokedBy: string }
const NATIVE_FIXTURE = "packages/studio/src/user-code-load-secrets.fixture.mjs";
const NATIVE_TEST = "packages/studio/src/user-code-load-secrets.test.ts";
const NATIVE_NAMES = /importUserModule|userModuleUrl|loadStudioProject/;
// Reviewed TEST_ONLY native fixtures and the one test that runs each (the GUARD checks each test runs its fixture).
// A new entry here is a reviewed decision, never automatic.
const REVIEWED_NATIVE_FIXTURES: ReadonlyMap<string, string> = new Map([
  [NATIVE_FIXTURE, NATIVE_TEST],
  ["packages/studio/src/project-core-resolver.fixture.mjs", "packages/studio/src/project-core-bridge.test.ts"]
]);
function nativeLines(text: string): NativeLine[] {
  return text.split(/\r?\n/).flatMap((line, index) => NATIVE_NAMES.test(line) ? [{ line: index + 1, text: line }] : []);
}
function nativeInventoryIssues(sources: Sources, entries: readonly NativeEntry[]): string[] {
  const issues: string[] = [];
  const expected = new Map<string, NativeEntry>();
  for (const entry of entries) {
    if (expected.has(entry.file)) issues.push(`DUPLICATE_NATIVE_ENTRY ${entry.file}`);
    if (entry.class !== "TEST_ONLY" || REVIEWED_NATIVE_FIXTURES.get(entry.file) !== entry.invokedBy) {
      issues.push(`UNREVIEWED_NATIVE_CLASS ${entry.file}`);
    }
    expected.set(entry.file, entry);
  }
  for (const [file, text] of sources) {
    const lines = nativeLines(text);
    if (lines.length === 0) continue;
    const entry = expected.get(file);
    if (entry === undefined) issues.push(`UNLISTED_NATIVE_FILE ${file}`);
    else if (JSON.stringify(lines) !== JSON.stringify(entry.matchingLines)) issues.push(`CHANGED_NATIVE_LINES ${file}`);
    // Only the explicitly reviewed native test fixtures have a TEST_ONLY classification.
    // A new production hit is a contradiction to report, not something to bless automatically.
    if (!REVIEWED_NATIVE_FIXTURES.has(file)) issues.push(`PRODUCTION_OR_UNREVIEWED_NATIVE_FILE ${file}`);
  }
  for (const entry of entries) {
    const source = sources.get(entry.file);
    if (source === undefined || nativeLines(source).length === 0) issues.push(`STALE_NATIVE_ENTRY ${entry.file}`);
  }
  return issues.sort();
}
function repositoryNativeSources(root: string): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (relative: string): void => {
    for (const item of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${item.name}`;
      if (item.isSymbolicLink()) throw new Error("NATIVE_INVENTORY_SYMLINK_REFUSED");
      if (item.isDirectory()) walk(file);
      else if (/\.(?:mjs|js|cjs)$/.test(item.name)) sources.set(file, readFileSync(path.join(root, file), "utf8"));
    }
  };
  for (const item of readdirSync(path.join(root, "packages"), { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const packageDir = `packages/${item.name}`;
    for (const child of readdirSync(path.join(root, packageDir), { withFileTypes: true })) if (child.name === "src" || child.name === "e2e") {
      if (!child.isDirectory() || child.isSymbolicLink()) throw new Error("NATIVE_INVENTORY_SCOPE_REFUSED");
      walk(`${packageDir}/${child.name}`);
    }
  }
  return sources;
}

describe("KI-09 native caller text inventory (not a resolver)", () => {
  it("GUARD: binds every matching native file and exact matching line separately from the TS census", () => {
    const inventory = JSON.parse(readFileSync(new URL("./user-code-load-native-inventory.json", import.meta.url), "utf8")) as { entries: NativeEntry[] };
    expect(nativeInventoryIssues(repositoryNativeSources(root), inventory.entries)).toEqual([]);
    expect(inventory.entries.some((entry) => entry.file === NATIVE_FIXTURE && entry.invokedBy === NATIVE_TEST)).toBe(true);
    const wrapper = readFileSync(path.join(root, NATIVE_TEST), "utf8");
    expect(wrapper.includes('new URL("./user-code-load-secrets.fixture.mjs", import.meta.url)')).toBe(true);
    expect(wrapper.includes('await run(process.execPath, [fixture, name, directory]')).toBe(true);
    // Every other reviewed pair: the named test really runs that fixture (it names the file and runs it with node).
    for (const [fixture, test] of REVIEWED_NATIVE_FIXTURES) {
      if (fixture === NATIVE_FIXTURE) continue;
      const runner = readFileSync(path.join(root, test), "utf8");
      // The identifier that holds this fixture's URL is the one the test runs with node.
      const holder = new RegExp(`const (\\w+) = [^;\\n]*new URL\\("\\./${path.basename(fixture).replace(/\./g, "\\.")}", import\\.meta\\.url\\)`).exec(runner)?.[1];
      expect(holder, test).toBeDefined();
      expect(runner.includes(`await run(process.execPath, [${holder}, name, directory]`), test).toBe(true);
    }
  });

  it("GUARD: rejects an unlisted native file, changed matching line and stale entry with synthetic mutations", () => {
    const first = 'import { loadStudioProject } from "../dist/index.js";';
    const second = 'await loadStudioProject(source);';
    const sources = new Map([[NATIVE_FIXTURE, first + "\n" + second + "\n"]]);
    const entries: NativeEntry[] = [{ file: NATIVE_FIXTURE, class: "TEST_ONLY", invokedBy: NATIVE_TEST,
      matchingLines: [{ line: 1, text: first }, { line: 2, text: second }] }];
    expect(nativeInventoryIssues(sources, entries)).toEqual([]);
    for (const extension of ["mjs", "js", "cjs"]) {
      const added = `packages/fixture/src/added.${extension}`;
      expect(nativeInventoryIssues(new Map([...sources, [added, second]]), entries)).toEqual([
        `PRODUCTION_OR_UNREVIEWED_NATIVE_FILE ${added}`, `UNLISTED_NATIVE_FILE ${added}`
      ]);
    }
    expect(nativeInventoryIssues(new Map([[NATIVE_FIXTURE, first + "\nawait loadStudioProject(other);\n"]]), entries))
      .toEqual([`CHANGED_NATIVE_LINES ${NATIVE_FIXTURE}`]);
    expect(nativeInventoryIssues(new Map([[NATIVE_FIXTURE, "\n" + first + "\n" + second]]), entries))
      .toEqual([`CHANGED_NATIVE_LINES ${NATIVE_FIXTURE}`]);
    expect(nativeInventoryIssues(new Map(), entries)).toEqual([`STALE_NATIVE_ENTRY ${NATIVE_FIXTURE}`]);
    expect(nativeInventoryIssues(new Map([[NATIVE_FIXTURE, "export const harmless = true;"]]), entries))
      .toEqual([`STALE_NATIVE_ENTRY ${NATIVE_FIXTURE}`]);
    expect(nativeInventoryIssues(sources, [{ ...entries[0]!, invokedBy: "packages/fixture/src/not-a-test.ts" }]))
      .toEqual([`UNREVIEWED_NATIVE_CLASS ${NATIVE_FIXTURE}`]);
    // The second reviewed pair is bound to its own test too: the right fixture with another test is unreviewed.
    const resolver = "packages/studio/src/project-core-resolver.fixture.mjs";
    const resolverSources = new Map([...sources, [resolver, second]]);
    const resolverEntry: NativeEntry = { file: resolver, class: "TEST_ONLY", invokedBy: REVIEWED_NATIVE_FIXTURES.get(resolver)!, matchingLines: [{ line: 1, text: second }] };
    expect(nativeInventoryIssues(resolverSources, [...entries, resolverEntry])).toEqual([]);
    expect(nativeInventoryIssues(resolverSources, [...entries, { ...resolverEntry, invokedBy: NATIVE_TEST }])).toEqual([`UNREVIEWED_NATIVE_CLASS ${resolver}`]);
  });
});
