import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownEnvironment } from './project-environment.mjs';
import { installTypeScriptResolution } from './typescript-resolution.mjs';

const requireContract = condition => { if (!condition) throw new TypeError('Invalid adapter contract'); };
const record = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const entryName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);
const variableName = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
export function jsonValue(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
  requireContract((Array.isArray(value) || record(value)) && !seen.has(value) && Object.getOwnPropertySymbols(value).length === 0);
  seen.add(value);
  for (const item of Array.isArray(value) ? Array.from(value) : Object.values(value)) jsonValue(item, seen);
  seen.delete(value);
  return value;
}
export function validateEntry(entry) {
  requireContract(record(entry)); jsonValue(entry);
  requireContract(entryName(entry.id) && typeof entry.label === 'string' && entry.label.trim());
  requireContract(entry.framework === null || typeof entry.framework === 'string');
  requireContract(['native', 'save', 'replay'].includes(entry.state) && typeof entry.interrupts === 'boolean');
  requireContract(Array.isArray(entry.streams) && entry.streams.every(value => ['message', 'update', 'custom'].includes(value)));
  requireContract(Array.isArray(entry.requiredEnv) && entry.requiredEnv.every(variableName));
  if (Object.hasOwn(entry, 'optionalEnv')) requireContract(Array.isArray(entry.optionalEnv) && entry.optionalEnv.every(value => variableName(value) && !/^(FI_|OMEGA_|PYTHON)/i.test(value)));
  for (const key of ['inputSchema', 'graph']) if (Object.hasOwn(entry, key)) requireContract(record(entry[key]));
  requireContract(!Object.hasOwn(entry, 'loadError'));
}
export function validateFrame(frame) {
  requireContract(record(frame)); jsonValue(frame);
  const { kind, ...payload } = frame;
  const valid = {
    message: () => typeof frame.text === 'string',
    update: () => entryName(frame.node) && Object.hasOwn(frame, 'data'),
    custom: () => typeof frame.name === 'string' && frame.name.trim() && frame.name.length <= 120 && Object.hasOwn(frame, 'data'),
    interrupt: () => Object.hasOwn(frame, 'value'),
    final: () => Object.hasOwn(frame, 'output'),
    error: () => typeof frame.message === 'string' && frame.message.trim() && frame.message.length <= 300 && !/[\x00-\x1f\x7f-\x9f]/.test(frame.message) && (frame.code === null || typeof frame.code === 'string'),
  };
  requireContract(Object.hasOwn(valid, kind) && valid[kind]());
  return { kind, payload };
}
function validateAdapter(adapter) {
  requireContract(typeof adapter.ADAPTER_ID === 'string' && adapter.ADAPTER_ID.trim());
  requireContract(Array.isArray(adapter.IMPORT_ROOTS) && adapter.IMPORT_ROOTS.length > 0 && adapter.IMPORT_ROOTS.every(root => typeof root === 'string' && /^(?:@[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(root)));
  requireContract(typeof adapter.find === 'function' && typeof adapter.run === 'function');
  requireContract(!Object.hasOwn(adapter, 'forget') || typeof adapter.forget === 'function');
}
export async function loadAdapters() {
  const directory = fileURLToPath(new URL('./adapters/', import.meta.url));
  let stat;
  try { stat = lstatSync(directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  requireContract(stat.isDirectory() && !stat.isSymbolicLink());
  const adapters = [], ids = new Set();
  for (const name of readdirSync(directory).sort()) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\.(?:mjs|cjs|js|ts|mts|cts)$/.test(name)) continue;
    const file = path.join(directory, name);
    requireContract(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink());
    const adapter = await import(pathToFileURL(file).href);
    validateAdapter(adapter); requireContract(!ids.has(adapter.ADAPTER_ID));
    ids.add(adapter.ADAPTER_ID); adapters.push(adapter);
  }
  return adapters.sort((a, b) => a.ADAPTER_ID < b.ADAPTER_ID ? -1 : a.ADAPTER_ID > b.ADAPTER_ID ? 1 : 0);
}
const excluded = new Set(['node_modules', 'build', 'dist', 'tests', 'test', 'spec', '__tests__', 'venv', 'env']);
function files(root) {
  const found = [];
  for (const item of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
    const file = path.join(root, item.name);
    if (item.isDirectory() && !excluded.has(item.name)) found.push(...files(file));
    else if (item.isFile() && /\.(mjs|cjs|js|ts|mts|cts)$/.test(item.name) && !/(?:^test_|[._-](?:test|spec|d)\.)/.test(item.name)) found.push(file);
  }
  return found.sort();
}
const parser = "const {SourceTextModule}=require('node:vm');const source=require('node:fs').readFileSync(0,'utf8');process.stdout.write(JSON.stringify(new SourceTextModule(source).dependencySpecifiers));";
/** The names that a file loads at its start by import and export-from. */
function imports(file) {
  if (/\.(cjs|cts)$/.test(file)) return [];
  const bytes = readFileSync(file); requireContract(bytes.length <= 1048576);
  return nativeImports(file, bytes);
}
/** The names that a CommonJS file loads by a require that begins a line. One inside a function is not followed, as a dynamic import is not.
 * A file that exports nothing holds no agent: it is a script, and is not run. */
function requires(file) {
  let text;
  try { text = lstatSync(file).size <= 1048576 ? readFileSync(file, 'utf8') : ''; } catch { return []; }
  if (!/\bexports?\b/.test(text)) return [];
  return [...text.matchAll(/^(?:(?:const|let|var)\s[^=;()]*=\s*)?require\(\s*(['"])([^'"\n]+)\1\s*\)/gm)].map(match => match[2]);
}
/** A file that does not parse keeps its name: load-failure.mjs says it with the line. */
function nativeImports(file, bytes) {
  try {
    const source = /\.(ts|mts)$/.test(file) ? stripTypeScriptTypes(bytes.toString('utf8'), { mode: 'strip' }) : bytes.toString('utf8');
    // Construction parses only: no linking, evaluation, optional SDK import or inherited environment.
    return JSON.parse(execFileSync(process.execPath, ['--experimental-vm-modules', '-e', parser], { input: source, encoding: 'utf8', timeout: 3000, maxBuffer: 1048576, env: {}, stdio: ['pipe', 'pipe', 'ignore'] }));
  } catch (error) { throw Object.assign(error instanceof SyntaxError ? error : new SyntaxError('This file cannot be read as a module'), { projectFile: file }); }
}
// A present omega.agents list is authoritative; native find remains unchanged.
async function declaredCatalog(root, adapters) {
  const packageFile = path.join(root, 'package.json');
  let info;
  try { info = lstatSync(packageFile); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  requireContract(info.isFile() && !info.isSymbolicLink() && info.size <= 1048576);
  const bytes = readFileSync(packageFile); requireContract(bytes.length <= 1048576);
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!record(manifest) || !record(manifest.omega) || !Object.hasOwn(manifest.omega, 'agents')) return null;
  const rows = manifest.omega.agents;
  requireContract(Array.isArray(rows) && rows.length <= 64);
  const seen = new Set(), entryIds = new Set(), plans = [];
  // Complete structural/path/ID validation happens before the first project import.
  for (const row of rows) {
    requireContract(record(row) && Object.keys(row).sort().join(',') === 'export,framework,module');
    requireContract(['framework', 'module', 'export'].every(key => typeof row[key] === 'string' && row[key].length > 0));
    const adapter = adapters.find(item => item.ADAPTER_ID === row.framework);
    requireContract(adapter && typeof adapter.select === 'function');
    requireContract(row.module.startsWith('./') && !/[\\:\x00]/.test(row.module));
    const parts = row.module.slice(2).split('/');
    requireContract(parts.length > 0 && parts.every(part => part && part !== '.' && part !== '..'));
    requireContract(/\.(?:js|mjs|cjs|ts|mts|cts)$/.test(parts.at(-1)));
    let file = root;
    for (let index = 0; index < parts.length; index++) {
      file = path.join(file, parts[index]);
      let stat;
      try { stat = lstatSync(file); } catch { requireContract(false); }
      requireContract(!stat.isSymbolicLink() && (index === parts.length - 1 ? stat.isFile() : stat.isDirectory()));
    }
    requireContract(realpathSync(file) === file);
    const name = path.relative(root, file).slice(0, -path.extname(file).length).split(path.sep).join('.');
    const id = name + '.' + row.export;
    requireContract(entryName(name) && entryName(id) && !row.export.startsWith('_'));
    const pair = JSON.stringify([file, row.export]);
    requireContract(!seen.has(pair) && !entryIds.has(id));
    seen.add(pair); entryIds.add(id); plans.push({ file, name, id, exportName: row.export, adapter });
  }
  const catalog = new Map(), modules = new Map();
  for (const plan of plans) {
    let module = modules.get(plan.file);
    if (!module) {
      let loaded;
      try { loaded = await import(pathToFileURL(plan.file).href); } catch (error) { throw ofFile(error, plan.file); }
      module = Object.freeze({ ...Object.fromEntries(Object.entries(loaded).filter(([key]) => !key.startsWith('_'))), __name__: plan.name, __file__: plan.file });
      modules.set(plan.file, module);
    }
    requireContract(Object.hasOwn(module, plan.exportName));
    const item = await plan.adapter.select(module, plan.exportName);
    requireContract(record(item) && Reflect.ownKeys(item).length === 2 && Object.hasOwn(item, 'agent') && Object.hasOwn(item, 'entry'));
    validateEntry(item.entry);
    requireContract(item.entry.id === plan.id && module[plan.exportName] === item.agent && !catalog.has(plan.id));
    catalog.set(plan.id, { entry: JSON.parse(JSON.stringify(item.entry)), adapter: plan.adapter, agent: item.agent });
  }
  return new Map([...catalog].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
/** An error of a file that was being loaded, with the file: it can have no line of the project on its stack. */
function ofFile(error, file) {
  const named = error instanceof Error && Object.isExtensible(error) ? error : new Error('The file threw something that is no error');
  return Object.defineProperty(named, 'loadedFile', { value: file, configurable: true });
}
const looksLikeAgent = value => value !== null && typeof value === 'object' && ['generate', 'stream'].every(name => typeof value[name] === 'function');
/** An export with an agent's methods that no adapter takes: listed with the reason, so that a project is not shown as an empty one. */
function untaken(name, exported, sdk) {
  const entry = { id: `${name}.${exported}`, label: exported, framework: null, state: 'replay', streams: [], interrupts: false, requiredEnv: [] };
  if (!entryName(entry.id)) return undefined;
  entry.loadError = { code: 'agent_not_taken', message: `${exported} has the methods of an agent, but it is not one of the ${sdk} package that this project has installed, so it cannot be run.`,
    hint: `Make it with the agent class of ${sdk} itself. When you do, look at "npm ls ${sdk}": the project may hold two copies of the package.` };
  return { entry, adapter: null, agent: null };
}
export async function discover(projectRoot, adapters) {
  const root = realpathSync(projectRoot), catalog = new Map(), ids = new Set(), left = new Map();
  for (const adapter of adapters) { validateAdapter(adapter); requireContract(!ids.has(adapter.ADAPTER_ID)); ids.add(adapter.ADAPTER_ID); }
  const ordered = [...adapters].sort((a, b) => a.ADAPTER_ID < b.ADAPTER_ID ? -1 : a.ADAPTER_ID > b.ADAPTER_ID ? 1 : 0);
  const declared = await declaredCatalog(root, ordered);
  if (declared !== null) return declared;
  if (!ordered.length) return catalog;
  // To look for agents in a file is to run it. CommonJS files come second, and only when the files with an import hold no agent: a script
  // that lies beside the agents is left alone.
  function* candidates() {
    for (const file of files(root)) yield { file, loads: imports(file), common: false };
    if (catalog.size === 0 && left.size === 0) for (const file of files(root)) yield { file, loads: requires(file), common: true };
  }
  for (const { file, loads, common } of candidates()) {
    const requested = loads.filter(name => !name.startsWith('.') && !name.startsWith('/')).map(name => name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]);
    const matching = ordered.filter(adapter => adapter.IMPORT_ROOTS.some(name => requested.includes(name)));
    if (!matching.length) continue;
    const name = path.relative(root, file).slice(0, -path.extname(file).length).split(path.sep).join('.');
    requireContract(entryName(name) && realpathSync(file) === file);
    let loaded;
    try { loaded = await import(pathToFileURL(file).href); } catch (error) { throw ofFile(error, file); }
    // Of a CommonJS module import() shows only the names that it can read from the source: all of them are in `default`.
    const names = common && record(loaded.default) ? { ...loaded.default, ...loaded } : loaded;
    const module = Object.freeze({ ...Object.fromEntries(Object.entries(names).filter(([key]) => !key.startsWith('_'))), __name__: name, __file__: file });
    const taken = new Set();
    for (const adapter of matching) {
      const found = await adapter.find(module); requireContract(Array.isArray(found));
      for (const item of found) {
        requireContract(record(item) && Object.keys(item).length === 2 && Object.hasOwn(item, 'agent') && Object.hasOwn(item, 'entry'));
        validateEntry(item.entry);
        const exported = item.entry.id.slice(name.length + 1);
        requireContract(item.entry.id === name + '.' + exported && !exported.startsWith('_') && Object.hasOwn(module, exported) && module[exported] === item.agent);
        requireContract(!catalog.has(item.entry.id) && catalog.size < 64);
        catalog.set(item.entry.id, { entry: JSON.parse(JSON.stringify(item.entry)), adapter, agent: item.agent });
        taken.add(item.agent);
      }
    }
    const sdk = matching.flatMap(adapter => adapter.IMPORT_ROOTS).find(root => requested.includes(root));
    for (const [exported, value] of Object.entries(module)) if (left.size < 64 && !taken.has(value) && looksLikeAgent(value)) {
      const item = untaken(name, exported, sdk);
      if (item !== undefined) left.set(item.entry.id, item);
    }
  }
  // Which keys and addresses the project set itself: the host hands on none that belongs to another place.
  const own = ownEnvironment();
  if (Object.keys(own).length > 0) for (const item of catalog.values()) item.entry.ownEnv = own;
  for (const { entry, adapter } of catalog.values()) if (adapter.ANY_PROVIDER === true) entry.anyProvider = true;
  return new Map([...(catalog.size > 0 ? catalog : left)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
export class LangGraphSelectionError extends Error {}
export async function selectLangGraph(projectRoot, id, target, exported) {
  requireContract(entryName(id) && typeof target === 'string' && /\.(?:m?js|m?ts|cts)$/.test(target) && entryName(exported));
  const root = realpathSync(projectRoot), file = path.resolve(root, target);
  const relative = path.relative(root, file);
  requireContract(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
  requireContract(realpathSync(file) === file && lstatSync(file).isFile());
  const name = relative.slice(0, -path.extname(file).length).split(path.sep).join('.');
  requireContract(entryName(name));
  const adapter = (await loadAdapters()).find(item => item.ADAPTER_ID === 'langgraph-js');
  requireContract(adapter !== undefined);
  let loaded;
  if (/\.[cm]?ts$/.test(file)) installTypeScriptResolution(root);
  try { loaded = await import(pathToFileURL(file).href); } catch (error) {
    // A TypeScript file that does not compile (or no compiler installed) is one fixed answer with its place, not a stack trace.
    if (error?.code === 'ERR_OMEGA_TYPESCRIPT') throw Object.assign(new LangGraphSelectionError(error.message), { projectFile: error.projectFile, line: error.line });
    throw ofFile(error, file);
  }
  // A CommonJS module (a .cts) reaches import() as its module.exports on `default`, its names not always visible.
  if (!Object.hasOwn(loaded, exported) && record(loaded.default) && Object.hasOwn(loaded.default, exported)) loaded = { ...loaded, [exported]: loaded.default[exported] };
  if (!Object.hasOwn(loaded, exported)) throw new LangGraphSelectionError('export_not_found');
  const module = Object.freeze({ [exported]: loaded[exported], __name__: name, __file__: file });
  let found;
  try { found = await adapter.find(module); } catch (error) { throw typeof error?.refusal === 'string' ? new LangGraphSelectionError(error.refusal) : ofFile(error, file); }
  requireContract(Array.isArray(found));
  if (found.length !== 1) throw new LangGraphSelectionError(adapter.refusalOf?.(loaded[exported]) ?? 'kind_mismatch');
  const item = found[0];
  requireContract(record(item) && Object.keys(item).length === 2 && Object.hasOwn(item, 'agent') && Object.hasOwn(item, 'entry'));
  validateEntry(item.entry);
  requireContract(item.entry.id === name + '.' + exported && item.agent === loaded[exported]);
  requireContract(typeof adapter.runNative === 'function');
  const entry = { ...item.entry, id, state: 'native', inputSchema: { type: ['object', 'string'] } };
  validateEntry(entry);
  return new Map([[id, { entry: JSON.parse(JSON.stringify(entry)), adapter: { ...adapter, run: adapter.runNative }, agent: item.agent }]]);
}
export function threadState(body, dataRoot) {
  const root = realpathSync(dataRoot), hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
  const parts = ['adapters', hash(body.entryId), body.threadId === null ? 'runs' : 'threads', hash(body.threadId ?? body.runId)];
  let directory = root;
  for (const part of parts) {
    directory = path.join(directory, part);
    requireContract(!existsSync(directory) || !lstatSync(directory).isSymbolicLink());
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700, recursive: false });
    const stat = lstatSync(directory);
    requireContract(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && realpathSync(directory) === directory);
  }
  return { ...Object.fromEntries(['runId', 'entryId', 'threadId', 'previous', 'history', 'resume', 'traceparent', 'contentLane'].map(key => [key, body[key]])), dataDir: directory };
}
export class UnsafeThreadPath extends Error {}
export async function forgetThread({ entry, adapter, agent }, threadId, root) {
  const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
  const parts = ['adapters', hash(entry.id), 'threads', hash(threadId)];
  const directory = path.join(root, ...parts);
  function inspect(file, subtree = false) {
    let stat;
    try { stat = lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT' && file !== root) return;
      throw error;
    }
    requireContract(!stat.isSymbolicLink() && (stat.isDirectory() || stat.isFile())
      && stat.uid === process.getuid() && (stat.mode & 0o077) === 0 && realpathSync(file) === file);
    if (subtree && stat.isDirectory()) for (const name of readdirSync(file)) inspect(path.join(file, name), true);
    return stat;
  }
  function check() {
    try {
      requireContract(process.platform !== 'win32' && typeof process.getuid === 'function');
      let cursor = root;
      for (const component of ['', ...parts]) {
        cursor = path.join(cursor, component);
        const stat = inspect(cursor, cursor === directory);
        if (!stat) return;
        requireContract(stat.isDirectory());
      }
    } catch { throw new UnsafeThreadPath(); }
  }
  check();
  if (adapter && Object.hasOwn(adapter, 'forget')) {
    try {
      const result = adapter.forget(agent, threadId, directory);
      requireContract(result && typeof result.then === 'function');
      requireContract(await result === undefined);
    } catch { throw new Error('Thread forget failed'); }
  }
  check();
  rmSync(directory, { recursive: true, force: true });
}
