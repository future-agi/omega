import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import Module, { createRequire, findPackageJSON, registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// LangGraph.js projects are TypeScript ESM: a module imports its sibling `./state.js` while the file on disk is state.ts,
// and imports types by name without `type` (`import { RunnableConfig } ...`), which Node's own type stripping would fail on
// at link time. So the project's .ts/.mts/.cts files are compiled in memory with esbuild (types and unused imports dropped,
// enums and parameter properties lowered; no type checking, nothing written to disk). The npm package holds no esbuild: there the
// TypeScript compiler that Omega ships does the same. Node's own compiler is the last way, where neither is found: it leaves an
// import of a type standing, so there it has to be written `import type`. And a relative specifier Node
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
let compilerOfOmega;
/** The TypeScript compiler Omega brings: typescript.mjs beside this file in the npm package (packages/cli/scripts/bundle.mjs writes it), else the checkout's. */
function ownTypeScript() {
  if (compilerOfOmega === undefined) {
    compilerOfOmega = null;
    const load = createRequire(import.meta.url);
    for (const name of ['./typescript.mjs', 'typescript']) {
      try {
        const found = load(name), typescript = found.default ?? found;
        if (typeof typescript.transpileModule === 'function') { compilerOfOmega = typescript; break; }
      } catch { /* not there */ }
    }
  }
  return compilerOfOmega;
}
const isFile = file => { try { return statSync(file).isFile(); } catch { return false; } };
const projectSettings = new Map();
/**
 * What the project's tsconfig.json says that changes what its code does when it runs: decorators, and whether a class field is
 * defined or set (a target before ES2022 sets it). From the nearest one inside the project and what that extends; no other setting is taken.
 */
function settingsOf(file, root) {
  const folder = path.dirname(file);
  if (!projectSettings.has(folder)) {
    const found = {}, typescript = ownTypeScript();
    try {
      const config = typescript?.findConfigFile(folder, name => inside(name, root) && isFile(name), 'tsconfig.json');
      if (config !== undefined) {
        const readFile = name => { try { return readFileSync(name, 'utf8'); } catch { return undefined; } };
        const host = { useCaseSensitiveFileNames: true, fileExists: isFile, readFile, readDirectory: () => [], realpath: realpathSync, getCurrentDirectory: () => root };
        const { options } = typescript.parseJsonConfigFileContent(typescript.readConfigFile(config, readFile).config ?? {}, host, path.dirname(config));
        for (const name of ['experimentalDecorators', 'emitDecoratorMetadata', 'useDefineForClassFields']) if (typeof options[name] === 'boolean') found[name] = options[name];
        if (options.target < typescript.ScriptTarget.ES2022) found.useDefineForClassFields ??= false;
      }
    } catch { /* a tsconfig.json that cannot be read decides nothing */ }
    projectSettings.set(folder, found);
  }
  return projectSettings.get(folder);
}
function transpile(typescript, file, source, format, settings) {
  const { ModuleKind, ScriptTarget, DiagnosticCategory } = typescript;
  const { outputText, diagnostics } = typescript.transpileModule(source, { fileName: file, reportDiagnostics: true, compilerOptions: {
    ...settings, module: format === 'commonjs' ? ModuleKind.CommonJS : ModuleKind.ESNext, target: ScriptTarget.ES2022, esModuleInterop: true,
    inlineSourceMap: true, inlineSources: true
  } });
  const wrong = diagnostics?.find(item => item.category === DiagnosticCategory.Error);
  if (wrong !== undefined) throw notCompiled(file, wrong.start === undefined ? undefined : source.slice(0, wrong.start).split('\n').length);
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
/** The error's message is a fixed code; the file and the line are what a person is told. */
const notCompiled = (file, line) => Object.assign(new Error('typescript_invalid'), { code: 'ERR_OMEGA_TYPESCRIPT', projectFile: file, ...(Number.isInteger(line) && line > 0 ? { line } : {}) });
/** The module text of one TypeScript file of the project at `root`, or an ERR_OMEGA_TYPESCRIPT error whose message is a fixed code. */
export function compileTypeScript(file, format, root) {
  const source = readFileSync(file, 'utf8');
  if (source.length > 4194304) throw notCompiled(file);
  const bundler = esbuild(), typescript = ownTypeScript(), settings = settingsOf(file, root);
  // esbuild writes no decorator metadata, so a project that asks for it is compiled with TypeScript.
  if (bundler !== null && !(settings.emitDecoratorMetadata === true && typescript !== null)) {
    const { experimentalDecorators, useDefineForClassFields } = settings;
    try {
      return bundler.transformSync(source, { loader: 'ts', format: format === 'commonjs' ? 'cjs' : 'esm', target: 'node22', sourcefile: file, sourcemap: 'inline', logLevel: 'silent', tsconfigRaw: { compilerOptions: { experimentalDecorators, useDefineForClassFields } } }).code;
    } catch (error) {
      if (error?.code === 'ERR_OMEGA_TYPESCRIPT') throw error;
      throw notCompiled(file, error?.errors?.[0]?.location?.line);
    }
  }
  if (typescript !== null) return transpile(typescript, file, source, format, settings);
  if (typeof stripTypeScriptTypes === 'function') {
    try {
      return stripTypeScriptTypes(source, { mode: 'transform', sourceMap: true, sourceUrl: file });
    } catch (error) {
      if (error?.code === 'ERR_INVALID_ARG_VALUE') {
        try {
          return stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: file });
        } catch {
          throw notCompiled(file);
        }
      }
      throw notCompiled(file);
    }
  }
  throw Object.assign(new Error('typescript_unavailable'), { code: 'ERR_OMEGA_TYPESCRIPT' });
}
/** The TypeScript file of the project that stands behind a relative specifier of its file `parent`, which Node found nothing for. */
function typeScriptBehind(specifier, parent) {
  const root = [...roots].find(item => inside(parent, item));
  if (!/^\.\.?(?:\/|$)/.test(specifier) || root === undefined || parent.split(path.sep).includes('node_modules')) return undefined;
  const base = path.resolve(path.dirname(parent), specifier.replace(/[?#].*$/, ''));
  const swap = swaps.find(([from]) => base.endsWith(from));
  const candidates = swap ? swap[1].map(to => base.slice(0, -swap[0].length) + to)
    : path.extname(base) === '' ? [base + '.ts', base + '.mts', path.join(base, 'index.ts'), path.join(base, 'index.mts')] : [];
  return candidates.find(candidate => inside(candidate, root) && regular(candidate, root));
}
export function installTypeScriptResolution(projectRoot) {
  const root = realpathSync(projectRoot);
  if (roots.size > 0) { roots.add(root); return; }
  roots.add(root);
  process.setSourceMapsEnabled(true); // An error names the lines of the file as it is written, not of what the compiler made of it.
  registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file:') || !/\.[cm]?ts$/.test(url)) return nextLoad(url, context);
      const file = fileURLToPath(url), root = [...roots].find(item => inside(file, item));
      if (root === undefined || file.split(path.sep).includes('node_modules') || !regular(file, root)) return nextLoad(url, context);
      const format = moduleFormat(file, context.format);
      return { format, source: compileTypeScript(file, format, root), shortCircuit: true };
    },
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); } catch (error) {
        const candidate = ['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes(error?.code) && typeof context.parentURL === 'string' && context.parentURL.startsWith('file:')
          ? typeScriptBehind(specifier, fileURLToPath(context.parentURL)) : undefined;
        if (candidate === undefined) throw error;
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    },
  });
  // The require() that a file of a CommonJS project is compiled to asks this function, and no hook.
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, ...rest) {
    try { return resolveFilename.call(this, request, parent, ...rest); } catch (error) {
      const candidate = error?.code === 'MODULE_NOT_FOUND' && typeof parent?.filename === 'string' ? typeScriptBehind(request, parent.filename) : undefined;
      if (candidate === undefined) throw error;
      return candidate;
    }
  };
}
