// Bundles the Studio page into `<appDir>`: esbuild turns src/app/main.tsx (React 18, @xyflow/react,
// @dagrejs/dagre, the Studio client) into content-hashed files under assets/, then index.html is written with
// a nonce placeholder the server fills per response, and asset-manifest.json lists every file the server may
// serve with its size (the theme's font files included). Nothing is fetched from a CDN at build or run time.

import { gzipSync } from "node:zlib";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BOOT_FALLBACK } from "./boot-fallback.mjs";
import { AGENT_MODULES, checkStudioUiBudgets, initialFiles } from "./budgets.mjs";
import { inlineWorkspaceSubchunks, prunedClientMethods, pureVendorTables, scriptRunBarrelPlugin } from "./page-plugins.mjs";
import { unlinkedStyleCopies } from "./page-styles.mjs";
import { thirdPartyNotices } from '../../../scripts/release/third-party-notices.mjs';

export const NONCE_PLACEHOLDER = "__OMEGA_STUDIO_CSP_NONCE__";
/** The server writes the origins allowed to frame the page here (omega-embed/1); none by default. */
export const EMBEDDERS_PLACEHOLDER = "__OMEGA_STUDIO_EMBEDDERS__";
/** omega serve writes where its token comes from here (the key card's token file, src/node/app-files.ts); empty otherwise. */
export const SERVE_TOKEN_PLACEHOLDER = "__OMEGA_STUDIO_SERVE_TOKEN__";
/** Modules Home's own modules import with import() as they load: empty once ThreadsRail & ImportThread are lazy-loaded on demand. */
export const PRELOADED_MODULES = [];
const TYPES = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2" };
// Include the retry index format in esbuild's content hashes to distinguish pre-index assets in immutable caches.
const IMPORT_INDEX_VERSION = "//i2\n";

/** The theme the viewer picked, applied before the first paint (per viewer; never required). */
const THEME_BOOT = 'try{var t=localStorage.getItem("omega-studio-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}';
/**
 * The boot status's words. The status is empty in the HTML, so the live region is in the accessibility tree before it
 * has words, and screen readers announce them. This script comes after the stylesheet, which it waits for, so the first
 * frame has painted when "Loading Studio…" is set 100 ms later; at 4 s the same element says "Still loading Studio…".
 */
const STATUS_BOOT = '(()=>{var s=(t,d)=>setTimeout(()=>{var p=document.querySelector("#root>.studio-boot [role=status]");if(p)p.textContent=t},d);s("Loading Studio…",100);s("Still loading Studio…",4000)})()';

export function studioPageEsbuildOptions({ packageRoot, outdir, requireHere, logLevel = "warning", write = true }) {
  return {
    entryPoints: { main: path.join(packageRoot, "src", "app", "main.tsx") },
    outdir,
    write,
    entryNames: "[name]-[hash]",
    chunkNames: "chunk-[hash]",
    assetNames: "[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    target: ["chrome111", "firefox115", "safari16.4"],
    minify: true,
    legalComments: "none",
    footer: { js: IMPORT_INDEX_VERSION.trimEnd() },
    sourcemap: false,
    jsx: "automatic",
    // The theme's Inter files (OFL, src/theme/fonts) are emitted beside the bundle and served from this origin.
    loader: { ".woff2": "file" },
    define: { "process.env.NODE_ENV": '"production"' },
    tsconfig: path.join(packageRoot, "tsconfig.app.json"),
    absWorkingDir: packageRoot,
    metafile: true,
    logLevel,
    plugins: [esmFacades(requireHere), pureXyflowComponents(), pureVendorTables, prunedClientMethods(path.join(packageRoot, "src")), scriptRunBarrelPlugin, pureProtocolEnums(), inlineWorkspaceSubchunks(packageRoot)]
  };
}

export async function buildStudioUiApp({ packageRoot, appDir }) {
  const requireHere = createRequire(path.join(packageRoot, "package.json"));
  const esbuild = await import(pathToFileURL(requireHere.resolve("esbuild")).href);
  const ts = requireHere("typescript");
  rmSync(appDir, { recursive: true, force: true });
  const assetsDir = path.join(appDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const result = await esbuild.build(studioPageEsbuildOptions({ packageRoot, outdir: assetsDir, requireHere }));
  // This file travels with dist/app, including when the CLI copies the page into its bundle.
  writeFileSync(path.join(appDir, 'THIRD-PARTY-NOTICES'), await thirdPartyNotices({
    metafile: result.metafile, baseDir: packageRoot, repoRoot: path.resolve(packageRoot, '../..'),
  }));
  const outputs = result.metafile.outputs;
  const relative = (file) => path.relative(assetsDir, path.resolve(packageRoot, file)).split(path.sep).join("/");
  // The page's own entry: esbuild also marks each dynamic import's chunk with the module it starts from.
  const entryPoint = path.relative(packageRoot, path.join(packageRoot, "src", "app", "main.tsx")).split(path.sep).join("/");
  const entryOutput = Object.entries(outputs).find(([, output]) => output.entryPoint === entryPoint);
  if (entryOutput === undefined) throw new Error("esbuild produced no entry script for the Studio page");
  const [entryFile, entry] = entryOutput;
  if (entry.cssBundle === undefined) throw new Error("esbuild produced no entry style for the Studio page");
  // The chunks index.html preloads (modulepreload), each counted as initial: the ones Home's modules start with import()
  // as they load, so Home requests them before it is interactive.
  const chunkOf = (module) => {
    const found = Object.entries(outputs).find(([, output]) => output.entryPoint === module);
    if (found === undefined) throw new Error(`esbuild produced no chunk of its own for ${module}`);
    return found[0];
  };
  const preloads = PRELOADED_MODULES.map(chunkOf);
  const initial = new Set([...initialFiles(result.metafile, entryFile, preloads)].map(relative));
  // What the page of an agent asks for as it opens, beyond the initial load.
  const agent = new Set([...initialFiles(result.metafile, entryFile, [...preloads, ...AGENT_MODULES.map(chunkOf)])].map(relative).filter((name) => !initial.has(name)));
  // The entry's static graph loads through #studio-module (its failures go to BOOT_FALLBACK), so it carries no import
  // index; preloaded chunks are still started with import() and may be retried, so they keep theirs.
  const bootGraph = new Set([...initialFiles(result.metafile, entryFile)].map(relative));
  // A lazy chunk's CSS file holding only styles the page's one stylesheet has is never linked: it is left out (page-styles.mjs).
  const copies = new Set(unlinkedStyleCopies(outputs, entry.cssBundle));
  for (const file of copies) rmSync(path.resolve(packageRoot, file));
  const files = Object.keys(outputs).filter((file) => !copies.has(file)).map((file) => {
    const name = relative(file);
    const asset = path.join(assetsDir, name);
    const ext = path.extname(name), type = TYPES[ext];
    if (type === undefined || name.includes("/")) throw new Error(`unexpected Studio page output ${name}`);
    let body = readFileSync(asset);
    if (ext === ".js") {
      const text = body.toString("utf8");
      if (!text.endsWith(IMPORT_INDEX_VERSION)) throw new Error(`missing Studio import index marker in ${name}`);
      const source = text.slice(0, -IMPORT_INDEX_VERSION.length);
      body = Buffer.from(bootGraph.has(name) ? source : indexImports(ts, name, source));
      writeFileSync(asset, body);
    }
    return { name, contentType: type, bytes: body.byteLength, gzipBytes: gzipSync(body, { level: 9 }).byteLength, initial: initial.has(name), ...(agent.has(name) ? { agent: true } : {}) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  // The loader looks up the hashed module URL by entry basename after a fetch fails.
  const chunkFiles = new Map();
  for (const [file, output] of Object.entries(outputs)) {
    if (output.entryPoint === undefined || file === entryFile) continue;
    const name = path.parse(output.entryPoint).name.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(name) || chunkFiles.has(name)) throw new Error(`Invalid or duplicate chunk entry name: ${name}`);
    chunkFiles.set(name, relative(file));
  }
  const retries = [...chunkFiles].map(([name, file]) => ` data-${name}="${file}"`).join("");
  const html = indexHtml(relative(entryFile), relative(entry.cssBundle), retries, preloads.map(relative));
  writeFileSync(path.join(appDir, "index.html"), html);
  const budgets = checkStudioUiBudgets({ indexGzipBytes: gzipSync(Buffer.from(html), { level: 9 }).byteLength, files });
  if (budgets.problems.length > 0) throw new Error(`Studio page over its size budget: ${budgets.problems.join("; ")}`);
  const { problems: _problems, ...sizes } = budgets;
  const manifest = { protocol: "studio-ui-assets/1", files, budgets: sizes };
  writeFileSync(path.join(appDir, "asset-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * ESM views of CommonJS packages the page's ES modules import (FACADES). esbuild calls a CommonJS module's functions through
 * its interop object, `(0,x.jsx)(...)` at each call; a facade exports the same functions as named bindings of one module,
 * so the calls are direct: `jsx(...)`. The facade imports the package's own module, so there is one instance of it, and a
 * `require()` of the package (react-dom's, for one) reads that module as before. "all": every name the package exports.
 */
const FACADES = { "react/jsx-runtime": ["jsx", "jsxs", "Fragment"], react: "all" };

export function esmFacades(requireHere) {
  return {
    name: "studio-esm-facades",
    setup(build) {
      const filter = new RegExp(`^(${Object.keys(FACADES).map((name) => name.replace(/[/]/g, "\\/")).join("|")})$`);
      build.onResolve({ filter }, (args) => args.kind !== "import-statement" || args.namespace === "studio-facade" ? undefined
        : { path: args.path, namespace: "studio-facade" });
      build.onLoad({ filter: /.*/, namespace: "studio-facade" }, (args) => {
        const listed = FACADES[args.path];
        if (listed === undefined) throw new Error(`no ESM facade for ${args.path}`);
        const module = requireHere(args.path);
        const names = listed === "all" ? Object.keys(module).filter((name) => name !== "default") : listed;
        const missing = names.filter((name) => !(name in module));
        if (missing.length > 0) throw new Error(`${args.path} has no export ${missing.join(", ")}`);
        const real = JSON.stringify(args.path);
        return {
          contents: `import m from ${real};\nexport default m;\nexport const { ${names.join(", ")} } = m;\n`,
          resolveDir: path.dirname(requireHere.resolve(args.path)),
          loader: "js"
        };
      });
    }
  };
}

/**
 * @xyflow/react's ES build marks none of its top-level component calls pure, so esbuild keeps the ones the page does not use
 * (Background, Controls, NodeResizeControl and the like) with their code. This marks each `const X = memo(...)` and alike
 * as pure: such a call only builds a component, context or warning function, and esbuild drops it only when nothing reads X.
 * The build fails if the file holds a different count of them, so another version of the package is looked at again.
 */
const XYFLOW_PURE_CALLS = /^((?:const|var|let) [A-Za-z0-9_$]+ = )((?:memo|forwardRef|fixedForwardRef|createContext|create[A-Za-z]*Edge|createDevWarn)\()/gm;
const XYFLOW_PURE_COUNT = 34;

export function pureXyflowComponents() {
  return {
    name: "studio-pure-xyflow-components",
    setup(build) {
      build.onLoad({ filter: /[\\/]@xyflow[\\/]react[\\/]dist[\\/]esm[\\/]index\.js$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        let count = 0;
        const contents = source.replace(XYFLOW_PURE_CALLS, (_, head, call) => { count += 1; return `${head}/* @__PURE__ */ ${call}`; });
        if (count !== XYFLOW_PURE_COUNT) throw new Error(`@xyflow/react: ${count} top-level component calls to mark pure, not ${XYFLOW_PURE_COUNT}`);
        return { contents, loader: "js" };
      });
    }
  };
}

// Index actual import literals, not lookalike strings in the bundle. Offsets are UTF-16 indices into the JS body.
export function indexImports(ts, name, text) {
  const ast = ts.createSourceFile(name, text, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
  const spans = [];
  function add(literal, dynamic) {
    if (literal === undefined || !ts.isStringLiteralLike(literal)) return;
    const start = literal.getStart(ast), end = literal.end;
    if (!/^\.\/[A-Za-z0-9_-]+-[A-Z0-9]{8}\.js$/.test(text.slice(start + 1, end - 1))) return;
    spans.push(dynamic ? [start, end, true] : [start, end]);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier, false);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], true);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (spans.length === 0) return text;
  // The compact form src/app/chunk-reimport.ts reads (importSpans): each literal's distance from the previous one's start,
  // as -distance - 1 for an import() literal. Its end is the literal's closing quote, so it is left out.
  spans.sort((a, b) => a[0] - b[0]);
  let at = 0;
  const index = spans.map(([start, , dynamic]) => {
    const step = start - at;
    at = start;
    return dynamic ? -step - 1 : step;
  });
  return `// studio-imports:${JSON.stringify(index)}\n${text}`;
}

/**
 * The page's index.html for the entry script and style names under /assets/, the chunk-retry attributes on
 * #studio-module (` data-<entry>="<file>"` pairs, app/lazy-chunk.ts), and the chunks it preloads.
 */
export function indexHtml(script, style, retries = "", preloads = []) {
  // #root holds a header bar with the product's name and a loading status in the app's own tokens: the stylesheet blocks
  // rendering, so its light and dark palettes (prefers-color-scheme, data-theme) apply from the first frame. The header
  // is decorative for assistive technology; the status says what is happening, and takes no room while empty. The page
  // mounts beside it, under it, and the first view to paint removes it (src/app/boot-shell.ts), so no frame is empty.
  // If the entry graph fails to load, BOOT_FALLBACK replaces #root's contents (the shell included) with its Reload page.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Omega Studio, running on this machine">
<meta name="referrer" content="no-referrer">
<meta name="studio-embedders" content="${EMBEDDERS_PLACEHOLDER}">
<meta name="studio-serve-token" content="${SERVE_TOKEN_PLACEHOLDER}">
<title>Studio</title>
<link rel="icon" href="data:,">
<script nonce="${NONCE_PLACEHOLDER}">${THEME_BOOT};${BOOT_FALLBACK}</script>
<link rel="stylesheet" href="/assets/${style}" nonce="${NONCE_PLACEHOLDER}">
<style nonce="${NONCE_PLACEHOLDER}">.studio-boot{position:fixed;inset:0;z-index:40;background:var(--bg)}.studio-boot .header{height:48px}.studio-boot p{margin:0;padding:16px}.studio-boot p:empty{padding:0}</style>
<script nonce="${NONCE_PLACEHOLDER}">${STATUS_BOOT}</script>
<script id="studio-module" type="module" src="/assets/${script}" nonce="${NONCE_PLACEHOLDER}"${retries}></script>
${preloadLinks(preloads)}</head>
<body>
<div id="root"><div class="studio-boot"><header class="header" aria-hidden="true"><span class="brand">Omega Studio</span></header><p role="status"></p></div></div>
<noscript>Omega Studio needs JavaScript.</noscript>
</body>
</html>
`;
}

/** One `<link rel="modulepreload">` line per preloaded chunk (counted as initial, build/budgets.mjs). */
function preloadLinks(preloads) {
  return preloads.map((name) => `<link rel="modulepreload" href="/assets/${name}" nonce="${NONCE_PLACEHOLDER}">\n`).join("");
}

/**
 * The protocol package's JSON Schema constants (STUDIO_*_COMPONENT_SCHEMAS) list their enums as `[...STUDIO_TOOL_TAGS]`. esbuild
 * keeps a spread because iterating can run code, so every schema constant stayed in the page though only the server's OpenAPI
 * document reads them. The `*_OPERATIONS` tables get the same treatment. A spread of one of the package's own STUDIO_* constant arrays is a plain copy: this reads it as
 * `Array.from(...)` marked pure (so are the table builders' `failure(...)` and `ref(...)` calls, and a pattern constant's `.source`, a property read esbuild cannot prove free of effects), and each exported schema table is built by a pure function, so a schema nothing reads is dropped
 * and a schema something reads is built as before.
 */
export function pureProtocolEnums() {
  return {
    name: "studio-pure-protocol-enums",
    setup(build) {
      build.onLoad({ filter: /[\\/]studio-protocol[\\/]dist[\\/].*\.js$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        const contents = source
          .replace(/\[\.\.\.(STUDIO_[A-Z_]+)\]/g, "/* @__PURE__ */ Array.from($1)")
          .replace(/(?<![\w.$])(failure|ref)\(/g, "/* @__PURE__ */ $1(")
          .replace(/\b(STUDIO_[A-Z_]+_PATTERN)\.source\b/g, "/* @__PURE__ */ (() => $1.source)()")
          .replace(/^(export const [A-Z_]+_SCHEMAS(?:: [^=\n]+)? = )\{\n([\s\S]*?\n)\};$/gm, "$1/* @__PURE__ */ (() => ({\n$2}))();")
          // The OpenAPI operation tables build their response entries with helper calls, which also keeps them in the page.
          .replace(/^(export const [A-Z_]+_OPERATIONS(?:: [^=\n]+)? = )(\[[\s\S]*?\n(?:\]|(?:    )?\}\]));$/gm, "$1/* @__PURE__ */ (() => $2)();")
          // Module constants only a server-side function reads (the embed fixture, the host environment table, the frozen
          // empty list, the custom-stream symbol): their builders and template literals are calls esbuild cannot prove free.
          .replace(/^((?:export )?const (?:OMEGA_EMBED_PROTOCOL_FIXTURE|[A-Z_]+_NAMES|STUDIO_CUSTOM_HOOK) = )(\{\n[\s\S]*?\n\}|new Map\(\[\n[\s\S]*?\n\]\)|Object\.freeze\(\[\]\)|Symbol\.for\("[^"]+"\));$/gm, "$1/* @__PURE__ */ (() => ($2))();")
          .replace(/^((?:export )?const [A-Z0-9_]+ = )(new Set\(|Object\.freeze\()/gm, "$1/* @__PURE__ */ $2");
        return { contents, loader: "js" };
      });
    }
  };
}
