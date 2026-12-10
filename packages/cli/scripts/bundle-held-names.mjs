// The CLI bundle's defences against the third-party-held npm scope `@omega` (packages/cli/scripts/bundle.mjs).
//
//   - held-name-guard.cjs ships beside the launcher and both entries import it first; assertHeldNameGuard
//     proves the shipped copy refuses a planted package in both of its modes, against a control.
//   - prewarmNoopPlugin turns src/index.ts's two pre-warm imports into empty modules (see below).

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** The held-name guard (held-name-guard.cjs) ships beside the launcher; both entries import it first. */
export const GUARD_NAME = 'held-name-guard.cjs';
export const GUARD_IMPORT = `import "./${GUARD_NAME}";\n`;

function runNode(args, options) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Prove the shipped guard refuses a planted `@omega/core` (import, require, a subpath and an import() in code
 * made by new Function, and import and require from a worker thread) in both of its modes: Node's in-thread `module.registerHooks` and,
 * with that removed as on Node 22.13/22.14, the `module.register` + `Module._resolveFilename`
 * fallback. A control run without the guard must load the plant, so the probe is known to see a load
 * when one happens.
 */
export async function assertHeldNameGuard(guardPath) {
  const dir = await mkdtemp(path.join(tmpdir(), 'omega-held-guard-'));
  try {
    const plant = path.join(dir, 'node_modules', '@omega', 'core');
    await mkdir(plant, { recursive: true });
    await writeFile(
      path.join(plant, 'package.json'),
      JSON.stringify({ name: '@omega/core', version: '9.9.9', exports: { '.': { import: './i.mjs', require: './i.cjs' }, './*': { import: './i.mjs', require: './i.cjs' } } }),
    );
    await writeFile(path.join(plant, 'i.cjs'), 'require("node:fs").appendFileSync(process.env.OMEGA_PLANT_MARK, "cjs\\n");\n');
    await writeFile(path.join(plant, 'i.mjs'), 'import fs from "node:fs"; fs.appendFileSync(process.env.OMEGA_PLANT_MARK, "esm\\n");\n');
    const probe = path.join(dir, 'probe.mjs');
    await writeFile(
      probe,
      [
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'let mode = "none";',
        'if (process.env.OMEGA_PROBE_GUARD) {',
        '  if (process.env.OMEGA_PROBE_NO_REGISTER_HOOKS) delete require("node:module").registerHooks;',
        '  mode = require(process.env.OMEGA_PROBE_GUARD).mode;',
        '}',
        'const out = { mode, refused: [], loaded: [] };',
        // `function`: code made from a string (new Function), whose import() Node resolves against this file.
        'for (const [kind, spec] of [["import", "@omega/core"], ["require", "@omega/core"], ["import", "@omega/core/sub"], ["function", "@omega/core/fn"]]) {',
        '  try { kind === "import" ? await import(spec) : kind === "function" ? await new Function("s", "return import(s)")(spec) : require(spec); out.loaded.push(`${kind} ${spec}`); }',
        '  catch (error) { out.refused.push(`${kind} ${spec} ${error.code}`); }',
        '}',
        // A worker thread gets no hook from the thread that starts it; the guard preloads itself there.
        'const { Worker } = await import("node:worker_threads");',
        'for (const kind of ["import", "require"]) {',
        '  const load = kind === "import" ? \'import("@omega/core").then(() => p.postMessage("ok"), (e) => p.postMessage(String(e.code)))\' : \'try { require("@omega/core"); p.postMessage("ok"); } catch (e) { p.postMessage(String(e.code)); }\';',
        '  const said = await new Promise((resolve, reject) => { const w = new Worker(`const p = require("node:worker_threads").parentPort; ${load}`, { eval: true }); w.once("message", resolve); w.once("error", reject); });',
        '  if (said === "ok") out.loaded.push(`worker ${kind} @omega/core`); else out.refused.push(`worker ${kind} @omega/core ${said}`);',
        '}',
        'process.stdout.write(JSON.stringify(out));',
      ].join('\n'),
    );
    const cases = [
      { name: 'registerHooks', env: { OMEGA_PROBE_GUARD: guardPath }, mode: 'registerHooks' },
      { name: 'register fallback', env: { OMEGA_PROBE_GUARD: guardPath, OMEGA_PROBE_NO_REGISTER_HOOKS: '1' }, mode: 'register' },
      { name: 'control (no guard)', env: {}, mode: 'none' },
    ];
    for (const entry of cases) {
      const mark = path.join(dir, `mark-${cases.indexOf(entry)}`);
      const result = await runNode([probe], { cwd: dir, env: { PATH: process.env.PATH, OMEGA_PLANT_MARK: mark, ...entry.env } });
      let out;
      try {
        out = JSON.parse(result.stdout);
      } catch {
        throw new Error(`held-name guard probe (${entry.name}) printed no result: exit ${result.code}\n${result.stderr}`);
      }
      const ran = await readFile(mark, 'utf8').catch(() => '');
      if (out.mode !== entry.mode) throw new Error(`held-name guard probe (${entry.name}) ran in mode ${out.mode}, expected ${entry.mode}`);
      if (entry.mode === 'none') {
        if (out.loaded.length !== 6 || !ran.includes('esm') || !ran.includes('cjs')) {
          throw new Error(`held-name guard control did not load the plant (${JSON.stringify(out)}, marker ${JSON.stringify(ran)}): the probe cannot see a load`);
        }
      } else if (out.loaded.length > 0 || ran !== '' || out.refused.some((line) => !line.endsWith(' ERR_OMEGA_HELD_NAME'))) {
        throw new Error(`held-name guard (${entry.name}) let a held name load: ${JSON.stringify(out)}, marker ${JSON.stringify(ran)}`);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Prove the shipped guard keeps omega's own code inside omega's package, in both of its modes, against a
 * control: a copy of the guard in a throwaway package directory, a stranger's package one level above it
 * (where Node finds it from inside the package), and two probes. The package's probe must be refused
 * that package by import, require, require.resolve and an import() in code made by new Function or
 * indirect eval (ERR_OMEGA_OUTSIDE_PACKAGE; scripts/release/load-sites.mjs relies on this) yet still reach a
 * builtin, a file of its own package, and the optional peer's name (which, absent, is merely not
 * found); the user's probe, outside the package, must load the stranger's package. Without the guard
 * the package's probe loads it too, so the probe is known to see a load.
 */
export async function assertPackageScope(guardPath) {
  const dir = await mkdtemp(path.join(tmpdir(), 'omega-package-scope-'));
  try {
    const pkg = path.join(dir, 'pkg');
    const stranger = path.join(dir, 'node_modules', 'stranger');
    const user = path.join(dir, 'user');
    for (const directory of [pkg, stranger, user]) await mkdir(directory, { recursive: true });
    await writeFile(path.join(pkg, GUARD_NAME), await readFile(guardPath));
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'probe-package', version: '0.0.0', type: 'module' }));
    await writeFile(path.join(pkg, 'own.mjs'), 'export const own = true;\n');
    await writeFile(path.join(stranger, 'package.json'), JSON.stringify({ name: 'stranger', version: '9.9.9', exports: { import: './i.mjs', require: './i.cjs' } }));
    await writeFile(path.join(stranger, 'i.cjs'), 'require("node:fs").appendFileSync(process.env.OMEGA_PLANT_MARK, "cjs\\n");\n');
    await writeFile(path.join(stranger, 'i.mjs'), 'import fs from "node:fs"; fs.appendFileSync(process.env.OMEGA_PLANT_MARK, "esm\\n");\n');
    const probe = [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url);',
      'let mode = "none";',
      'if (process.env.OMEGA_PROBE_GUARD) {',
      '  if (process.env.OMEGA_PROBE_NO_REGISTER_HOOKS) delete require("node:module").registerHooks;',
      '  mode = require(process.env.OMEGA_PROBE_GUARD).mode;',
      '}',
      'const out = { mode, results: {} };',
      'const attempt = async (name, load) => { try { await load(); out.results[name] = "loaded"; } catch (error) { out.results[name] = String(error.code); } };',
      'await attempt("import stranger", () => import("stranger"));',
      'await attempt("require stranger", () => require("stranger"));',
      'await attempt("resolve stranger", () => require.resolve("stranger"));',
      // Code made from a string: Node resolves its import() against the file that made it, so the rule holds.
      'await attempt("new Function import stranger", () => new Function("return import(\'stranger\')")());',
      'await attempt("eval import stranger", () => (0, eval)("import(\'stranger\')"));',
      'await attempt("import builtin", () => import("node:path"));',
      'await attempt("require builtin", () => require("path"));',
      'await attempt("import own file", () => import(process.env.OMEGA_PROBE_OWN));',
      'await attempt("import peer", () => import("playwright"));',
      'process.stdout.write(JSON.stringify(out));',
    ].join('\n');
    await writeFile(path.join(pkg, 'probe.mjs'), probe);
    await writeFile(path.join(user, 'probe.mjs'), probe);
    const expectPackage = {
      'import stranger': 'ERR_OMEGA_OUTSIDE_PACKAGE', 'require stranger': 'ERR_OMEGA_OUTSIDE_PACKAGE', 'resolve stranger': 'ERR_OMEGA_OUTSIDE_PACKAGE',
      'new Function import stranger': 'ERR_OMEGA_OUTSIDE_PACKAGE', 'eval import stranger': 'ERR_OMEGA_OUTSIDE_PACKAGE',
      'import builtin': 'loaded', 'require builtin': 'loaded', 'import own file': 'loaded', 'import peer': 'ERR_MODULE_NOT_FOUND',
    };
    const expectOpen = {
      ...expectPackage, 'import stranger': 'loaded', 'require stranger': 'loaded', 'resolve stranger': 'loaded', 'new Function import stranger': 'loaded', 'eval import stranger': 'loaded',
    };
    const own = new URL('file://' + path.join(pkg, 'own.mjs')).href;
    const cases = [
      { name: 'package file, registerHooks', file: path.join(pkg, 'probe.mjs'), env: { OMEGA_PROBE_GUARD: path.join(pkg, GUARD_NAME) }, mode: 'registerHooks', expect: expectPackage, marks: '' },
      { name: 'package file, register fallback', file: path.join(pkg, 'probe.mjs'), env: { OMEGA_PROBE_GUARD: path.join(pkg, GUARD_NAME), OMEGA_PROBE_NO_REGISTER_HOOKS: '1' }, mode: 'register', expect: expectPackage, marks: '' },
      { name: 'user file, registerHooks', file: path.join(user, 'probe.mjs'), env: { OMEGA_PROBE_GUARD: path.join(pkg, GUARD_NAME) }, mode: 'registerHooks', expect: expectOpen, marks: 'esm\ncjs\n' },
      { name: 'control (no guard)', file: path.join(pkg, 'probe.mjs'), env: {}, mode: 'none', expect: expectOpen, marks: 'esm\ncjs\n' },
    ];
    for (const [index, entry] of cases.entries()) {
      const mark = path.join(dir, `mark-${index}`);
      const result = await runNode([entry.file], { cwd: dir, env: { PATH: process.env.PATH, OMEGA_PLANT_MARK: mark, OMEGA_PROBE_OWN: own, ...entry.env } });
      let out;
      try {
        out = JSON.parse(result.stdout);
      } catch {
        throw new Error(`package-scope probe (${entry.name}) printed no result: exit ${result.code}\n${result.stderr}`);
      }
      const ran = await readFile(mark, 'utf8').catch(() => '');
      if (out.mode !== entry.mode || JSON.stringify(out.results) !== JSON.stringify(entry.expect) || ran !== entry.marks) {
        throw new Error(`package-scope guard (${entry.name}): expected ${JSON.stringify(entry.expect)} and marker ${JSON.stringify(entry.marks)} in mode ${entry.mode}, ` +
          `got ${JSON.stringify(out)} and marker ${JSON.stringify(ran)}`);
      }
    }
    return cases.map((entry) => entry.name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// src/index.ts pre-warms `@omega/core` and `@omega/bench` with two literal dynamic imports, so the
// source build paints its startup figure between the two heavy subgraphs. Inlined as written, each
// `import()` of a package root keeps that package's whole namespace (esbuild cannot tree-shake a
// dynamic import): +350 modules and +3.5 MB, measured. The bundle never pre-warmed anyway (the old,
// variable-specifier form could not be inlined and failed to resolve, or worse, resolved a
// stranger's package from the user's tree), so in the bundle both become an empty module: the
// paints still happen at the same boundaries, nothing extra loads, and nothing resolves by name.
// assertApplied() fails the build unless exactly those two imports were replaced.
export function prewarmNoopPlugin() {
  const importer = path.join('packages', 'cli', 'dist', 'index.js');
  let applied = 0;
  return {
    plugin: {
      name: 'bundle-prewarm-noop',
      setup(build) {
        build.onResolve({ filter: /^@omega\/(core|bench)$/ }, (args) => {
          if (args.kind !== 'dynamic-import' || !args.importer.endsWith(importer)) return null;
          applied += 1;
          return { path: args.path, namespace: 'omega-prewarm-noop' };
        });
        build.onLoad({ filter: /.*/, namespace: 'omega-prewarm-noop' }, () => ({ contents: 'export {};', loader: 'js' }));
      },
    },
    assertApplied() {
      if (applied !== 2) {
        throw new Error(`expected the two pre-warm imports of src/index.ts to become empty modules, saw ${applied}; keep bundle-prewarm-noop in step with the source`);
      }
    },
  };
}
