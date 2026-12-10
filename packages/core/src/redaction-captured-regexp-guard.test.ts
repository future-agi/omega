import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// RL 1900/1904/1906 class guard. A redaction or secret-masking module (packages/core, and the @omega/memory scan core
// redaction relies on) must not call a regular-expression method that is looked up on RegExp.prototype when the call
// runs: `test` and `exec` directly, or String.prototype `match`, `matchAll`, `search`, `replace`, `replaceAll` and
// `split`, which dispatch through RegExp.prototype[Symbol.*]. Code that replaced one of those methods would decide what
// gets masked. These modules call the helpers in their package's own-fields.ts (regExpTest, regExpTester, regExpExec,
// regExpReplace, regExpMatch, regExpMatchAll), which use the methods captured at load.
//
// Rules, failing closed:
// - any `test`, `exec`, `match`, `matchAll` or `search` call is a violation (a string argument to match, matchAll or
//   search is made into a RegExp and dispatched the same way);
// - a `replace`, `replaceAll` or `split` call passes only when the type checker proves its first argument is a string:
//   a string separator or search value never reaches RegExp.prototype;
// - the `.call` / `.apply` forms are checked as the call they make, and reading `[Symbol.match]`, `[Symbol.matchAll]`,
//   `[Symbol.replace]`, `[Symbol.search]` or `[Symbol.split]` is a violation.
// The guard is generative: it scans every secret-redaction*.ts under packages/core/src plus the named secret-mask modules
// (core's, and @omega/memory's guards/secret-scan.ts), so a new module or a new call is checked without editing this
// file. Out of scope: packages/cli masking (a residual row for fi-security: it depends on an unfrozen RegExp.prototype),
// flag and source getters read while a module loads, and replaced String.prototype or Array.prototype methods.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CORE_SRC = "packages/core/src";
const SECRET_REDACTION_FILE = /^secret-redaction.*\.ts$/u;
/** Secret-mask modules outside the secret-redaction*.ts naming (repo-relative): core's, and the @omega/memory scan core
 * redaction judges command-line candidates with (RL 1904(2)/1906). */
const SECRET_MASK_MODULES = ["packages/core/src/json-text-redaction.ts", "packages/core/src/runtime-tool-result-screen.ts",
  "packages/memory/src/guards/secret-scan.ts"];

const ALWAYS_DISPATCHED = new Set(["test", "exec", "match", "matchAll", "search"]);
const DISPATCHED_UNLESS_STRING = new Set(["replace", "replaceAll", "split"]);
const SYMBOL_METHODS = new Set(["match", "matchAll", "replace", "search", "split"]);

function isSourceModule(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".d.ts") && !/\.test\.ts$/u.test(name);
}

function walk(directory: string, found: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, found);
    else if (SECRET_REDACTION_FILE.test(entry.name) && isSourceModule(entry.name)) found.push(full);
  }
}

/** Every guarded module, repo-relative and sorted. */
export function guardedModules(root: string = REPO_ROOT): string[] {
  const found: string[] = [];
  walk(path.join(root, CORE_SRC), found);
  const relative = found.map((file) => path.relative(root, file).split(path.sep).join("/"));
  return [...new Set([...relative, ...SECRET_MASK_MODULES])].sort();
}

// One file at a time is enough: a type the file declares or infers is checked, and an imported name (not resolved
// here) has the error type, which is not a string, so it fails closed. The lib files are parsed once and shared.
const COMPILER_OPTIONS: ts.CompilerOptions = {
  noEmit: true,
  noResolve: true,
  types: [],
  lib: ["lib.es2022.d.ts"],
  target: ts.ScriptTarget.ES2022,
  strict: true,
  skipLibCheck: true
};
const libFiles = new Map<string, ts.SourceFile | undefined>();

/** `name:line: text` for every call in `sourceText` that reaches a RegExp method looked up when it runs. */
export function uncapturedRegExpCalls(name: string, sourceText: string): string[] {
  const fileName = path.join(REPO_ROOT, "__guard__", name);
  const host = ts.createCompilerHost(COMPILER_OPTIONS, true);
  const readLibFile = host.getSourceFile.bind(host);
  host.getSourceFile = (requested, languageVersion, onError, shouldCreate) => {
    if (requested === fileName) return ts.createSourceFile(requested, sourceText, languageVersion, true, ts.ScriptKind.TS);
    if (!libFiles.has(requested)) libFiles.set(requested, readLibFile(requested, languageVersion, onError, shouldCreate));
    return libFiles.get(requested);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (requested) => requested === fileName || fileExists(requested);
  const readFile = host.readFile.bind(host);
  host.readFile = (requested) => (requested === fileName ? sourceText : readFile(requested));
  const program = ts.createProgram({ rootNames: [fileName], options: COMPILER_OPTIONS, host });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(fileName);
  if (source === undefined) throw new Error(`the guard could not parse ${name}`);

  const findings: string[] = [];
  const report = (node: ts.Node): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    findings.push(`${name}:${line + 1}: ${node.getText(source).split("\n")[0]}`);
  };
  const methodName = (node: ts.Expression): string | undefined => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
    return undefined;
  };
  const isStringTyped = (node: ts.Expression): boolean => {
    const type = checker.getTypeAtLocation(node);
    const parts = type.isUnion() ? type.types : [type];
    return parts.every((part) => (part.flags & ts.TypeFlags.StringLike) !== 0);
  };
  // `Symbol.replace` or `Symbol["replace"]`.
  const isSymbolMethod = (node: ts.Expression): boolean => (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
    && ts.isIdentifier(node.expression) && node.expression.text === "Symbol" && SYMBOL_METHODS.has(methodName(node) ?? "");

  const visit = (node: ts.Node): void => {
    if (ts.isElementAccessExpression(node) && isSymbolMethod(node.argumentExpression)) report(node);
    if (ts.isCallExpression(node)) {
      let method = methodName(node.expression);
      // The arguments the method receives; undefined when they cannot be read (a spread before the one that matters, or
      // an `.apply` with a computed array).
      let args: readonly ts.Expression[] | undefined = node.arguments;
      const callee = node.expression;
      if ((method === "call" || method === "apply") && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) {
        const target = methodName(callee.expression);
        if (target !== undefined && (ALWAYS_DISPATCHED.has(target) || DISPATCHED_UNLESS_STRING.has(target))) {
          const second = node.arguments[1];
          args = method === "call" ? node.arguments.slice(1)
            : second === undefined ? [] : ts.isArrayLiteralExpression(second) ? second.elements : undefined;
          if (method === "call" && node.arguments.some((argument) => ts.isSpreadElement(argument))) args = undefined;
          method = target;
        }
      }
      if (method !== undefined && ALWAYS_DISPATCHED.has(method)) report(node);
      else if (method !== undefined && DISPATCHED_UNLESS_STRING.has(method)) {
        const first = args?.[0];
        if (args === undefined || (first !== undefined && (ts.isSpreadElement(first) || !isStringTyped(first)))) report(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

describe("redaction modules call RegExp methods only through the captured helpers", () => {
  it("finds the guarded modules (not a vacuous pass)", () => {
    const modules = guardedModules();
    expect(modules).toContain("packages/core/src/secret-redaction.ts");
    for (const module of SECRET_MASK_MODULES) expect(modules).toContain(module);
    expect(modules.filter((module) => !module.startsWith(`${CORE_SRC}/`))).toEqual(["packages/memory/src/guards/secret-scan.ts"]);
  });

  it("no guarded module calls a RegExp method looked up when the call runs", () => {
    const violations = guardedModules().flatMap((module) => uncapturedRegExpCalls(module, readFileSync(path.join(REPO_ROOT, module), "utf8")));
    expect(violations).toEqual([]);
  }, 60_000);

  it("positive control: one planted violation of each kind is caught", () => {
    const planted = [
      "const RULE = /secret/g;",
      "export const a = (s: string) => RULE.test(s);",
      "export const b = (s: string) => RULE.exec(s);",
      "export const c = (s: string) => s.match(RULE);",
      "export const d = (s: string) => s.matchAll(RULE);",
      "export const e = (s: string) => s.search('needle');",
      "export const f = (s: string) => s.replace(/a/g, 'b');",
      "export const g = (s: string) => s.replaceAll(RULE, 'x');",
      "export const h = (s: string) => s.split(/[-_.]/);",
      "export const i = (s: string, p: RegExp | string) => s['split'](p);",
      "export const j = (s: string) => String.prototype.replace.call(s, RULE, 'x');",
      "export const k = (s: string, args: [RegExp, string]) => String.prototype.replace.apply(s, args);",
      "export const l = (s: string) => RegExp.prototype.test.apply(RULE, [s]);",
      "export const m = (s: string, p: any) => s.split(p);",
      "export const n = RegExp.prototype[Symbol.replace];",
      "export const o = (s: string) => String.prototype.replace['call'](s, RULE, 'x');",
      "export const p = (s: string, args: [RegExp, string]) => String.prototype.replace.call(s, ...args);",
      "export const q = RegExp.prototype[Symbol['split']];"
    ].join("\n");
    const found = uncapturedRegExpCalls("planted.ts", planted);
    expect(found.map((finding) => Number(finding.split(":")[1]))).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  }, 60_000);

  it("negative control: the captured helpers and string-typed replace / split pass", () => {
    const allowed = [
      "declare function regExpTest(pattern: RegExp, value: string): boolean;",
      "declare function regExpMatchAll(value: string, pattern: RegExp): RegExpExecArray[];",
      "export const a = (s: string) => regExpTest(/a/, s) && regExpMatchAll(s, /b/g).length > 0;",
      "export const b = (s: string) => s.replace('a', 'b').replaceAll(`c`, 'd').split('_');",
      "export const c = (s: string, separator: string) => s.split(separator).join('[redacted]');",
      "export const d = (s: string, values: readonly string[]) => values.reduce((out, value) => out.split(value).join('x'), s);",
      "export const e = (s: string, kind: 'a' | 'b') => s.replaceAll(kind, `${kind}!`).split();"
    ].join("\n");
    expect(uncapturedRegExpCalls("allowed.ts", allowed)).toEqual([]);
  }, 60_000);
});
