import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// `omega dev` and `omega serve` run projects in the Omega Studio worker, which loads this package through
// its protected loader (packages/studio/src/worker/worker-main.ts, sourceFormatFor). That loader admits
// JavaScript and TypeScript modules only. An import attribute such as `with { type: "json" }` makes Node
// report the json format, and the worker stops with SOURCE_FORMAT_UNSUPPORTED before it is ready. The
// learned-v1 weights were once imported that way, and every `omega dev` and `omega serve` start failed.
const SRC = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

/** Non-test TypeScript sources of this package: what its build compiles and the worker loads. */
function productionSources(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) files.push(at);
    }
  };
  walk(SRC);
  return files.sort();
}

/** Each module load in `text` that the protected worker would refuse, as `name:line specifier (why)`. */
function refusedModuleLoads(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const refused: string[] = [];
  const refuse = (node: ts.Node, specifier: string, why: string): void => {
    refused.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${specifier} (${why})`);
  };
  const check = (node: ts.Node, specifier: string, hasAttributes: boolean): void => {
    if (hasAttributes) refuse(node, specifier, "import attributes");
    else if (/^\.\.?\//.test(specifier) && !WORKER_SOURCE_EXTENSIONS.has(path.extname(specifier))) refuse(node, specifier, "not a JavaScript module");
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      check(node, node.moduleSpecifier.text, node.attributes !== undefined);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier, options] = node.arguments;
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) check(node, specifier.text, options !== undefined);
      else if (options !== undefined) refuse(node, "<computed>", "import attributes");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return refused;
}

describe("the Studio worker can load every module of @omega/memory", () => {
  it("the scan refuses the JSON module import that stopped the worker, and passes ordinary imports (control)", () => {
    const control = [
      "import modelData from \"./data/memory-rerank-learned-v1.json\" with { type: \"json\" };",
      "import { applyMemorySelectionRerank } from \"../memory-selection-rerank.js\";",
      "const lazy = import(\"./weights.json\", { with: { type: \"json\" } });",
      "export { default as table } from \"./table.json\";",
      "import type { MemoryRecord } from \"./types.js\";",
      "const optional = import(\"node:sqlite\");"
    ].join("\n");
    expect(refusedModuleLoads("control.ts", control)).toEqual([
      "control.ts:1 ./data/memory-rerank-learned-v1.json (import attributes)",
      "control.ts:3 ./weights.json (import attributes)",
      "control.ts:4 ./table.json (not a JavaScript module)"
    ]);
  });

  // This test parses every production source (300+ files) with the TypeScript scanner. It takes ~1 s alone, but in a full
  // parallel suite on a loaded shared VM (load 17-70) it has run 5-9 s and tripped the default 5 s timeout with no
  // assertion failure. A per-test 30 s budget absorbs that load; the assertions are unchanged, so real regressions still fail.
  it("no production source loads a module the protected worker refuses (a JSON module or any import attributes)", () => {
    const files = productionSources();
    expect(files.length).toBeGreaterThan(100);
    expect(files.map((file) => path.relative(SRC, file))).toContain("memory-rerank-learned-v1.ts");
    expect(files.flatMap((file) => refusedModuleLoads(path.relative(SRC, file), readFileSync(file, "utf8")))).toEqual([]);
  }, 30_000);

  it("ships the sealed learned-v1 fit as a TypeScript module with the sealed JSON record's exact values", async () => {
    const sealed = readFileSync(new URL("./data/memory-rerank-learned-v1.json", import.meta.url));
    expect(createHash("sha256").update(sealed).digest("hex")).toBe("23a6a10a4a04ccb10e089df54efc8f8295bd8b7ecd2fc6ecd3e4523196330720");
    const { MEMORY_LEARNED_V1_MODEL } = await import("./data/memory-rerank-learned-v1-model.js");
    expect(MEMORY_LEARNED_V1_MODEL).toStrictEqual(JSON.parse(sealed.toString("utf8")) as unknown);
  });
});
