import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

interface TestingEdge { file: string; specifier: string }

// Inspect source, not evaluated exports: an unused re-export still loads its module.
// Follow relative re-exports (including type-only ones), not other packages' graphs.
function walkPublicReExports(entry: URL, readSource = (file: URL) => readFileSync(file, "utf8")) {
  const seen = new Set<string>();
  const testingEdges: TestingEdge[] = [];
  const check = (file: URL, specifier: string) => {
    if (specifier === "@omega/core/testing" || specifier.startsWith("@omega/core/testing/")) {
      testingEdges.push({ file: file.href, specifier });
    }
  };
  const walk = (file: URL): void => {
    if (seen.has(file.href)) return;
    seen.add(file.href);
    // Missing source is an error, never a silently skipped branch. Repository ESM
    // specifiers use .js/.mjs/.cjs for their .ts/.mts/.cts source counterparts.
    const source = ts.createSourceFile(file.pathname, readSource(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        check(file, specifier);
        if (ts.isExportDeclaration(node) && (specifier.startsWith("./") || specifier.startsWith("../"))) {
          walk(new URL(specifier.replace(/\.([cm]?)js$/, ".$1ts"), file));
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteralLike(argument)) check(file, argument.text);
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        const expression = node.moduleReference.expression;
        if (expression && ts.isStringLiteral(expression)) check(file, expression.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  };
  walk(entry);
  return { files: [...seen], testingEdges };
}

describe("Studio public entry boundary", () => {
  // The first test pays a cold import of the whole Studio + Core module graph. On the c2.6
  // Route B line that takes 6-9 s under E2B (Vitest's default is 5 s), so both imports get 60 s.
  it("does not export the deterministic test fixture", async () => {
    const studio = await import("./index.js");
    expect(Object.hasOwn(studio, "createDeterministicStudioFixture")).toBe(false);
  }, 60_000);

  it("still exports the production server entry", async () => {
    const studio = await import("./index.js");
    expect(studio.startStudioServer).toBeTypeOf("function");
  }, 60_000);

  it("does not reach core testing through the public relative re-export graph", () => {
    const graph = walkPublicReExports(new URL("./index.ts", import.meta.url));
    // Non-vacuous: the walk must leave index.ts and follow the nested server barrel.
    expect(graph.files).toContain(new URL("./server.ts", import.meta.url).href);
    expect(graph.files).toContain(new URL("./http/server.ts", import.meta.url).href);
    expect(graph.testingEdges).toEqual([]);
  });

  it("recognizes the real fixture's testing import without evaluating the fixture", () => {
    const fixture = new URL("./fixture.ts", import.meta.url);
    expect(walkPublicReExports(fixture).testingEdges).toContainEqual({
      file: fixture.href, specifier: "@omega/core/testing"
    });
  });

  it("follows multiline named and namespace re-exports, terminates cycles, and ignores comments and strings", () => {
    const root = new URL("file:///studio-boundary-control/");
    const entry = new URL("index.ts", root);
    const barrel = new URL("barrel.ts", root);
    const leaf = new URL("leaf.ts", root);
    const sources = new Map([
      [entry.href, `
        // export * from "./missing.js";
        const note = 'import "@omega/core/testing"';
        export * from "./barrel.js";
        throw new Error("source must not be evaluated");
      `],
      [barrel.href, `
        export {
          scriptedModel as renamed
        } from "./leaf.js";
        export * as cycle from "./index.js";
      `],
      [leaf.href, 'export { scriptedModel } from "@omega/core/testing";']
    ]);
    const graph = walkPublicReExports(entry, (file) => {
      const source = sources.get(file.href);
      if (source === undefined) throw new Error(`Unexpected source: ${file.href}`);
      return source;
    });
    expect(graph.files).toEqual([entry.href, barrel.href, leaf.href]);
    expect(graph.testingEdges).toEqual([{ file: leaf.href, specifier: "@omega/core/testing" }]);
  });
});
