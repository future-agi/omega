import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { constants } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
function imports(file) {
  if (/\.(cjs|cts)$/.test(file)) return [];
  const bytes = readFileSync(file); requireContract(bytes.length <= 1048576);
  const source = /\.(ts|mts)$/.test(file) ? stripTypeScriptTypes(bytes.toString('utf8'), { mode: 'strip' }) : bytes.toString('utf8');
  // Construction parses only: no linking, evaluation, optional SDK import or inherited environment.
  return JSON.parse(execFileSync(process.execPath, ['--experimental-vm-modules', '-e', parser], { input: source, encoding: 'utf8', timeout: 3000, maxBuffer: 1048576, env: {}, stdio: ['pipe', 'pipe', 'ignore'] }));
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
    requireContract(adapter !== undefined);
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
      const loaded = await import(pathToFileURL(plan.file).href);
      module = Object.freeze({ ...Object.fromEntries(Object.entries(loaded).filter(([key]) => !key.startsWith('_'))), __name__: plan.name, __file__: plan.file });
      modules.set(plan.file, module);
    }
    requireContract(Object.hasOwn(module, plan.exportName));
    // An adapter without a selection of its own finds the agent among the exports: here that is the one export which is named.
    const item = typeof plan.adapter.select === 'function' ? await plan.adapter.select(module, plan.exportName)
      : (await plan.adapter.find(Object.freeze({ [plan.exportName]: module[plan.exportName], __name__: plan.name, __file__: plan.file })))[0];
    requireContract(record(item) && Reflect.ownKeys(item).length === 2 && Object.hasOwn(item, 'agent') && Object.hasOwn(item, 'entry'));
    validateEntry(item.entry);
    requireContract(item.entry.id === plan.id && module[plan.exportName] === item.agent && !catalog.has(plan.id));
    catalog.set(plan.id, { entry: JSON.parse(JSON.stringify(item.entry)), adapter: plan.adapter, agent: item.agent });
  }
  return new Map([...catalog].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
export async function discover(projectRoot, adapters) {
  const root = realpathSync(projectRoot), catalog = new Map(), ids = new Set();
  for (const adapter of adapters) { validateAdapter(adapter); requireContract(!ids.has(adapter.ADAPTER_ID)); ids.add(adapter.ADAPTER_ID); }
  const ordered = [...adapters].sort((a, b) => a.ADAPTER_ID < b.ADAPTER_ID ? -1 : a.ADAPTER_ID > b.ADAPTER_ID ? 1 : 0);
  const declared = await declaredCatalog(root, ordered);
  if (declared !== null) return declared;
  if (!ordered.length) return catalog;
  for (const file of files(root)) {
    const requested = imports(file).filter(name => !name.startsWith('.') && !name.startsWith('/')).map(name => name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]);
    const matching = ordered.filter(adapter => adapter.IMPORT_ROOTS.some(name => requested.includes(name)));
    if (!matching.length) continue;
    const name = path.relative(root, file).slice(0, -path.extname(file).length).split(path.sep).join('.');
    requireContract(entryName(name) && realpathSync(file) === file);
    const loaded = await import(pathToFileURL(file).href);
    const module = Object.freeze({ ...Object.fromEntries(Object.entries(loaded).filter(([key]) => !key.startsWith('_'))), __name__: name, __file__: file });
    for (const adapter of matching) {
      const found = await adapter.find(module); requireContract(Array.isArray(found));
      for (const item of found) {
        requireContract(record(item) && Object.keys(item).length === 2 && Object.hasOwn(item, 'agent') && Object.hasOwn(item, 'entry'));
        validateEntry(item.entry);
        const exported = item.entry.id.slice(name.length + 1);
        requireContract(item.entry.id === name + '.' + exported && !exported.startsWith('_') && Object.hasOwn(module, exported) && module[exported] === item.agent);
        requireContract(!catalog.has(item.entry.id) && catalog.size < 64);
        catalog.set(item.entry.id, { entry: JSON.parse(JSON.stringify(item.entry)), adapter, agent: item.agent });
      }
    }
  }
  return new Map([...catalog].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
// Why a graph of langgraph.json did not load, and why a run failed. The words are ours: the kind of the error, files inside the project, line
// numbers, a code of a fixed list, and the names of packages and variables. Nothing of the error's own text is said: it can hold what the project
// read, and no mask finds every value.
const PACKAGES = new Set(['node_modules', 'venv', 'env']);
const SECRET_NAMES = ['KEY', 'TOKEN', 'SECRET', 'PASS', 'AUTH', 'CREDENTIAL', '_URL', '_URI', 'DSN', 'HEADERS', 'PROXY'];
const SYSTEM_CODES = new Set([...Object.keys(constants.errno), 'ENOTFOUND', 'EAI_AGAIN']);
/** The project's code runs in this process and can change RegExp.prototype: this pattern carries what a replacement reads of it. */
const REPLACE = RegExp.prototype[Symbol.replace], KEY_TEXT = Object.defineProperties(/\b(?:sk-|AIza|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9._*-]{4,}/gu, {
  exec: { value: RegExp.prototype.exec }, flags: { value: 'gu' }, global: { value: true }, unicode: { value: true }
});
/** A line of ours that names a file of the project: a folder or a file can have a key, or a value of the environment, in its name. */
function shown(text) {
  const values = Object.entries(process.env).filter(([name, value]) => value.length >= 6 && SECRET_NAMES.some(part => name.toUpperCase().includes(part))).map(([, value]) => value);
  for (const value of [...new Set(values)].sort((a, b) => b.length - a.length)) text = text.replaceAll(value, '[redacted]');
  return Reflect.apply(REPLACE, KEY_TEXT, [text, '[redacted]']);
}
/** The name of an error's class. A program can set it to any text, so only what can be a name is taken. */
const kindOf = error => [error?.name, error?.constructor?.name].find(name => typeof name === 'string' && name !== 'Object' && /^[A-Za-z_$][\w$]{0,79}$/.test(name)) ?? 'Error';
/** What the system or Node calls the fault (ECONNREFUSED, ERR_INVALID_URL), or the status that a provider answered with. */
function codeOf(error) {
  const code = [error?.code, error?.cause?.code].find(value => typeof value === 'string' && (SYSTEM_CODES.has(value) || /^ERR_[A-Z][A-Z_]{1,59}$/.test(value)));
  if (code !== undefined) return code;
  const status = ['statusCode', 'status'].map(name => Object.getOwnPropertyDescriptor(Object(error), name)?.value).find(value => Number.isInteger(value) && value >= 400 && value <= 599);
  if (status !== undefined) return `status ${status}`;
  // Where a text stops being JSON. Node quotes a piece of the text beside it, and that is what the project read.
  const text = error instanceof SyntaxError ? String(error.message) : '';
  if (!/is not valid JSON|in JSON at position|JSON input/u.test(text)) return undefined;
  const [, line, column] = /\(line (\d+) column (\d+)\)/u.exec(text) ?? [], position = /at position (\d+)/u.exec(text)?.[1];
  return `the text is not valid JSON${line !== undefined ? `, line ${line} column ${column}` : position !== undefined ? `, position ${position}` : ''}`;
}
/** The path of `file` as the person writes it, or undefined when it is no file of the project's own. */
function inProject(file, root) {
  let relative;
  try { relative = path.relative(root, realpathSync(file.startsWith('file:') ? fileURLToPath(file) : file)); } catch { return undefined; }
  const parts = relative.split(path.sep);
  return relative === '' || path.isAbsolute(relative) || parts.some(part => part.startsWith('.') || PACKAGES.has(part)) ? undefined : parts.join('/');
}
/** The first line of the project's own on the stack, the nearest one to the error. */
function placeOf(error, root) {
  for (const line of String(error?.stack ?? '').split(LINE_END)) {
    const frame = frameOf(line), named = frame === undefined ? undefined : inProject(frame.file, root);
    if (named !== undefined) return { file: named, at: frame.at };
  }
  return undefined;
}
/** A key that the error asks for by its name and that is not set. */
function askedFor(error) {
  for (let each = error, depth = 0; each instanceof Error && depth < 8; each = each.cause, depth++) {
    const name = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN)\b/.exec(each.message)?.[0];
    if (name !== undefined && !/^(FI_|OMEGA_|PYTHON|NODE_)/.test(name) && !process.env[name]) return name;
  }
  return undefined;
}
/** The error behind a frame of runFailure, for placed(). */
const behind = new WeakMap();
/** The end of a run that failed: the kind of the error, its code, and the key that it asks for by its name. */
export function runFailure(error, code = 'adapter_failed') {
  let said = '';
  try {
    if (error instanceof Error || typeof error?.message === 'string') {
      const name = askedFor(error);
      said = [kindOf(error), codeOf(error), ...(name === undefined ? [] : [`${name} is not set`])].filter(part => part !== undefined).join(': ');
    }
  } catch { /* an error is the project's own object, and a field of it can throw */ }
  const frame = { kind: 'error', message: `Agent execution failed${said === '' ? '' : `: ${said}`}`, code };
  behind.set(frame, error);
  return frame;
}
/** The message of a failed run's frame, with the file and line in the project when runFailure made it. */
export function placed(frame, root) {
  let place;
  try { place = behind.has(frame) ? placeOf(behind.get(frame), root) : undefined; } catch { /* as above */ }
  const line = place === undefined ? frame.message : shown(`${frame.message} (${place.file}:${place.at})`);
  return line.length > 300 ? frame.message : line;
}
/** An error of a file that was being loaded, with the file: it can have no line of the project on its stack. */
function ofFile(error, file) {
  const named = error instanceof Error && Object.isExtensible(error) ? error : new Error('The file threw something that is no error');
  return Object.defineProperty(named, 'loadedFile', { value: file, configurable: true });
}
/** What an import names that is not there: a package by its name, or a file of the project. */
function notThere(error, root) {
  const missing = /Cannot find (?:package|module) '([^']+)'/.exec(error.message)?.[1], from = importedFrom(String(error.message)) ?? error.requireStack?.[0];
  const file = from === undefined ? undefined : inProject(from, root);
  if (missing === undefined || file === undefined) return undefined;
  const correct = `Correct the import in ${file} and save the file.`;
  // A short name for a folder ("paths" of tsconfig.json), which the TypeScript compiler knows and Node does not.
  if (/^[@~]\/[\w./@-]{0,100}$/.test(missing)) return [`Error: Cannot find '${missing}' (${file})`,
    `Omega does not follow the short names of tsconfig.json ("paths"). Write the path of the file in the import in ${file}, for example ./tools.js, and save the file.`];
  if (!path.isAbsolute(missing) && !missing.startsWith('.')) {
    const name = /^(?:@[\w.-]{1,100}\/)?[\w.-]{1,100}(?=\/|$)/.exec(missing)?.[0];
    if (name === undefined) return [`Error: Cannot find a package (${file})`, correct];
    // Omega's packages have other names on npm, and one that is found there under this name is somebody else's.
    return [`Error: Cannot find the package '${name}' (${file})`, name.startsWith('@omega/') ? `npm has no package of Omega with this name. ${correct}`
      : `Install ${name} in the project, for example with npm install, then save ${file}.`];
  }
  const relative = path.isAbsolute(missing) ? path.relative(root, missing) : missing, name = relative.startsWith('..') ? path.basename(missing) : relative;
  return [`Error: Cannot find ${/^[\w ./@-]{1,200}$/.test(name) ? `the file '${name.split(path.sep).join('/')}'` : 'a file'} (${file})`, correct];
}
const NAME_ONE = 'Write the name of a compiled graph of that file in langgraph.json and save.';
/** Why a graph that langgraph.json names is not taken, by the reason of selectLangGraph and of the adapter. */
const GRAPH_REFUSALS = {
  export_not_found: ['export_not_found', 'does not exist', NAME_ONE],
  not_compiled: ['kind_mismatch', 'is a StateGraph that is not compiled', 'Name the result of its compile() in langgraph.json and save.'],
  factory: ['kind_mismatch', 'is a function, not a compiled graph', 'Export the graph that it returns, write the name of that export in langgraph.json and save.'],
  kind_mismatch: ['kind_mismatch', 'is not a compiled graph', NAME_ONE],
  other_copy: ['kind_mismatch', 'is made with another copy of @langchain/langgraph than the one this project has', 'Look at "npm ls @langchain/langgraph": the project may hold the package twice.'],
  own_checkpointer: ['module_failed', 'is compiled with a checkpointer of its own', 'Compile it without one and save: Omega keeps the state of its threads.'],
  own_pauses: ['module_failed', 'is compiled with pauses (interruptBefore, interruptAfter)', 'Compile it without them and save: Omega runs a JavaScript graph without pauses.'],
};
/** The load error of the graph `exported` of `module`, or undefined for a fault that has no place in the project. */
export function graphFailure(error, projectRoot, module, exported) {
  const root = realpathSync(projectRoot), failed = (message, hint, code = 'module_failed') => ({ code, message: shown(message), hint: shown(hint) });
  if (error?.message === 'typescript_unavailable') return failed('This Omega installation cannot compile the TypeScript graph: the esbuild package is missing.', 'Build to .js/.mjs and point langgraph.json at the built file, or reinstall Omega.');
  if (error?.message === 'typescript_invalid') {
    const file = typeof error.projectFile === 'string' ? inProject(error.projectFile, root) : undefined, line = file === undefined ? undefined : error.line;
    return failed(file === undefined ? 'A TypeScript module of the graph does not compile' : `${file}${line === undefined ? '' : `:${line}`} does not compile`,
      line === undefined ? 'Correct the syntax error that tsc --noEmit reports and save the file.' : `Correct line ${line} of ${file} and save the file.`);
  }
  if (Object.hasOwn(GRAPH_REFUSALS, error?.message ?? '')) {
    const [code, reason, hint] = GRAPH_REFUSALS[error.message];
    return failed(`\`${exported}\` in ${String(module).replace(/^\.\//, '')} ${reason}`, hint, code);
  }
  const loaded = typeof error?.loadedFile === 'string' ? inProject(error.loadedFile, root) : undefined;
  if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND') {
    const said = notThere(error, root);
    if (said !== undefined) return failed(...said);
  }
  const place = placeOf(error, root), code = codeOf(error), file = place?.file ?? loaded;
  if (error instanceof SyntaxError && place === undefined && code === undefined && loaded !== undefined) {
    // An import of a name that the other module does not give: both names stand in the source.
    const first = String(error.message).split(/[\n\r\u2028\u2029]/u, 1)[0], at = /^(file:[^\n]*|\/[^\n]*):(\d+)\n/.exec(error.stack ?? '');
    const from = at === null ? loaded : inProject(at[1], root) ?? loaded, where = at === null ? from : `${from}:${at[2]}`;
    if (/^The requested module '[\w@./:-]{1,120}' does not provide an export named '[\w$]{1,80}'$/u.test(first)) return failed(`${where}: ${first}`, `Correct the import in ${from} and save the file.`);
    // Node names no line for a JavaScript file with a typing error, so the graph's own file is asked. The parser's sentence can hold a piece of the source.
    if (/\.[cm]?js$/.test(loaded)) {
      const checked = spawnSync(process.execPath, ['--check', path.join(root, loaded)], { encoding: 'utf8', timeout: 5000, env: {} }), line = /^[^\n]*:(\d+)\n/.exec(checked.stderr ?? '')?.[1];
      if (checked.status === 1 && line !== undefined) return failed(`${loaded}:${line} has a syntax error`, `Correct line ${line} of ${loaded} and save the file.`);
    }
  }
  if (file === undefined) return undefined;
  const name = askedFor(error), line = place === undefined ? file : `${file} line ${place.at}`, run = loaded ?? file;
  const command = `node ${/\.[mc]?ts$/.test(run) && !process.features.typescript ? '--experimental-strip-types ' : ''}${/^[\w./@-]+$/.test(run) ? run : JSON.stringify(run)}`;
  return failed(`${kindOf(error)}${code === undefined ? '' : `: ${code}`} (${place === undefined ? file : `${file}:${place.at}`})`, name !== undefined ? `${line} needs ${name}.`
    : `${place === undefined ? file : `Line ${place.at} of ${file}`} stopped it. To see the whole error, run \`${command}\`. Repair the cause and save the file.`);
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
  // The name that the graph was compiled with, else its name in langgraph.json. LangGraph calls every other one "LangGraph".
  const named = typeof item.agent.name === 'string' && item.agent.name.trim() !== '' && item.agent.name !== 'LangGraph' ? item.agent.name : id;
  const entry = { ...item.entry, id, label: named, state: 'native', inputSchema: { type: ['object', 'string'] } };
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
// How a stack and an error of Node name a file. A project's error can carry a text of any length and form, so both are read in one pass:
// an expression that looks for its end again from every possible start takes minutes for a long one.
const LINE_END = /[\n\r\u2028\u2029]/u;
/** The file and the line number of one line of a stack, `at name (file:line:column)` or `at file:line:column`, or undefined. */
function frameOf(line) {
  const end = line.endsWith(')') ? line.length - 1 : line.length, column = line.lastIndexOf(':', end - 1), row = line.lastIndexOf(':', column - 1);
  if (row < 1 || !/^\d+$/.test(line.slice(row + 1, column)) || !/^\d+$/.test(line.slice(column + 1, end))) return undefined;
  const open = Math.max(line.lastIndexOf('(', end - 1), line.lastIndexOf(')', end - 1)), start = /(?:file:|\/|[A-Za-z]:\\)/y;
  const fileAt = from => { start.lastIndex = from; return start.test(line) && start.lastIndex <= row ? { file: line.slice(from, row), at: line.slice(row + 1, column) } : undefined; };
  const named = line[open] === '(' ? fileAt(open + 1) : undefined;
  if (named !== undefined) return named;
  for (let at = line.indexOf('at ', open + 1); at >= 0; at = line.indexOf('at ', at + 1)) {
    const found = fileAt(line.startsWith('async ', at + 3) ? at + 9 : at + 3);
    if (found !== undefined) return found;
  }
  return undefined;
}
/** The file behind ` imported from ` in the message of Node, to the end of its line. */
function importedFrom(message) {
  const words = ' imported from ';
  for (const line of message.split(LINE_END)) {
    const at = line.indexOf(words), file = at < 0 ? '' : line.slice(at + words.length);
    if (file !== '') return file;
  }
  return undefined;
}
