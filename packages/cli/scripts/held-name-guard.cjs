'use strict';
// The CLI bundle's held-name guard: no Omega release ever loads a module from the `@omega` npm scope.
//
// The workspace packages are named under that scope, but on the public npm registry the `@omega`
// scope belongs to an unrelated third party, who publishes a core package there. The bundle inlines
// every Omega package, so a bare import from that scope at run time can only resolve to a stranger's
// package sitting in the user's node_modules (an old install of theirs, a global prefix, a
// typo-squatted dependency). This hook refuses the resolution before Node finds a file, for
// `import()`, static imports and `require()`, in the CLI process, in the Studio worker it forks
// (scripts/bundle.mjs imports this file first in both entries) and in every worker thread either one
// starts. User project code that imports a held name gets the same refusal, with the published name
// to use instead.
//
// Node >= 22.15 has synchronous in-thread hooks (`module.registerHooks`), which cover `require` and
// `import` alike. The CLI supports Node 22.13 and 22.14 too: there the off-thread `module.register`
// hook covers `import`, and `Module._resolveFilename` covers `require`. Neither kind of hook reaches a
// worker thread, so `worker_threads.Worker` is wrapped to preload this file in each worker first.
// bundle.mjs proves every path at build time by running the bundle's copy with and without
// `registerHooks`, in the main thread and in a worker.
//
// It also keeps omega's own code inside omega's package: a bare name that a file of this package
// (the directory this guard ships in) imports, requires or require.resolve()s must resolve to a
// builtin or to a file inside the package. The bundle inlines everything omega needs, so anything
// else would be a module Node found in the user's tree or above it; the one exception is
// OPTIONAL_PEERS (Playwright, the browser tools' engine a user installs on purpose), the same list
// scripts/release/load-sites.mjs allows. User code (a project's entries, a kit module) imports what
// it likes, apart from the held scope. packages/studio/src/module-scope.ts is the one place omega's
// code names modules and scripts at run time; this is the net under it.
//
// This file is shipped as written: its comments never name a package under the held scope, so the
// release staging's name rewriting leaves it byte for byte (scripts/release/stage-npm.test.mjs).
//
// Shipped beside the launcher by packages/cli/scripts/bundle.mjs; not part of the source build.

const Module = require('node:module');
const { readFileSync, realpathSync } = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

const HELD = /^@omega\//;
const CODE = 'ERR_OMEGA_HELD_NAME';
const OUTSIDE_CODE = 'ERR_OMEGA_OUTSIDE_PACKAGE';
const OPTIONAL_PEERS = ['playwright'];

function realDir(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The package this guard ships in: its real directory, as a path and as a file URL prefix. */
const PACKAGE_DIR = realDir(__dirname);
const PACKAGE_PREFIX = PACKAGE_DIR + path.sep;
const PACKAGE_URL = pathToFileURL(PACKAGE_DIR).href + '/';

/** A bare package name: not relative, absolute, a URL, or a builtin. */
function isBare(specifier) {
  return (
    typeof specifier === 'string' &&
    !/^(?:\.{1,2}(?:\/|$)|\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(specifier) &&
    !Module.isBuiltin(specifier)
  );
}

function peer(specifier) {
  const parts = specifier.split('/');
  return OPTIONAL_PEERS.includes(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
}

function insideFile(file) {
  return typeof file === 'string' && (file === PACKAGE_DIR || file.startsWith(PACKAGE_PREFIX));
}

function insideUrl(url) {
  if (typeof url !== 'string') return false;
  if (url.startsWith('node:')) return true;
  if (!url.startsWith('file:')) return false;
  try {
    return insideFile(realDir(fileURLToPath(url)));
  } catch {
    return false;
  }
}

function outside(specifier, where) {
  const error = new Error(
    `omega refused to load "${specifier}": omega's own code loads only what its package ships, ` +
      `and this resolved to ${where}, outside it (${PACKAGE_DIR}). Reinstall omega.`,
  );
  error.code = OUTSIDE_CODE;
  return error;
}
const MARK = Symbol.for('omega.heldNameGuard');
const WORKER_MARK = Symbol.for('omega.heldNameGuard.worker');

function publishedNames() {
  try {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    const published = manifest && manifest.omegaRelease && manifest.omegaRelease.published;
    return published && typeof published === 'object' ? published : {};
  } catch {
    return {};
  }
}

function refusal(specifier) {
  const short = /^@omega\/([a-z0-9][a-z0-9-]*)/.exec(specifier);
  const instead = short ? publishedNames()[short[1]] : undefined;
  const error = new Error(
    `omega refused to load "${specifier}": the @omega npm scope belongs to an unrelated third party, ` +
      'so no Omega release loads a package under it. ' +
      (typeof instead === 'string'
        ? `Use ${instead}${specifier.slice(short[0].length)} instead.`
        : "Omega's own packages are published under the scope named in this CLI's install instructions."),
  );
  error.code = CODE;
  return error;
}

/**
 * Start every worker thread with this file preloaded (`--require`, ahead of any other preload), so
 * the worker installs the same guard before its own code runs. A worker given no `execArgv` inherits
 * the parent's command-line flags, as Node does; if Node refuses one of those in a worker (a V8 or
 * process-wide flag), the worker starts with the guard alone, which is what Node's own inheritance
 * keeps of such flags. NODE_OPTIONS still applies in the worker either way.
 */
function guardWorkers() {
  const threads = require('node:worker_threads');
  const Base = threads.Worker;
  if (Base[WORKER_MARK] === true) return;
  const preload = ['--require', __filename];
  const start = (target, filename, options, execArgv) => Reflect.construct(Base, [filename, { ...options, execArgv }], target);
  function Worker(filename, options) {
    if (new.target === undefined) return Base(filename, options);
    if (options !== undefined && (options === null || typeof options !== 'object')) return Reflect.construct(Base, [filename, options], new.target);
    const own = options ?? {};
    if (own.execArgv !== undefined) {
      if (!Array.isArray(own.execArgv)) return Reflect.construct(Base, [filename, own], new.target);
      return start(new.target, filename, own, [...preload, ...own.execArgv]);
    }
    try {
      return start(new.target, filename, own, [...preload, ...process.execArgv]);
    } catch (error) {
      if (!error || error.code !== 'ERR_WORKER_INVALID_EXEC_ARGV' || process.execArgv.length === 0) throw error;
      return start(new.target, filename, own, preload);
    }
  }
  Object.setPrototypeOf(Worker, Base);
  Worker.prototype = Base.prototype;
  Object.defineProperty(Worker, WORKER_MARK, { value: true });
  threads.Worker = Worker;
  Module.syncBuiltinESMExports();
}

function install() {
  if (globalThis[MARK] !== undefined) return globalThis[MARK];
  guardWorkers();
  guardRequireResolution();
  if (typeof Module.registerHooks === 'function') {
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (HELD.test(specifier)) throw refusal(specifier);
        const result = nextResolve(specifier, context);
        if (isBare(specifier) && !peer(specifier) && insideUrl(context.parentURL) && !insideUrl(result.url)) throw outside(specifier, result.url);
        return result;
      },
    });
    globalThis[MARK] = 'registerHooks';
    return globalThis[MARK];
  }
  // Node 22.13 and 22.14. The off-thread hook cannot see this file's closure, so its source is
  // self-contained; it reads the same message from the main thread through `data`.
  const hook =
    'import { isBuiltin } from "node:module";' +
    'let message = {};' +
    'export async function initialize(data) { message = data ?? {}; }' +
    'export async function resolve(specifier, context, nextResolve) {' +
    '  if (/^@omega\\//.test(specifier)) {' +
    '    const short = /^@omega\\/([a-z0-9][a-z0-9-]*)/.exec(specifier);' +
    '    const instead = short ? message.published?.[short[1]] : undefined;' +
    '    const error = new Error(`omega refused to load "${specifier}": the @omega npm scope belongs to an unrelated third party, so no Omega release loads a package under it. ` +' +
    '      (typeof instead === "string" ? `Use ${instead}${specifier.slice(short[0].length)} instead.` : "Omega\'s own packages are published under the scope named in this CLI\'s install instructions."));' +
    `    error.code = ${JSON.stringify(CODE)};` +
    '    throw error;' +
    '  }' +
    '  const result = await nextResolve(specifier, context);' +
    '  const bare = !/^(?:\\.{1,2}(?:\\/|$)|\\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(specifier) && !isBuiltin(specifier);' +
    '  const parts = specifier.split("/");' +
    '  const isPeer = message.peers.includes(specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);' +
    '  const within = (url) => typeof url === "string" && (url.startsWith("node:") || url.startsWith(message.packageUrl));' +
    '  if (bare && !isPeer && within(context.parentURL) && !within(result.url)) {' +
    '    const error = new Error(`omega refused to load "${specifier}": omega\'s own code loads only what its package ships, and this resolved to ${result.url}, outside it. Reinstall omega.`);' +
    `    error.code = ${JSON.stringify(OUTSIDE_CODE)};` +
    '    throw error;' +
    '  }' +
    '  return result;' +
    '}';
  Module.register(`data:text/javascript,${encodeURIComponent(hook)}`, {
    data: { published: publishedNames(), packageUrl: PACKAGE_URL, peers: OPTIONAL_PEERS },
  });
  globalThis[MARK] = 'register';
  return globalThis[MARK];
}

/**
 * `require()` and `require.resolve()` both go through Module._resolveFilename; `module.registerHooks`
 * does not see `require.resolve()`, so this covers it in both modes (and `require()` on Node 22.13/22.14).
 */
function guardRequireResolution() {
  const original = Module._resolveFilename;
  Module._resolveFilename = function resolveFilename(request, parent, ...rest) {
    if (typeof request === 'string' && HELD.test(request)) throw refusal(request);
    const resolved = original.call(this, request, parent, ...rest);
    if (isBare(request) && !peer(request) && !Module.isBuiltin(resolved)) {
      // Real paths are read only for a name that has to be checked: on Windows each one takes time.
      const from = parent && typeof parent.filename === 'string' ? realDir(parent.filename) : undefined;
      if (insideFile(from) && !insideFile(realDir(resolved))) throw outside(request, resolved);
    }
    return resolved;
  };
}

module.exports = { install, mode: install(), HELD_NAME_CODE: CODE, OUTSIDE_PACKAGE_CODE: OUTSIDE_CODE, OPTIONAL_PEERS };
