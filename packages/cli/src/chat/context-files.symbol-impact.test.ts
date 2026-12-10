import type { LocalSandbox } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  buildWorkspaceMap,
  formatWorkspaceMap,
  type ChatWorkspaceMap,
  type ChatWorkspaceSymbol
} from "./context-files.js";

// Local structural types keep the unpatched suite loadable: RED is missing behavior, not a missing export.
type Reference = {
  path: string;
  line: number;
  column: number;
  name: string;
  candidates: readonly ChatWorkspaceSymbol[];
  ambiguous: boolean;
};
type Impact = {
  resolution: "lexical-unresolved";
  scope: "target-file-not-function-body";
  coverage: "bounded-inventory-only";
  definitions: readonly ChatWorkspaceSymbol[];
  incoming: readonly Reference[];
  outgoing: readonly Reference[];
  tests: readonly Reference[];
  referenceLimitReached: boolean;
};

function impactOf(map: ChatWorkspaceMap): Impact {
  const impact = (map as ChatWorkspaceMap & { impact?: Impact }).impact;
  expect(impact, "an exact-symbol map query must expose bounded lexical impact candidates").toBeDefined();
  return impact!;
}

function workspace(files: Readonly<Record<string, string>>, denied: readonly string[] = []) {
  const reads: string[] = [];
  const listings: string[] = [];
  const sandbox = {
    async listFiles(dir: string): Promise<string[]> {
      listings.push(dir);
      if (Object.hasOwn(files, dir)) throw new Error("not a directory");
      const prefix = dir === "." ? "" : `${dir}/`;
      const entries = [...new Set(Object.keys(files)
        .filter((file) => file.startsWith(prefix))
        .map((file) => file.slice(prefix.length).split("/")[0]!))];
      if (entries.length === 0) throw new Error("missing directory");
      return entries;
    },
    async readFile(file: string): Promise<string> {
      reads.push(file);
      if (denied.includes(file)) throw new Error("read denied");
      if (!Object.hasOwn(files, file)) throw new Error("missing file");
      return files[file]!;
    }
  } as unknown as LocalSandbox;
  return { sandbox, reads, listings };
}

const chain = {
  "a-entry.ts": "export function entry() {\n  return service();\n}\n",
  "b-service.ts": "export function service() {\n  helper();\n  return 1;\n}\n",
  "c-helper.ts": "export function helper() {\n  service();\n  return leaf();\n}\n",
  "d-other.ts": "export function helper() { return 7; }\n",
  "e-service.test.ts": "import { service } from './b-service.js';\nservice();\n",
  "f-grandparent.ts": "export function grandparent() {\n  return entry();\n}\n",
  "g-leaf.ts": "export function leaf() { return 3; }\n"
};

function locations(rows: readonly Reference[]): string[] {
  return rows.map((row) => `${row.path}:${row.line}:${row.column}:${row.name}`);
}

describe("bounded lexical symbol impact (rank 29 draft)", () => {
  it("RED-01 returns direct candidates and test provenance without expanding a cycle", async () => {
    const { sandbox, reads } = workspace(chain);
    const impact = impactOf(await buildWorkspaceMap(sandbox, "service"));
    expect(impact).toMatchObject({
      resolution: "lexical-unresolved",
      scope: "target-file-not-function-body",
      coverage: "bounded-inventory-only",
      referenceLimitReached: false
    });
    expect(impact.definitions.map((symbol) => `${symbol.path}:${symbol.line}`)).toEqual(["b-service.ts:1"]);
    expect(locations(impact.incoming)).toEqual([
      "a-entry.ts:2:10:service", "c-helper.ts:2:3:service", "e-service.test.ts:2:1:service"
    ]);
    expect(locations(impact.outgoing)).toEqual(["b-service.ts:2:3:helper"]);
    expect(locations(impact.tests)).toEqual(["e-service.test.ts:2:1:service"]);
    expect([...impact.incoming, ...impact.outgoing].some((row) => row.path === "f-grandparent.ts" || row.name === "leaf")).toBe(false);
    expect(reads).toEqual(Object.keys(chain).sort());
  });

  it("RED-02 retains both same-named candidates rather than inventing a unique callee", async () => {
    const { sandbox } = workspace(chain);
    const impact = impactOf(await buildWorkspaceMap(sandbox, "service"));
    expect(impact.outgoing).toHaveLength(1);
    expect(impact.outgoing[0]).toMatchObject({ name: "helper", ambiguous: true });
    expect(impact.outgoing[0]!.candidates.map((symbol) => `${symbol.path}:${symbol.line}`)).toEqual([
      "c-helper.ts:1", "d-other.ts:1"
    ]);
    expect(impact.incoming.every((row) => row.ambiguous === false)).toBe(true);
    expect(impact.resolution).toBe("lexical-unresolved"); // One candidate still is not proven compiler resolution.
  });

  it("RED-03 preserves ambiguous target definitions and exposes the same view through JSON", async () => {
    const { sandbox } = workspace({ ...chain, "h-other-service.ts": "export function service() {}\n" });
    const map = await buildWorkspaceMap(sandbox, "service");
    const impact = impactOf(map);
    expect(impact.definitions.map((symbol) => symbol.path)).toEqual(["b-service.ts", "h-other-service.ts"]);
    expect(impact.incoming.every((row) => row.ambiguous && row.candidates.length === 2)).toBe(true);
    expect(JSON.parse(formatWorkspaceMap(map, true)).map.impact).toEqual(impact);
  });

  it("RED-04 bounds reference output and honestly signals the cap", async () => {
    const { sandbox } = workspace({
      "a-caller.ts": "service();\n".repeat(70),
      "b-service.ts": "export function service() {}\n"
    });
    const impact = impactOf(await buildWorkspaceMap(sandbox, "service"));
    expect(impact.referenceLimitReached).toBe(true);
    expect(impact.incoming).toHaveLength(64);
    expect(impact.incoming[0]).toMatchObject({ path: "a-caller.ts", line: 1, column: 1 });
    expect(impact.incoming[63]).toMatchObject({ path: "a-caller.ts", line: 64, column: 1 });
    expect(impact.outgoing).toEqual([]);
  });

  it("RED-05 distinguishes columns, skips declarations, and preserves literal identifier names", async () => {
    const { sandbox } = workspace({
      "a-call.ts": "$service(); $service(); service(); serviceExtra();\n",
      "b-service.ts": "export function $service() {}\n",
      "c-other.ts": "export function service() {}\nexport function serviceExtra() {}\n"
    });
    const impact = impactOf(await buildWorkspaceMap(sandbox, "$service"));
    expect(locations(impact.incoming)).toEqual(["a-call.ts:1:1:$service", "a-call.ts:1:13:$service"]);
    expect(impact.outgoing).toEqual([]);
    expect(impact.incoming.every((row) => row.name === "$service")).toBe(true);
  });

  it("RED-06 reports an empty bounded view for absent or non-exact names, never fuzzy edges", async () => {
    for (const query of ["missing", "Service", "serv.*", "service["]) {
      const { sandbox } = workspace(chain);
      const impact = impactOf(await buildWorkspaceMap(sandbox, query));
      expect(impact).toMatchObject({
        coverage: "bounded-inventory-only", definitions: [], incoming: [], outgoing: [], tests: [], referenceLimitReached: false
      });
    }
  });

  it("RED-07 labels file-scope lexical noise as unresolved rather than claiming a call graph", async () => {
    const { sandbox } = workspace({
      "a-call.ts": "// service() is a comment, not an executed call.\n",
      "b-service.ts": "export function service() {}\nexport function sibling() { helper(); }\n",
      "c-helper.ts": "export function helper() {}\n"
    });
    const impact = impactOf(await buildWorkspaceMap(sandbox, "service"));
    expect(impact.scope).toBe("target-file-not-function-body");
    expect(impact.resolution).toBe("lexical-unresolved");
    expect(impact.incoming[0]).toMatchObject({ path: "a-call.ts", line: 1 });
    expect(impact.outgoing[0]).toMatchObject({ path: "b-service.ts", line: 2, name: "helper" });
  });

  it("RED-08 recognizes supported test-path conventions without labeling ordinary callers as tests", async () => {
    const testPaths = ["b-service.spec.ts", "service_test.go", "test_service.py", "tests/case.ts", "__tests__/case.ts"];
    const files = {
      ...Object.fromEntries(testPaths.map((file) => [file, "service();\n"])),
      "a-service.ts": "export function service() {}\n",
      "ordinary.ts": "service();\n"
    };
    const { sandbox } = workspace(files);
    const impact = impactOf(await buildWorkspaceMap(sandbox, "service"));
    expect(impact.tests.map((row) => row.path).sort()).toEqual([...testPaths].sort());
    expect(impact.tests.every((row) => row.line === 1 && row.column === 1)).toBe(true);
    expect(impact.incoming.some((row) => row.path === "ordinary.ts")).toBe(true);
  });

  it("CONTROL-01 preserves ordinary maps and does not add impact without a nonblank query", async () => {
    for (const query of [undefined, "   "]) {
      const { sandbox, reads } = workspace(chain);
      const map = await buildWorkspaceMap(sandbox, query);
      expect(map.protocol).toBe("omega-chat-workspace-map/v0");
      expect(map.symbols.map((symbol) => symbol.name)).toEqual(["entry", "service", "helper", "helper", "grandparent", "leaf"]);
      expect(Object.hasOwn(map, "impact")).toBe(false);
      expect(reads).toEqual(Object.keys(chain).sort());
    }
  });

  it("CONTROL-02 preserves lexical map ranking and human rendering", async () => {
    const { sandbox } = workspace(chain);
    const map = await buildWorkspaceMap(sandbox, "service");
    expect(map.entries).toEqual(["b-service.ts", "e-service.test.ts"]);
    expect(map.symbols.map((symbol) => symbol.name)).toEqual(["service"]);
    expect(map.query).toMatchObject({ matchedEntries: 2, matchedSymbols: 1, totalEntries: 7, totalSymbols: 6 });
    expect(formatWorkspaceMap(map, false)).toContain("b-service.ts:1  function service");
    expect(JSON.parse(formatWorkspaceMap(map, true)).map.protocol).toBe("omega-chat-workspace-map/v0");
  });

  it("CONTROL-03 keeps exclusion and read-denial boundaries and performs no second reads", async () => {
    const { sandbox, reads, listings } = workspace({
      ...chain,
      ".hidden/ignored.ts": "service();\n",
      "node_modules/ignored.ts": "service();\n",
      "z-denied.ts": "service();\n"
    }, ["z-denied.ts"]);
    const map = await buildWorkspaceMap(sandbox, "service");
    expect(reads).toEqual([...Object.keys(chain), "z-denied.ts"].sort());
    expect(new Set(reads).size).toBe(reads.length);
    expect(listings).not.toContain(".hidden");
    expect(listings).not.toContain("node_modules");
    expect(map.symbols.map((symbol) => symbol.name)).toEqual(["service"]);
    // If the additive view is present, it must not manufacture evidence for the denied file.
    const impact = (map as ChatWorkspaceMap & { impact?: Impact }).impact;
    expect(impact?.incoming.some((row) => row.path === "z-denied.ts") ?? false).toBe(false);
  });

  it("CONTROL-04 keeps the existing large-file omission and never harvests its references", async () => {
    const { sandbox, reads } = workspace({ ...chain, "z-large.ts": `${" ".repeat(200_001)}service();\n` });
    const map = await buildWorkspaceMap(sandbox, "service");
    expect(map.omitted).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "large-file", count: 1 })]));
    expect(reads.filter((file) => file === "z-large.ts")).toHaveLength(1);
    const impact = (map as ChatWorkspaceMap & { impact?: Impact }).impact;
    expect(impact?.incoming.some((row) => row.path === "z-large.ts") ?? false).toBe(false);
  });

  it("CONTROL-05 keeps the eighty-file symbol-read ceiling", async () => {
    const files = Object.fromEntries(Array.from({ length: 81 }, (_, index) => [
      `f${String(index).padStart(3, "0")}.ts`, index === 0 ? "export function service() {}\n" : "service();\n"
    ]));
    const { sandbox, reads } = workspace(files);
    const map = await buildWorkspaceMap(sandbox, "service");
    expect(reads).toHaveLength(80);
    expect(reads).not.toContain("f080.ts");
    expect(map.omitted).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "symbol-file-limit", count: 1 })]));
    const impact = (map as ChatWorkspaceMap & { impact?: Impact }).impact;
    expect(impact?.incoming.some((row) => row.path === "f080.ts") ?? false).toBe(false);
  });
});
