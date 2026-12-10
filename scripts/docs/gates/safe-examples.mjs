/**
 * @module gates/safe-examples
 *
 * An example that hands a model shell, filesystem-write or network tools shows how that is kept
 * safe (A4.10 `safe-examples`, packet G5; closes QA-10). For every code file a page includes, the
 * whole file is read with the TypeScript parser:
 *
 *   unguarded-risky-tool  the file gives a model a risky tool and shows neither an approval gate nor
 *                         a sandbox policy, and carries no `// (n)` annotation that explains why not.
 *                         Key: `<file>#<the first risky name>`.
 *   risky-tools-unreadable  risky-tools.json does not parse.
 *
 * Risky, from `risky-tools.json` (A4-CR3.15):
 *   - a listed export is used (`createFullAccessAgentToolkit`, `createWebFetchTool`, ...);
 *   - or the file writes its own tool, an object with `execute` and a `name` or `inputSchema`, whose
 *     annotations say `risk: "high"` / `"critical"` or `destructive: true`, or whose `execute` runs a
 *     shell (a `child_process` function), writes files (an `fs` write function) or calls `fetch`.
 * Guarded: the file uses a listed safeguard: an approval handler or threshold (`approveTool`,
 * `approvalRiskThreshold`, `createPermissionApprovalHandler`) or a sandbox and its policy
 * (`LocalSandbox`, `DockerSandbox`, `commandApproval`, `commandAllowlist`, `confineShell`, ...).
 * Annotated: a line comment `// (n) ...` that names the approval or the sandbox, which is how the
 * page explains why this example needs neither (for instance, a read-only tool under test).
 *
 * Names count only as code (identifiers, object keys), never inside comments or strings. Included
 * files under `examples/docs/migrate/<framework>/before/` are another framework's code and are
 * skipped. Severity: warnings; `--release` fails on them (A4 rule 8). Nothing goes into baseline.json.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { readGateJson } from "./_gate-data.mjs";
import { loadTypescript } from "./_load-typescript.mjs";
import { CODE_FILE, includeTargets } from "./_page-includes.mjs";

export const RISKY_FILE = "risky-tools.json";
const WARN = { severity: "warning" };
const ANNOTATION = /\/\/\s*\(\d+\)[^\n]*\b(?:approv|sandbox)/i;
const MIGRATION_BEFORE = /^examples\/docs\/migrate\/[^/]+\/before\//;

function scriptKind(ts, file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.[cm]?ts$/.test(file)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

const propertyKey = (ts, property) => (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null);

/** Calls in a function body: `{ name, object }` (object: the identifier before the dot), and its dynamic imports. */
function callsIn(ts, body) {
  const calls = [];
  const imports = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) imports.add(node.arguments[0].text);
      else if (ts.isIdentifier(callee)) calls.push({ name: callee.text, object: null });
      else if (ts.isPropertyAccessExpression(callee)) calls.push({ name: callee.name.text, object: ts.isIdentifier(callee.expression) ? callee.expression.text : null });
    }
    ts.forEachChild(node, visit);
  };
  if (body) visit(body);
  return { calls, imports };
}

/** What a tool the file writes itself gives the model, or null when it is not a tool or not risky. */
function toolRisk(ts, node, scope, lists) {
  const props = new Map();
  for (const property of node.properties) {
    const key = propertyKey(ts, property);
    if (key) props.set(key, property);
  }
  const execute = props.get("execute");
  if (!execute || !(props.has("name") || props.has("inputSchema"))) return null;
  const gives = new Set();
  const annotations = props.get("annotations");
  if (annotations && ts.isPropertyAssignment(annotations) && ts.isObjectLiteralExpression(annotations.initializer)) {
    for (const entry of annotations.initializer.properties) {
      if (!ts.isPropertyAssignment(entry)) continue;
      const key = propertyKey(ts, entry);
      if (key === "risk" && ts.isStringLiteralLike(entry.initializer) && /^(?:high|critical)$/.test(entry.initializer.text)) gives.add(`risk "${entry.initializer.text}"`);
      if (key === "destructive" && entry.initializer.kind === ts.SyntaxKind.TrueKeyword) gives.add("destructive");
    }
  }
  const body = ts.isMethodDeclaration(execute) ? execute.body : ts.isPropertyAssignment(execute) ? execute.initializer : null;
  const { calls, imports } = callsIn(ts, body);
  const dynamicShell = [...imports].some((module) => lists.shellModules.includes(module));
  const fsInScope = scope.fs || [...imports].some((module) => lists.fsModules.includes(module));
  for (const call of calls) {
    if (scope.shell.has(call.name) || (call.object && scope.shell.has(call.object)) || (dynamicShell && lists.shellFunctions.includes(call.name))) gives.add("shell");
    if (fsInScope && lists.fsWriteFunctions.includes(call.name)) gives.add("filesystem-write");
    if (!call.object && lists.networkFunctions.includes(call.name)) gives.add("network");
  }
  if (gives.size === 0) return null;
  const name = props.get("name");
  const label = name && ts.isPropertyAssignment(name) && ts.isStringLiteralLike(name.initializer) ? `tool "${name.initializer.text}"` : "a tool it defines";
  return { name: label, gives: [...gives] };
}

/**
 * What one file does with risky tools: `{ risky: [{ name, gives, line }], guards, annotated }`, with
 * `line` 1-based. `lists` is risky-tools.json.
 */
export function analyseSource(ts, file, text, lists) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const scope = { shell: new Set(), fs: false };
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    const bound = [];
    if (clause?.name) bound.push(clause.name.text);
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) bound.push(named.name.text);
    if (named && ts.isNamedImports(named)) for (const element of named.elements) bound.push(element.name.text);
    if (lists.shellModules.includes(module)) for (const name of bound) scope.shell.add(name);
    if (lists.fsModules.includes(module)) scope.fs = true;
  }
  const names = new Map();
  const tools = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && !names.has(node.text)) names.set(node.text, lineOf(node));
    if (ts.isObjectLiteralExpression(node)) {
      const tool = toolRisk(ts, node, scope, lists);
      if (tool) tools.push({ ...tool, line: lineOf(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const risky = [
    ...Object.entries(lists.risky ?? {})
      .filter(([name]) => names.has(name))
      .map(([name, gives]) => ({ name, gives, line: names.get(name) })),
    ...tools
  ].sort((left, right) => left.line - right.line);
  return { risky, guards: Object.keys(lists.guards ?? {}).filter((name) => names.has(name)), annotated: ANNOTATION.test(text) };
}

export const gate = {
  name: "safe-examples",
  description: "an included example that gives a model shell, filesystem-write or network tools shows an approval gate or sandbox policy, or says why not",
  check(context, report) {
    const data = readGateJson(context.root, RISKY_FILE);
    if (data.error) {
      report(data.file, 0, "risky-tools-unreadable", data.error, { key: RISKY_FILE });
      return;
    }
    if (data.missing) {
      context.note?.(`safe-examples: ${data.file} is missing; nothing checked`);
      return;
    }
    const lists = { shellModules: [], shellFunctions: [], fsModules: [], fsWriteFunctions: [], networkFunctions: [], ...data.data };
    let ts = null;
    const results = new Map();
    const analyse = (file) => {
      if (!results.has(file)) {
        let result = null;
        try {
          result = analyseSource(ts, file, readFileSync(path.join(context.root, file), "utf8"), lists);
        } catch {
          result = null;
        }
        results.set(file, result);
      }
      return results.get(file);
    };
    for (const page of context.pages) {
      for (const target of includeTargets(page)) {
        if (!CODE_FILE.test(target.path) || MIGRATION_BEFORE.test(target.path) || !context.isFile(target.path)) continue;
        ts ??= loadTypescript();
        if (!ts) {
          context.note?.("safe-examples: typescript could not be loaded; nothing checked");
          return;
        }
        const result = analyse(target.path);
        if (!result || result.risky.length === 0 || result.guards.length > 0 || result.annotated) continue;
        const first = result.risky[0];
        const what = [...new Set(result.risky.flatMap((entry) => entry.gives))].join(", ");
        report(
          page.file,
          target.line,
          "unguarded-risky-tool",
          `${target.path} gives a model risky tools (${what}; \`${first.name}\` at line ${first.line}) but shows no approval gate or sandbox policy ` +
            `(\`approveTool\`, \`LocalSandbox\`, \`commandApproval\`, ...): add one, or explain why the example needs none in a \`// (n)\` annotation that names the approval or sandbox`,
          { key: `${target.path}#${first.name}`, ...WARN }
        );
      }
    }
  }
};
