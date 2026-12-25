import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, findPackageJSON, registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// LangGraph.js projects are TypeScript ESM: a module imports its sibling `./state.js` while the file on disk is state.ts,
// and imports types by name without `type` (`import { RunnableConfig } ...`), which Node's own type stripping would fail on
// at link time. So the project's .ts/.mts/.cts files are compiled in memory with esbuild (types and unused imports dropped,
// enums and parameter properties lowered; no type checking, nothing written to disk). An installation without esbuild (the npm
// package) uses the `typescript` the project itself has, in the same way, and Node's own compiler only where there is none:
// that one leaves an import of a type standing, so there it has to be written `import type`. And a relative specifier Node
// cannot resolve gets the TypeScript file that stands behind it. Only the project's own files are looked up or compiled:
// never through a link, never node_modules, never outside the project, and the lookup runs only after Node's own failed.
const swaps = [['.js', ['.ts']], ['.mjs', ['.mts']], ['.cjs', ['.cts']]];
const regular = (file, root) => {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && realpathSync(file) === file && !path.relative(root, file).startsWith('..');
  } catch { return false; }
};
const inside = (file, root) => { const relative = path.relative(root, file); return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative); };
const roots = new Set();
let compiler;
function esbuild() {
  if (compiler === undefined) {
    try { compiler = createRequire(import.meta.url)('esbuild'); } catch { compiler = null; }
  }
  return compiler;
}
const projectCompilers = new Map();
/** The `typescript` the file's own project resolves, or null; one that has no transpileModule is not used. */
function projectTypeScript(file) {
  const folder = path.dirname(file);
  if (!projectCompilers.has(folder)) {
    let found = null;
    try {
      const typescript = createRequire(file)('typescript');
      if (typeof typescript.transpileModule === 'function') found = typescript;
    } catch { /* not installed */ }
    projectCompilers.set(folder, found);
  }
  return projectCompilers.get(folder);
}
function transpile(typescript, file, source, format) {
  const { ModuleKind, ScriptTarget, DiagnosticCategory } = typescript;
  const { outputText, diagnostics } = typescript.transpileModule(source, { fileName: file, reportDiagnostics: true, compilerOptions: {
    module: format === 'commonjs' ? ModuleKind.CommonJS : ModuleKind.ESNext, target: ScriptTarget.ES2022, esModuleInterop: true,
    inlineSourceMap: true, inlineSources: true
  } });
  if (diagnostics?.some(item => item.category === DiagnosticCategory.Error)) throw Object.assign(new Error('typescript_invalid'), { code: 'ERR_OMEGA_TYPESCRIPT' });
  return outputText;
}
// A .mts is ESM. A .cts is loaded as ESM unless it uses CommonJS-only syntax: its SDK imports then reach the same ESM copy as
// the adapter's (a CommonJS copy would be a second class identity). A .ts follows Node's answer, else its package's "type", else (no type) its syntax.
const COMMONJS_ONLY = /\b(?:require\s*\(|module\.exports|exports\.\w)|^\s*export\s*=|^\s*import\s+\w+\s*=\s*require/m;
function moduleFormat(file, given) {
  if (file.endsWith('.cts')) return COMMONJS_ONLY.test(readFileSync(file, 'utf8')) ? 'commonjs' : 'module';
  if (file.endsWith('.mts')) return 'module';
  if (typeof given === 'string' && /^(?:commonjs|module)/.test(given)) return given.startsWith('commonjs') ? 'commonjs' : 'module';
  try {
    const manifest = findPackageJSON(pathToFileURL(file).href);
    const type = manifest === undefined ? undefined : JSON.parse(readFileSync(manifest, 'utf8')).type;
    if (type === 'module' || type === 'commonjs') return type;
  } catch { /* an unreadable manifest decides nothing */ }
  const text = readFileSync(file, 'utf8');
  return !/^\s*(?:import|export)\b/m.test(text) && /\b(?:require\s*\(|module\.exports|exports\.)/.test(text) ? 'commonjs' : 'module';
}
/** The module text of one TypeScript file, or an ERR_OMEGA_TYPESCRIPT error whose message is a fixed code. */
export function compileTypeScript(file, format) {
  const source = readFileSync(file, 'utf8');
  if (source.length > 4194304) throw Object.assign(new Error('typescript_invalid'), { code: 'ERR_OMEGA_TYPESCRIPT' });
  const bundler = esbuild();
  if (bundler !== null) {
    try {
      return bundler.transformSync(source, { loader: 'ts', format: format === 'commonjs' ? 'cjs' : 'esm', target: 'node22', sourcefile: file, sourcemap: 'inline', logLevel: 'silent' }).code;
    } catch (error) {
      if (error?.code === 'ERR_OMEGA_TYPESCRIPT') throw error;
      throw Object.assign(new Error('typescript_invalid'), { code: 'ERR_OMEGA_TYPESCRIPT' });
    }
  }
  const typescript = projectTypeScript(file);
  if (typescript !== null) return transpile(typescript, file, source, format);
  if (typeof stripTypeScriptTypes === 'function') {
    try {
      return stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: file });
    } catch (error) {
      if (error?.code === 'ERR_INVALID_ARG_VALUE') {
        try {
          return stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: file });
        } catch {
          throw Object.assign(new Error('typescript_invalid'), { code: 'ERR_OMEGA_TYPESCRIPT' });
        }
      }
      throw Object.assign(new Error('typescript_invalid'), { code: 'ERR_OMEGA_TYPESCRIPT' });
    }
  }
  throw Object.assign(new Error('typescript_unavailable'), { code: 'ERR_OMEGA_TYPESCRIPT' });
}
export function installTypeScriptResolution(projectRoot) {
  const root = realpathSync(projectRoot);
  if (roots.size > 0) { roots.add(root); return; }
  roots.add(root);
  registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file:') || !/\.[cm]?ts$/.test(url)) return nextLoad(url, context);
      const file = fileURLToPath(url), root = [...roots].find(item => inside(file, item));
      if (root === undefined || file.split(path.sep).includes('node_modules') || !regular(file, root)) return nextLoad(url, context);
      const format = moduleFormat(file, context.format);
      return { format, source: compileTypeScript(file, format), shortCircuit: true };
    },
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); } catch (error) {
        if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes(error?.code) || !/^\.\.?\//.test(specifier) || typeof context.parentURL !== 'string' || !context.parentURL.startsWith('file:')) throw error;
        const parent = fileURLToPath(context.parentURL);
        const root = [...roots].find(item => inside(parent, item));
        if (root === undefined || parent.split(path.sep).includes('node_modules')) throw error;
        const base = path.resolve(path.dirname(parent), specifier.replace(/[?#].*$/, ''));
        const candidates = [];
        const swap = swaps.find(([from]) => base.endsWith(from));
        if (swap) for (const to of swap[1]) candidates.push(base.slice(0, -swap[0].length) + to);
        else if (path.extname(base) === '') candidates.push(base + '.ts', base + '.mts', path.join(base, 'index.ts'), path.join(base, 'index.mts'));
        for (const candidate of candidates) {
          if (inside(candidate, root) && regular(candidate, root)) return nextResolve(pathToFileURL(candidate).href, context);
        }
        throw error;
      }
    },
  });
}
