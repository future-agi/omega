/**
 * @module gates/deprecated-usage
 *
 * Examples never teach a deprecated API (A4.10 `deprecated-usage`, packet G5; closes TR-05). Every
 * JavaScript or TypeScript file a page includes is type-checked by the TypeScript language service,
 * which reports each use of a symbol whose declaration carries a `@deprecated` TSDoc tag (the same
 * strike-through an editor shows). The whole file counts, not only the included lines.
 *
 *   deprecated-call  an included file uses a `@deprecated` symbol declared in this repository (the
 *                    packages' built `.d.ts` or source, or the example's own code). Deprecations in
 *                    the Node.js or DOM type libraries are not this gate's business. Key:
 *                    `<file>#<symbol>`. The message carries the tag's text, which names the replacement.
 *
 * Exempt: the pages whose job is to show deprecated code, `help/deprecations` and `help/upgrading`
 * (a file they include may still be included elsewhere, and is reported there), and another
 * framework's code under `examples/docs/migrate/<framework>/before/`.
 *
 * Compiler options: those of examples/docs/tsconfig.json (its `paths` resolve the @omega/* packages
 * the repository root does not link), with `allowJs` and `checkJs` so recipe `.mjs` files are read
 * too, and without the Node.js and DOM type libraries (out of scope, and slow to load). @omega/*
 * resolves to the packages' built `.d.ts`: without `pnpm build` their deprecations cannot be seen,
 * and the gate says so in a note rather than passing silently.
 *
 * Severity: warnings; `--release` fails on them (A4 rule 8). Nothing goes into baseline.json.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { loadTypescript } from "./_load-typescript.mjs";
import { CODE_FILE, includeTargets } from "./_page-includes.mjs";

export const EXEMPT_SLUGS = new Set(["help/deprecations", "help/upgrading"]);
export const DOCS_TSCONFIG = "examples/docs/tsconfig.json";
const MIGRATION_BEFORE = /^examples\/docs\/migrate\/[^/]+\/before\//;
const WARN = { severity: "warning" };

function isExemptPage(page) {
  const slug = page.slug ?? page.file.replace(/^docs\/public-docs\//, "").replace(/\.md$/, "");
  return EXEMPT_SLUGS.has(slug);
}

/** Compiler options for the check: the docs snippets' own, made to read JavaScript too. */
export function compilerOptions(ts, root, notes = []) {
  let options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    esModuleInterop: true
  };
  const file = path.join(root, DOCS_TSCONFIG);
  if (existsSync(file)) {
    const read = ts.readConfigFile(file, ts.sys.readFile);
    if (read.error) notes.push(`${DOCS_TSCONFIG} could not be read (${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}); default compiler options used`);
    else options = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(file)).options;
  }
  // No @types/node and no DOM library: their deprecations are out of scope, and loading them only
  // slows the check. An unresolved `node:*` import is an error this gate does not report.
  return { ...options, types: [], lib: ["lib.es2022.d.ts"], allowJs: true, checkJs: true, noEmit: true, skipLibCheck: true, declaration: false, declarationMap: false, sourceMap: false };
}

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative) && !relative.split(path.sep).includes("node_modules");
};

/**
 * Deprecated symbols each file uses: `Map<file, [{ name, line, declaredIn, reason }]>` (repo-relative,
 * `line` 1-based, first use per symbol).
 */
export function deprecatedUses(ts, root, files, notes = []) {
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // keep the path as given
  }
  const absolute = files.map((file) => path.join(root, file));
  const options = compilerOptions(ts, root, notes);
  const host = {
    getScriptFileNames: () => absolute,
    getScriptVersion: () => "0",
    getScriptSnapshot: (file) => {
      const text = ts.sys.readFile(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath
  };
  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  const out = new Map();
  absolute.forEach((file, index) => {
    const uses = new Map();
    for (const diagnostic of service.getSuggestionDiagnostics(file)) {
      if (!diagnostic.reportsDeprecated || diagnostic.start === undefined || !diagnostic.file) continue;
      const name = diagnostic.file.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
      if (uses.has(name)) continue;
      const definition = (service.getDefinitionAtPosition(file, diagnostic.start) ?? [])[0];
      const declaredAt = definition ? ts.sys.realpath?.(definition.fileName) ?? definition.fileName : null;
      if (!declaredAt || !(inside(realRoot, declaredAt) || inside(root, declaredAt))) continue;
      const tag = service.getQuickInfoAtPosition(file, diagnostic.start)?.tags?.find((entry) => entry.name === "deprecated");
      uses.set(name, {
        name,
        line: diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
        declaredIn: path.relative(inside(realRoot, declaredAt) ? realRoot : root, declaredAt).split(path.sep).join("/"),
        reason: (tag?.text ?? []).map((part) => part.text).join("").replace(/\s+/g, " ").trim()
      });
    }
    out.set(files[index], [...uses.values()]);
  });
  return out;
}

export const gate = {
  name: "deprecated-usage",
  description: "no file a page includes (outside help/deprecations and help/upgrading) uses a @deprecated symbol",
  check(context, report) {
    const wanted = [];
    for (const page of context.pages) {
      if (isExemptPage(page)) continue;
      for (const target of includeTargets(page)) {
        if (CODE_FILE.test(target.path) && !MIGRATION_BEFORE.test(target.path) && context.isFile(target.path)) wanted.push({ page, target });
      }
    }
    if (wanted.length === 0) return;
    const ts = loadTypescript();
    if (!ts) {
      context.note?.("deprecated-usage: typescript could not be loaded; nothing checked");
      return;
    }
    const files = [...new Set(wanted.map((entry) => entry.target.path))].sort();
    const importsPackages = files.some((file) => /\bfrom\s+["']@omega\/|import\(\s*["']@omega\//.test(readFileSync(path.join(context.root, file), "utf8")));
    if (importsPackages && existsSync(path.join(context.root, "packages/core")) && !existsSync(path.join(context.root, "packages/core/dist"))) {
      context.note?.("deprecated-usage: packages/*/dist is missing (run pnpm build), so deprecated @omega/* APIs cannot be seen; only the examples' own deprecations were checked");
    }
    const notes = [];
    const uses = deprecatedUses(ts, context.root, files, notes);
    for (const note of notes) context.note?.(`deprecated-usage: ${note}`);
    for (const { page, target } of wanted) {
      for (const use of uses.get(target.path) ?? []) {
        report(
          page.file,
          target.line,
          "deprecated-call",
          `${target.path}:${use.line} uses \`${use.name}\`, deprecated in ${use.declaredIn}${use.reason ? ` ("${use.reason}")` : ""}; ` +
            "show the replacement (deprecated calls belong only on help/deprecations and help/upgrading)",
          { key: `${target.path}#${use.name}`, ...WARN }
        );
      }
    }
  }
};
