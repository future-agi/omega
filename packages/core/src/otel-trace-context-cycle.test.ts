import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const CORE = fileURLToPath(new URL("../", import.meta.url));
const SRC = join(CORE, "src");

const isOtel = (file: string): boolean => /^(?:otel(?:-[^/]+)?|tracing)\.[cm]?[jt]s$/.test(file);
const isTraceContext = (file: string): boolean => file.startsWith("trace-context/");

// This is a source-layer boundary, not an evaluation-order check. Include type references,
// re-exports (including barrels), and literal lazy imports as well as eager runtime imports.
function importSpecifiers(source: ts.SourceFile): ts.StringLiteralLike[] {
  const specifiers: ts.StringLiteralLike[] = [];
  function add(specifier: ts.Node | undefined): void {
    if (specifier !== undefined && ts.isStringLiteralLike(specifier)) specifiers.push(specifier);
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node.arguments[0]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

type Graph = ReadonlyMap<string, readonly string[]>;

function buildGraph(): Graph {
  function configError(diagnostic: ts.Diagnostic): never {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  }
  const config = ts.getParsedCommandLineOfConfigFile(join(CORE, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: configError
  });
  if (config === undefined) throw new Error("Could not read the Core tsconfig");
  if (config.errors[0] !== undefined) configError(config.errors[0]);

  const id = (file: string): string => relative(SRC, file).split(sep).join("/");
  const canonical = (file: string): string => ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase();
  const cache = ts.createModuleResolutionCache(CORE, canonical, config.options);
  const files = new Set(config.fileNames.filter((file) => isOtel(id(file)) || isTraceContext(id(file))));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), {
      languageVersion: ts.ScriptTarget.Latest,
      impliedNodeFormat: ts.getImpliedNodeFormatForFile(file, cache.getPackageJsonInfoCache(), ts.sys, config.options)
    }, true);
    const deps: string[] = [];
    for (const specifier of importSpecifiers(source)) {
      const mode = ts.getModeForUsageLocation(source, specifier, config.options);
      const target = ts.resolveModuleName(specifier.text, file, config.options, ts.sys, cache, undefined, mode)
        .resolvedModule?.resolvedFileName;
      if (target === undefined) continue;
      const targetId = id(target);
      if (targetId.startsWith("../") || !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(targetId)) continue;
      // Follow resolved sources too, for example an .mts bridge outside the tsconfig's include glob.
      files.add(target);
      deps.push(targetId);
    }
    graph.set(id(file), deps);
  }
  return graph;
}

function shortestPaths(graph: Graph, from: string): Map<string, readonly string[]> {
  const paths = new Map<string, readonly string[]>([[from, [from]]]);
  // Map iteration visits new entries in insertion order, giving a breadth-first walk.
  for (const [file, path] of paths) {
    for (const next of graph.get(file) ?? []) {
      if (!paths.has(next)) paths.set(next, [...path, next]);
    }
  }
  return paths;
}

it("keeps OTel and trace-context out of the same source import cycle", () => {
  const graph = buildGraph();
  const otel = [...graph.keys()].filter(isOtel);
  const context = [...graph.keys()].filter(isTraceContext);
  expect(otel).not.toHaveLength(0);
  expect(context).not.toHaveLength(0);

  // Different files can legitimately depend across the boundary in opposite directions.
  // Only a return path to the same module closes a cycle, possibly through another package file.
  const pathsFromOtel = otel.map((file) => [file, shortestPaths(graph, file)] as const);
  const cycles = new Set<string>();
  for (const file of context) {
    const outward = shortestPaths(graph, file);
    for (const [exporter, inward] of pathsFromOtel) {
      const there = inward.get(file);
      const back = outward.get(exporter);
      if (there !== undefined && back !== undefined) cycles.add([...there, ...back.slice(1)].join(" -> "));
    }
  }
  expect([...cycles]).toEqual([]);
}, 20_000);
