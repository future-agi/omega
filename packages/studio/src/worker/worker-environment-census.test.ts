import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import * as workerSpawner from "./spawn.js";

type EnvFilter = (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
const packages = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE = /\.(?:[cm]?[jt]sx?)$/u;
const ENV_WORD = /[A-Za-z_][A-Za-z0-9_]*/gu;
const CENSUS_MAX_FILES = 64;
const CENSUS_MAX_BYTES = 1024 * 1024;
/** One source above the bound of a shard is a shard of its own, up to this size. */
const CENSUS_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
type CensusShard = { index: number; files: string[]; bytes: number };

// Reflection lets the regression compile on the base without the new module-only
// export. Its absence is a structural failure, NOT the real-spawn security RED.
function realFilter(): EnvFilter {
  const candidate: unknown = Reflect.get(workerSpawner, "studioWorkerEnvironment");
  if (typeof candidate !== "function") throw new Error("Studio worker environment filter is missing.");
  return candidate as EnvFilter;
}

function confirmedNames(): readonly string[] {
  const policy: unknown = Reflect.get(workerSpawner, "STUDIO_WORKER_PLATFORM_ENV");
  if (policy === null || typeof policy !== "object") throw new Error("Studio worker environment policy is missing.");
  const names: unknown = Reflect.get(policy, "names");
  if (!Array.isArray(names) || !names.every((name: unknown) => typeof name === "string")) {
    throw new Error("Studio worker environment policy is invalid.");
  }
  expect(Object.isFrozen(policy) && Object.isFrozen(names)).toBe(true);
  expect(Reflect.get(policy, "prefix")).toBe("OMEGA_MANAGED_");
  expect(names.includes("OMEGA_MANAGED_BEARER") && names.includes("OMEGA_MANAGED_ACCOUNT_BEARER")).toBe(true);
  return names as string[];
}

// Deliberately conservative static census, not a grep for a variable called env.
// All identifier spellings and decoded literals (plus their word tokens) are candidates.
// This includes process.env.X, process.env["X"], env-typed parameters under ANY
// local name, destructuring, and constants passed to helpers / indexed lookups,
// including a constant declared in a different source file. Literal tokens also
// cover source embedded in fixtures. Surplus non-env names are harmless: only
// classified names enter the synthetic env, and the real filter must remove all.
// This is not a claim to discover names computed from runtime/user input.
function environmentNameCandidates(file: string, source: string): Set<string> {
  const names = new Set<string>();
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const addWords = (text: string): void => {
    for (const match of text.matchAll(ENV_WORD)) names.add(match[0]);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      names.add(node.text); // Bracket/helper keys need not be identifier-shaped.
      addWords(node.text);
    }
    // A Set.add return value here would stop forEachChild after its first child.
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return names;
}

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      // Do not follow an escape into credential files or silently omit a source tree.
      if (entry.isSymbolicLink()) throw new Error("Environment census requires non-symlink source entries.");
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && SOURCE.test(entry.name)) files.push(file);
    }
  };
  for (const entry of readdirSync(packages, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const src = path.join(packages, entry.name, "src");
    if (existsSync(src)) walk(src);
  }
  return files.sort();
}

function shardBound(shard: CensusShard): number {
  return shard.files.length === 1 ? CENSUS_MAX_SOURCE_BYTES : CENSUS_MAX_BYTES;
}

function censusShards(files: readonly string[], fileBytes = (file: string): number => statSync(file).size): CensusShard[] {
  const shards: CensusShard[] = [];
  for (const file of files) {
    const bytes = fileBytes(file);
    if (bytes > CENSUS_MAX_SOURCE_BYTES) {
      throw new Error(`Environment census source exceeds ${CENSUS_MAX_SOURCE_BYTES} bytes: ${file}`);
    }
    let shard = shards[shards.length - 1];
    if (!shard || shard.files.length >= CENSUS_MAX_FILES || shard.bytes + bytes > CENSUS_MAX_BYTES) {
      shard = { index: shards.length + 1, files: [], bytes: 0 };
      shards.push(shard);
    }
    shard.files.push(file);
    shard.bytes += bytes;
  }
  return shards;
}

function unstripped(names: Iterable<string>, filter: EnvFilter, confirmed: readonly string[]): string[] {
  // Keep the prefix assertion independent of the implementation's policy, so
  // dropping/narrowing that prefix cannot make the census select an empty set.
  const managed = [...new Set(names)].filter((name) => name.startsWith("OMEGA_MANAGED_") || confirmed.includes(name));
  const input = Object.fromEntries(managed.map((name) => [name, "KI09_FAKE_CENSUS_VALUE"]));
  const output = filter(Object.freeze(input));
  return managed.filter((name) => name in output);
}

describe("Studio worker environment policy census (KI-09 U2 W2)", () => {
  it("GUARD: enumerates new names in every required lookup form and detects an unstripped synthetic addition", () => {
    const future = ["OMEGA_MANAGED_", "KI09_CENSUS_FUTURE"].join("");
    const forms = [
      `const value = process.env.${future};`,
      `const value = process.env[${JSON.stringify(future)}];`,
      `function read(env: NodeJS.ProcessEnv) { return env.${future}; }`,
      `function read(env: Readonly<Record<string, string | undefined>>) { return env['${future}']; }`,
      `function read(variables: NodeJS.ProcessEnv) { return variables.${future}; }`,
      `const SLOT = '${future}'; function read(env: NodeJS.ProcessEnv) { return env[SLOT]; }`,
      `const SLOT = '${future}'; const value = getenv(SLOT);`,
      `const value = getenv('${future}');`,
      `const { ${future}: value } = process.env;`,
      `export const SLOT = '${future}'; // may be imported by another module`
    ];
    for (const source of forms) {
      const names = environmentNameCandidates("synthetic.ts", source);
      expect(names.has(future), "the synthetic name must actually be enumerated").toBe(true);
      expect(unstripped(names, (env) => ({ ...env }), [])).toEqual([future]);
      expect(unstripped(names, (env) => Object.create(env) as NodeJS.ProcessEnv, [])).toEqual([future]);
    }
    const decoded = environmentNameCandidates("escaped.ts", `process.env["OMEGA_MANAGED_\\u004bI09_CENSUS_FUTURE"]`);
    expect(decoded.has(future)).toBe(true);
    const nonIdentifier = `${future}-suffix`;
    const unusual = environmentNameCandidates("bracket.ts", `getenv('${nonIdentifier}');`);
    expect(unusual.has(nonIdentifier)).toBe(true);
    expect(unstripped(unusual, (env) => ({ ...env }), []).includes(nonIdentifier)).toBe(true);
    // Visit siblings as well as the first child (forEachChild truthy-return trap).
    const siblings = environmentNameCandidates("siblings.ts", "process.env.FIRST; process.env.SECOND;");
    expect(siblings.has("FIRST") && siblings.has("SECOND")).toBe(true);
  });

  it("GUARD: the real filter removes a newly declared managed name, not just the two current bearers", () => {
    const future = ["OMEGA_MANAGED_", "KI09_CENSUS_NEW_SLOT"].join("");
    const names = environmentNameCandidates("new-slot.ts", `const SLOT = '${future}'; getenv(SLOT);`);
    expect(names.has(future)).toBe(true);
    expect(unstripped(names, realFilter(), confirmedNames())).toEqual([]);
  });

  it("GUARD: census sharding preserves boundary files and refuses oversized sources", () => {
    const byteBound = censusShards(["a.ts", "b.ts", "c.ts"], (file) => file === "c.ts" ? 1 : CENSUS_MAX_BYTES / 2);
    expect(byteBound).toEqual([
      { index: 1, files: ["a.ts", "b.ts"], bytes: CENSUS_MAX_BYTES },
      { index: 2, files: ["c.ts"], bytes: 1 }
    ]);
    const files = Array.from({ length: CENSUS_MAX_FILES + 1 }, (_, index) => `${index}.ts`);
    expect(censusShards(files, () => 0)).toEqual([
      { index: 1, files: files.slice(0, CENSUS_MAX_FILES), bytes: 0 },
      { index: 2, files: files.slice(CENSUS_MAX_FILES), bytes: 0 }
    ]);
    expect(censusShards([], () => 0)).toEqual([]);
    const large = CENSUS_MAX_BYTES + 1;
    expect(censusShards(["a.ts", "large.ts", "b.ts"], (file) => file === "large.ts" ? large : 1)).toEqual([
      { index: 1, files: ["a.ts"], bytes: 1 },
      { index: 2, files: ["large.ts"], bytes: large },
      { index: 3, files: ["b.ts"], bytes: 1 }
    ]);
    expect(() => censusShards(["oversized.ts"], () => CENSUS_MAX_SOURCE_BYTES + 1)).toThrowError(
      new Error(`Environment census source exceeds ${CENSUS_MAX_SOURCE_BYTES} bytes: oversized.ts`)
    );
  });

  // Collection reads only metadata; every source (tests and fixtures included)
  // still gets the unchanged decoding-aware AST traversal inside a bounded case.
  // An oversized source fails explicitly instead of being skipped or unbounded.
  const files = sourceFiles();
  const shards = censusShards(files);
  const admission = path.join(packages, "cli", "src", "chat", "tui", "managed-admission.ts");
  const tui = path.join(packages, "cli", "src", "chat", "tui", "entry.tsx");

  it("GUARD: bounded census shards cover every source and the real production consumers", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(shards.flatMap((shard) => shard.files)).toEqual(files);
    for (const shard of shards) {
      expect(shard.files.length).toBeGreaterThan(0);
      expect(shard.files.length).toBeLessThanOrEqual(CENSUS_MAX_FILES);
      expect(shard.bytes).toBeLessThanOrEqual(shardBound(shard));
    }
    expect(files.includes(admission) && files.includes(tui), "the census must include real production consumers").toBe(true);
  });

  it.each(shards)("GUARD: every classified candidate across packages/*/src is removed by the real filter (shard $index)", async (shard) => {
    const names = new Set<string>();
    let bytes = 0;
    for (const file of shard.files) {
      // Keep answering runner messages between parses, without one corpus-wide deadline.
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      const source = readFileSync(file, "utf8");
      bytes += Buffer.byteLength(source, "utf8");
      expect(bytes, "source growth after collection must not exceed the shard byte bound").toBeLessThanOrEqual(shardBound(shard));
      const found = environmentNameCandidates(file, source);
      for (const name of found) names.add(name);
      if (file === admission) {
        expect(found.has("OMEGA_MANAGED_BEARER") && found.has("OMEGA_MANAGED_ACCOUNT_BEARER")).toBe(true);
      }
      if (file === tui) expect(found.has("OMEGA_MANAGED_DAEMON_URL")).toBe(true);
    }
    // The real filter classifies each key independently; all shard survivors must be empty.
    expect(unstripped(names, realFilter(), confirmedNames())).toEqual([]);
  }, 60_000);

  it("RED: the filtered environment cannot re-inherit a managed Object.prototype slot", () => {
    const name = "OMEGA_MANAGED_KI09_PROTO";
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, name);
    const filter = realFilter();
    try {
      Object.defineProperty(Object.prototype, name, { value: "KI09_FAKE_PROTO_MANAGED", writable: true, enumerable: true, configurable: true });
      const input = Object.create({ KI09_INHERITED_USER: "KI09_FAKE_INHERITED_USER" }) as NodeJS.ProcessEnv;
      const output = filter(input);
      const empty = filter({});
      // Test both lookup and own membership: an ordinary empty result would leak at fork.
      expect(name in input).toBe(true);
      expect(Object.getPrototypeOf(output)).toBe(null);
      expect(Object.getPrototypeOf(empty)).toBe(null);
      expect(Object.hasOwn(output, name) || name in output).toBe(false);
      expect(Object.hasOwn(empty, name) || name in empty).toBe(false);
      expect(Object.keys(empty)).toEqual([]);
      expect(Object.hasOwn(output, "KI09_INHERITED_USER")).toBe(true);
      expect(output.KI09_INHERITED_USER === "KI09_FAKE_INHERITED_USER").toBe(true);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, name);
      else Object.defineProperty(Object.prototype, name, previous);
    }
  });

  it("GUARD: copies everything else verbatim without mutating input or adding ambient values", () => {
    const filter = realFilter();
    const user = Object.freeze(Object.fromEntries([
      ["FI_API_KEY", "KI09_FAKE_USER_FI_KEY"], ["FI_SECRET_KEY", "KI09_FAKE_USER_FI_SECRET"],
      ["OMEGA_MODEL_API_KEY", "KI09_FAKE_USER_GATEWAY"], ["OMEGA_VERTEX_CREDS", "KI09_FAKE_USER_VERTEX"],
      ["OMEGA_VERTEX_SA", "KI09_FAKE_USER_VERTEX_ALIAS"], ["GOOGLE_APPLICATION_CREDENTIALS", "KI09_FAKE_USER_ADC"],
      ["OPENAI_API_KEY", "KI09_FAKE_USER_SESSION"], ["KI09_USER_MANIFEST_VALUE", "KI09_FAKE_USER_MANIFEST"],
      ["PATH", "KI09_FAKE_PATH"], ["HOME", "KI09_FAKE_HOME"], ["EMPTY", ""], ["UNSET", undefined],
      ["OMEGA_MANAGED", "KI09_FAKE_NEAR_PREFIX"], ["X_OMEGA_MANAGED_BEARER", "KI09_FAKE_NOT_PREFIX"],
      ["omega_managed", "KI09_FAKE_NEAR_PREFIX_LOWER"], ["x_omega_managed_bearer", "KI09_FAKE_NOT_PREFIX_LOWER"],
      ["__proto__", "KI09_FAKE_OWN_PROPERTY"]
    ]));
    const managed = { OMEGA_MANAGED_BEARER: "KI09_FAKE_PLATFORM_A", OMEGA_MANAGED_ACCOUNT_BEARER: "KI09_FAKE_PLATFORM_B",
      OMEGA_MANAGED_KI09_FAKE: "KI09_FAKE_PLATFORM_C", OMEGA_MANAGED_: "",
      // Windows environment names are case-insensitive: every spelling of a managed name is removed.
      Omega_Managed_Bearer: "KI09_FAKE_PLATFORM_D", omega_managed_account_bearer: "KI09_FAKE_PLATFORM_E", oMeGa_MaNaGeD_KI09_FAKE: "KI09_FAKE_PLATFORM_F" };
    const input = Object.freeze({ ...user, ...managed });
    const before = Object.entries(input);
    const output = filter(input);
    expect(Object.entries(output)).toEqual(Object.entries(user));
    expect(Object.entries(input)).toEqual(before);
    expect(output === input).toBe(false);
    expect(Object.hasOwn(output, "__proto__")).toBe(true);
    expect(filter({})).toEqual({});
    // Node fork includes enumerable inherited env keys too: preserve USER ones,
    // but do not let an inherited managed slot bypass the same policy.
    const prototype = Object.freeze({ KI09_INHERITED_USER: "KI09_FAKE_INHERITED_USER", OMEGA_MANAGED_INHERITED: "KI09_FAKE_INHERITED_PLATFORM" });
    const inherited = Object.freeze(Object.assign(Object.create(prototype) as NodeJS.ProcessEnv, { KI09_OWN_USER: "KI09_FAKE_OWN_USER" }));
    const inheritedOutput = filter(inherited);
    expect(inheritedOutput.KI09_INHERITED_USER === prototype.KI09_INHERITED_USER).toBe(true);
    expect(inheritedOutput.KI09_OWN_USER === inherited.KI09_OWN_USER).toBe(true);
    expect(Object.hasOwn(inheritedOutput, "OMEGA_MANAGED_INHERITED")).toBe(false);
    expect(Object.getPrototypeOf(inherited) === prototype).toBe(true);
  });
});
