// Configured integration only. SDK loading and native state IO are deferred to run.
import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ADAPTER_ID = 'claude-agent-sdk';
export const IMPORT_ROOTS = ['@anthropic-ai/claude-agent-sdk'];
const SDK_VERSION = '0.3.325', CLI_VERSION = '2.1.325';
// The launcher provisions these two configured values. Capture before project
// imports; never spread or enumerate the host environment into the SDK child.
const configured = Object.freeze({
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
});
// What else belongs to the key when it is set: headers for its address, and the proxy it goes through. Not in the digest below: neither changes the session.
const beside = Object.freeze(Object.fromEntries(['ANTHROPIC_CUSTOM_HEADERS', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy']
  .flatMap(name => typeof process.env[name] === 'string' && process.env[name] !== '' ? [[name, process.env[name]]] : [])));
const contexts = new WeakMap();
const queues = new Map();
const plain = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const requireState = condition => { if (!condition) throw new Error('Invalid Claude Agent SDK state'); };
const requireOption = condition => { if (!condition) throw new TypeError('Unsupported Claude Agent SDK options'); };
const tools = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash']);
const keys = new Set(['allowedTools', 'disallowedTools', 'tools', 'cwd', 'model', 'systemPrompt', 'permissionMode', 'maxTurns', 'maxBudgetUsd', 'includePartialMessages', 'settingSources', 'strictMcpConfig']);
const string = (value, max = 4096) => typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed() && !value.includes('\0');

function list(value, allowed, max) {
  requireOption(Array.isArray(value) && value.length <= max);
  const names = Reflect.ownKeys(value);
  requireOption(names.length === value.length + 1 && names.includes('length'));
  const copy = [];
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, String(i));
    requireOption(item && Object.hasOwn(item, 'value') && allowed.has(item.value));
    copy.push(item.value);
  }
  return copy;
}
function snapshot(agent) {
  requireOption(plain(agent));
  const copy = {};
  for (const key of Reflect.ownKeys(agent)) {
    requireOption(typeof key === 'string' && keys.has(key));
    const property = Object.getOwnPropertyDescriptor(agent, key);
    requireOption(property && Object.hasOwn(property, 'value'));
    const value = property.value;
    if (['allowedTools', 'disallowedTools', 'tools'].includes(key)) copy[key] = list(value, tools, 64);
    else if (key === 'settingSources') copy[key] = list(value, new Set(), 0);
    else {
      if (key === 'model') requireOption(string(value));
      if (key === 'cwd') {
        requireOption(string(value) && path.isAbsolute(value));
        try { requireOption(lstatSync(value).isDirectory()); } catch { requireOption(false); }
      }
      if (key === 'systemPrompt') requireOption(typeof value === 'string' && value.length <= 65536 && value.isWellFormed() && !value.includes('\0'));
      if (key === 'permissionMode') requireOption(value === 'dontAsk');
      if (key === 'maxTurns') requireOption(Number.isSafeInteger(value) && value > 0);
      if (key === 'maxBudgetUsd') requireOption(typeof value === 'number' && Number.isFinite(value) && value >= 0);
      if (key === 'includePartialMessages') requireOption(value === false);
      if (key === 'strictMcpConfig') requireOption(value === true);
      copy[key] = value;
    }
  }
  // Explicit integration defaults, not a claim about Python or SDK defaults.
  return { permissionMode: 'dontAsk', settingSources: [], strictMcpConfig: true, includePartialMessages: false, ...copy };
}
export function find(_module) { return []; }
export function select(module, exportName) {
  requireOption(typeof exportName === 'string' && !exportName.startsWith('_') && Object.hasOwn(module, exportName));
  const property = Object.getOwnPropertyDescriptor(module, exportName);
  requireOption(property && Object.hasOwn(property, 'value'));
  const agent = property.value;
  snapshot(agent);
  const id = `${module.__name__}.${exportName}`;
  requireOption(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id) && string(module.__file__) && path.isAbsolute(module.__file__));
  let entries = contexts.get(agent);
  if (!entries) { entries = new Map(); contexts.set(agent, entries); }
  requireOption(!entries.has(id) || entries.get(id) === module.__file__);
  entries.set(id, module.__file__);
  return { agent, entry: { id, label: exportName, framework: IMPORT_ROOTS[0], state: 'native', streams: ['message'], interrupts: false,
    requiredEnv: ['ANTHROPIC_API_KEY'], optionalEnv: ['ANTHROPIC_BASE_URL'], inputSchema: { type: 'string' } } };
}
function directory(file, create = false, privateMode = true) {
  if (create) { try { mkdirSync(file, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
  const info = lstatSync(file);
  requireState(info.isDirectory() && !info.isSymbolicLink() && realpathSync(file) === file && (!privateMode || (info.mode & 0o077) === 0));
}
function readJson(file, limit) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    const info = fstatSync(fd);
    requireState(info.isFile() && info.size <= limit);
    const raw = readFileSync(fd);
    requireState(raw.length <= limit);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } finally { closeSync(fd); }
}
function exact(value, names) { return plain(value) && Object.keys(value).sort().join(',') === [...names].sort().join(','); }
function session(value) { requireState(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)); return value; }
function nativeFiles(root, id = null) {
  // Inspect only names/stat under the documented projects directory. Never open
  // transcript contents or reproduce the CLI's cwd-encoding algorithm.
  const projects = path.join(root, 'config', 'projects');
  let entries;
  try { directory(projects, false, false); entries = readdirSync(projects, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  requireState(entries.length <= 256);
  let count = 0;
  for (const item of entries) {
    requireState(!item.isSymbolicLink());
    if (!item.isDirectory()) continue;
    const project = path.join(projects, item.name);
    directory(project, false, false);
    const files = readdirSync(project, { withFileTypes: true });
    requireState(files.length <= 4096);
    for (const file of files) {
      if (!(id === null ? file.name.endsWith('.jsonl') : file.name === `${id}.jsonl`)) continue;
      const info = lstatSync(path.join(project, file.name));
      requireState(info.isFile() && !info.isSymbolicLink() && (id === null || info.size > 0));
      count++;
    }
  }
  return count;
}
function restore(root, digest) {
  const pointer = readJson(path.join(root, 'session.json'), 512);
  const config = readJson(path.join(root, 'config-digest.json'), 512);
  if (pointer === undefined && config === undefined) { requireState(nativeFiles(root) === 0); return null; }
  requireState(exact(pointer, ['session_id']) && exact(config, ['session_id', 'configDigest']));
  const id = session(pointer.session_id);
  requireState(config.session_id === id && config.configDigest === digest && nativeFiles(root, id) === 1);
  return id;
}
function atomicJson(root, name, value) {
  const temp = path.join(root, `.session-${randomUUID()}`);
  let fd;
  try {
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, path.join(root, name));
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
async function lock(key) {
  const previous = queues.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  queues.set(key, current);
  await previous;
  return () => { if (queues.get(key) === current) queues.delete(key); release(); };
}
async function sdkFor(file) {
  const resolved = createRequire(pathToFileURL(file)).resolve(IMPORT_ROOTS[0]);
  const manifest = readJson(path.join(path.dirname(resolved), 'package.json'), 65536);
  requireState(manifest?.name === IMPORT_ROOTS[0] && manifest.version === SDK_VERSION && manifest.claudeCodeVersion === CLI_VERSION);
  const sdk = await import(pathToFileURL(resolved).href);
  requireState(typeof sdk.query === 'function');
  return sdk;
}

export async function* run(agent, input, state) {
  // Identity is private and entry-specific; two aliases cannot overwrite context.
  const file = contexts.get(agent)?.get(state.entryId);
  requireState(file && typeof input === 'string' && input.isWellFormed() && state.resume === null && path.isAbsolute(state.dataDir));
  const release = await lock(state.dataDir);
  try {
    const options = snapshot(agent); // Revalidate after serialization, before any SDK import.
    const root = state.dataDir;
    directory(root);
    for (const name of ['home', 'config']) directory(path.join(root, name), true);
    const cwd = options.cwd ?? process.cwd();
    requireState(lstatSync(cwd).isDirectory());
    requireState(string(configured.ANTHROPIC_API_KEY, 65536));
    if (configured.ANTHROPIC_BASE_URL !== undefined) requireState(string(configured.ANTHROPIC_BASE_URL));
    const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: path.join(root, 'home'),
      CLAUDE_CONFIG_DIR: path.join(root, 'config'), XDG_CONFIG_HOME: path.join(root, 'config'),
      ANTHROPIC_API_KEY: configured.ANTHROPIC_API_KEY,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      ...(configured.ANTHROPIC_BASE_URL === undefined ? {} : { ANTHROPIC_BASE_URL: configured.ANTHROPIC_BASE_URL }), ...beside };
    // One bounded digest, not raw configuration or a second conversation store.
    // Authentication/endpoint changes intentionally require a fresh namespace.
    const digest = createHash('sha256').update(JSON.stringify({ sdk: SDK_VERSION, cli: CLI_VERSION, entry: state.entryId, file,
      cwd: realpathSync(cwd), options: Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))), configured })).digest('hex');
    const resume = restore(root, digest);
    const sdk = await sdkFor(file);
    const query = sdk.query({ prompt: input, options: { ...options, env, persistSession: true, ...(resume === null ? {} : { resume }) } });
    let terminal, observed = resume, initialized = false, failed = false;
    try {
      for (;;) {
        const step = await query.next();
        if (step.done) break;
        const message = step.value;
        requireState(plain(message) && typeof message.type === 'string');
        if (Object.hasOwn(message, 'session_id')) {
          const id = session(message.session_id);
          requireState(observed === null || observed === id); observed = id;
        }
        if (terminal !== undefined) {
          requireState(message.type === 'system' && message.subtype !== 'init');
          continue;
        }
        if (message.type === 'system' && message.subtype === 'init') {
          requireState(!initialized && message.claude_code_version === CLI_VERSION && message.permissionMode === 'dontAsk');
          initialized = true;
        } else if (message.type === 'assistant') {
          requireState(!message.error && !message.aborted);
          if (message.parent_tool_use_id !== null || message.agent_id !== undefined) continue;
          requireState(Array.isArray(message.message?.content));
          for (const block of message.message.content) {
            if (block.type !== 'text') continue;
            requireState(typeof block.text === 'string');
            if (state.contentLane) yield { kind: 'message', text: block.text };
          }
        } else if (message.type === 'result') {
          requireState(initialized && message.subtype === 'success' && message.is_error === false && typeof message.result === 'string');
          requireState(session(message.session_id) === observed);
          terminal = message.result;
        } else if (message.type === 'stream_event') {
          // This row does not accept partial-message mode or emit duplicate deltas.
          throw new Error('Unexpected Claude Agent SDK partial message');
        }
      }
      requireState(terminal !== undefined && observed !== null);
    } catch (error) { failed = true; throw error; }
    finally {
      try { const closed = await query.return(); requireState(closed?.done === true); }
      catch (error) {
        try { query.close(); } catch { /* void best effort; not evidence of cleanup */ }
        if (!failed) throw error;
      }
    }
    requireState(nativeFiles(root, observed) === 1);
    // Two atomic files, not a transactional SDK rollback. A torn pair refuses.
    atomicJson(root, 'config-digest.json', { session_id: observed, configDigest: digest });
    atomicJson(root, 'session.json', { session_id: observed });
    yield { kind: 'final', output: terminal }; // Python parity: no final.save.
  } finally { release(); }
}
