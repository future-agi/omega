// Source and deterministic origin controls only. The ordinary CLI bundle post-check is a
// separate required proof; these tests do not certify a bundle or production masking.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const studio = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./core-origin.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

function sourceFile(file: string): string | undefined {
  const source = file.replace(/\/dist\//g, "/src/").replace(/\.d\.(?:ts|mts|cts)$/, ".js");
  const stem = source.replace(/\.(?:[cm]?js|jsx)$/, "");
  return [stem + ".ts", stem + ".tsx", stem + ".mts", stem + ".cts", source,
    path.join(source, "index.ts")].find((candidate) => existsSync(candidate) && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(candidate));
}
function targets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(targets);
}
function dependencies(from: string, specifier: string): string[] {
  if (specifier.startsWith(".")) {
    if (/\.(?:json|css|svg)$/.test(specifier)) return [];
    const resolved = sourceFile(path.resolve(path.dirname(from), specifier));
    if (resolved === undefined) throw new Error(`Unresolved source edge: ${from} -> ${specifier}`);
    return [resolved];
  }
  const workspace = /^@omega\/([^/]+)(.*)$/.exec(specifier);
  if (workspace === null) return [];
  const root = path.join(repo, "packages", workspace[1]!);
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const key = workspace[2] === "" ? "." : "." + workspace[2];
  const exports = manifest["exports"];
  const value = exports !== null && typeof exports === "object" && !Array.isArray(exports) &&
    Object.keys(exports).some((name) => name.startsWith("."))
    ? (exports as Record<string, unknown>)[key]
    : key === "." ? exports ?? manifest["main"] ?? "./src/index.ts" : undefined;
  const resolved = [...new Set(targets(value).map((target) => sourceFile(path.resolve(root, target)))
    .filter((file): file is string => file !== undefined))];
  if (resolved.length === 0) throw new Error(`Unresolved workspace source edge: ${specifier}`);
  return resolved;
}
function graphProblems(entry: string): { files: string[]; problems: string[] } {
  const seen = new Set<string>(), queue = [entry], problems: string[] = [];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const edge = (specifier: string) => queue.push(...dependencies(file, specifier));
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined &&
          ts.isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
        if (!typeOnly) {
          if (specifier === "@omega/core" &&
              ((ts.isImportDeclaration(node) && node.importClause?.namedBindings !== undefined &&
                ts.isNamespaceImport(node.importClause.namedBindings)) ||
               (ts.isExportDeclaration(node) && node.exportClause !== undefined && ts.isNamespaceExport(node.exportClause)))) {
            problems.push(`${file}: Core namespace materialization`);
          }
          // Named type-only bindings do not create a runtime dependency.
          const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
          if (!(clause?.name === undefined && clause?.namedBindings !== undefined &&
                ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every((binding) => binding.isTypeOnly))) edge(specifier);
        }
      }
      if (ts.isCallExpression(node)) {
        const argument = node.arguments[0];
        const expression = node.expression;
        if (ts.isPropertyAccessExpression(expression) && expression.name.text === "resolve" &&
            ts.isMetaProperty(expression.expression) && expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
            argument !== undefined && ts.isStringLiteralLike(argument) && argument.text.startsWith("@omega/")) {
          problems.push(`${file}: held-scope import.meta.resolve`);
        }
        if (expression.kind === ts.SyntaxKind.ImportKeyword && argument !== undefined && ts.isStringLiteralLike(argument)) edge(argument.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { files: [...seen], problems };
}

describe("worker Core bundle source controls", () => {
  it("has no Core namespace imports or held-scope import.meta.resolve in the reachable source graph", () => {
    const graph = graphProblems(path.join(studio, "src/worker/worker-main.ts"));
    expect(graph.files).toContain(path.join(studio, "src/worker/core-origin.ts"));
    expect(graph.files).toContain(path.join(studio, "src/module-scope.ts"));
    expect(graph.problems).toEqual([]);
  }, 30_000);

  it("keeps the variable-URL namespace import call site in module-scope", () => {
    const origin = ts.createSourceFile("core-origin.ts", readFileSync(path.join(studio, "src/worker/core-origin.ts"), "utf8"), ts.ScriptTarget.Latest, true);
    const scope = ts.createSourceFile("module-scope.ts", readFileSync(path.join(studio, "src/module-scope.ts"), "utf8"), ts.ScriptTarget.Latest, true);
    const imports: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) imports.push(node);
      ts.forEachChild(node, visit);
    };
    visit(origin);
    expect(imports).toHaveLength(0);
    const loader = scope.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "loadWorkerCoreNamespace");
    expect(loader).toBeDefined();
    if (loader === undefined) throw new Error("Missing vouched namespace loader");
    visit(loader);
    expect(imports).toHaveLength(1);
    expect(imports[0]?.arguments[0] !== undefined && ts.isIdentifier(imports[0].arguments[0])).toBe(true);
  });
});

const cases = [
  // Native built producer control alongside the VM fault schedule; neither certifies a bundle.
  "origin-native",
  "identity-native", "identity-mismatch", "identity-second-instance", "identity-other-realm",
  "import-throws", "import-rejects", "import-nonobject", "import-null", "import-missing-binding",
  "origin-simulated-bundle", "origin-resolve-throws", "origin-resolve-nonfile",
  "origin-resolve-missing", "origin-nonfile-parent"
] as const;
describe("worker Core verified origin and case-B refusal", () => {
  for (const name of cases) {
    it(name, async () => {
      const directory = await mkdtemp(path.join(studio, ".g1-core-origin-"));
      directories.push(directory);
      const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      });
      const { stdout } = await run(process.execPath, ["--experimental-vm-modules", fixture, name, directory], {
        cwd: directory, env, timeout: 90_000, maxBuffer: 1024 * 1024
      });
      expect(JSON.parse(stdout.trim())).toEqual({ case: name, status: "PASS", kind: "local-origin-identity-control", certifying: false });
    }, 95_000);
  }
});
