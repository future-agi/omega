import { randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deserialize, serialize } from 'node:v8';

import { runFailure } from '../registry.mjs';

export const ADAPTER_ID = 'langgraph-js';
export const IMPORT_ROOTS = ['@langchain/langgraph'];
const contexts = new WeakMap<object, any>();
const failure = () => ({ kind: 'error', message: 'Agent execution failed', code: 'adapter_failed' });
const asked = () => ({ kind: 'error', message: 'The graph asked with interrupt(), and Omega runs a JavaScript graph without pauses. Give it the answer in its input, or write the graph in Python.', code: 'unsupported_interrupt' });
const plain = (value: any) => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
/** `refusal`: why a graph cannot be taken as it is (registry.mjs has the words). */
function check(condition: unknown, refusal?: string) {
  if (!condition) throw Object.assign(new Error('Unsupported LangGraph execution'), refusal === undefined ? {} : { refusal });
}
function supported(agent: any) {
  check([agent.checkpointer, agent.config?.configurable?.__pregel_checkpointer]
    .every(value => value === undefined || value === false), 'own_checkpointer');
  check([agent.interruptBefore, agent.interruptAfter, agent.config?.interruptBefore, agent.config?.interruptAfter]
    .every(value => value === undefined || Array.isArray(value) && value.length === 0), 'own_pauses');
  check(agent.userInterrupt === undefined && agent.config?.interrupt === undefined, 'own_pauses');
}
function text(content: any, strict: boolean) {
  if (typeof content === 'string') return content;
  if (strict) check(Array.isArray(content));
  let result = '';
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') result += block.text;
    else if (strict) check(false);
  }
  return result;
}

/**
 * The SDK as this project's module has it, resolved from its file: the ESM build, and the CommonJS build beside it when a file of the
 * project was loaded as CommonJS (package.json says "type": "commonjs") and required it. Each build has classes of its own.
 */
async function sdksOf(moduleFile: string) {
  const require = createRequire(moduleFile);
  async function build(name: string, subpath: string, condition: 'import' | 'require') {
    const file = require.resolve(`${name}/package.json`);
    const bytes = await readFile(file, 'utf8');
    check(bytes.length <= 1048576);
    const target = JSON.parse(bytes).exports?.[subpath]?.[condition]?.default;
    if (condition === 'require' && typeof target !== 'string') return undefined;
    check(typeof target === 'string' && target.startsWith('./'));
    const destination = resolve(dirname(file), target);
    const within = relative(dirname(file), destination);
    check(within !== '..' && !within.startsWith('..' + sep));
    return destination;
  }
  const sdk = ({ CompiledStateGraph, MemorySaver, isInterrupted }: any, { HumanMessage, AIMessage, AIMessageChunk }: any) =>
    ({ CompiledStateGraph, HumanMessage, AIMessage, AIMessageChunk, MemorySaver, isInterrupted });
  const [graph, messages] = [await build('@langchain/langgraph', '.', 'import'), await build('@langchain/core', './messages', 'import')];
  const sdks = [sdk(await import(pathToFileURL(graph!).href), await import(pathToFileURL(messages!).href))];
  const [required, beside] = [await build('@langchain/langgraph', '.', 'require'), await build('@langchain/core', './messages', 'require')];
  if (required !== undefined && beside !== undefined && require.cache[required] !== undefined) sdks.push(sdk(require(required), require(beside)));
  return sdks;
}

export async function find(module: Record<string, any>) {
  const sdks = await sdksOf(module.__file__);
  const seen = new Set<object>();
  const found = [];
  for (const name of Object.keys(module).sort()) {
    const agent = module[name];
    const sdk = sdks.find(({ CompiledStateGraph }) => agent instanceof CompiledStateGraph);
    if (name.startsWith('_') || sdk === undefined || seen.has(agent)) continue;
    supported(agent);
    seen.add(agent);
    contexts.set(agent, sdk);
    found.push({ agent, entry: {
      id: `${module.__name__}.${name}`, label: name, framework: '@langchain/langgraph',
      state: 'replay', streams: ['message'], interrupts: false,
      requiredEnv: [], inputSchema: { type: 'string' },
    } });
  }
  return found;
}

/** Why an export that is asked for by its name is no graph that `find` takes. */
export function refusalOf(agent: any) {
  if (typeof agent === 'function') return 'factory';
  const kind = agent?.constructor?.name;
  if (typeof agent?.compile === 'function' && typeof agent?.addNode === 'function') return 'not_compiled';
  return kind === 'CompiledStateGraph' || kind === 'CompiledGraph' ? 'other_copy' : 'kind_mismatch';
}

// The binary snapshot preserves SDK byte arrays and undefined tuple slots.
function dictionary(value: any, map = (entry: any) => entry) {
  check(plain(value));
  const result = Object.create(null);
  for (const [key, entry] of Object.entries(value)) result[key] = map(entry);
  return result;
}

async function restore(saver: any, file: string) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: any) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const stat = await handle.stat();
    check(stat.isFile() && (stat.mode & 0o077) === 0);
    const { storage, writes } = deserialize(await handle.readFile());
    saver.storage = dictionary(storage, namespaces => dictionary(namespaces, rows => dictionary(rows)));
    saver.writes = dictionary(writes, rows => dictionary(rows));
  } finally {
    await handle.close();
  }
}

async function persist(saver: any, file: string, signal?: AbortSignal) {
  const keptWrites = new Set<string>();
  for (const [thread, namespaces] of Object.entries<any>(saver.storage)) {
    for (const [namespace, rows] of Object.entries<any>(namespaces)) {
      const ids = Object.keys(rows).sort().reverse();
      if (ids.length > 1) {
        const head = await saver.getTuple({ configurable: { thread_id: thread, checkpoint_ns: namespace, checkpoint_id: ids[0] } });
        // Delta channels and older schemas can read ancestor checkpoints or their writes.
        if (head?.checkpoint.v >= 4 && head.metadata.delta_writes_versioned !== true && !head.metadata.counters_since_delta_snapshot) {
          const [id, ...older] = ids;
          for (const old of older) delete rows[old];
          rows[id] = rows[id].slice(0, 2);
          ids.length = 1;
        }
      }
      for (const id of ids) keptWrites.add(JSON.stringify([thread, namespace, id]));
    }
  }
  for (const key of Object.keys(saver.writes)) if (!keptWrites.has(key)) delete saver.writes[key];
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialize({ storage: saver.storage, writes: saver.writes }), { flag: 'wx', mode: 0o600 });
    // Commit without yielding between the cancellation check and the rename.
    signal?.throwIfAborted();
    renameSync(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function wireValues(value: unknown) {
  return JSON.parse(JSON.stringify(value, function (key, encoded) {
    // JSON calls toJSON before the replacer; use the original object for LangChain messages.
    const original = this[key];
    if (typeof original?.toDict !== 'function') return encoded;
    const namespace = original.lc_namespace;
    if (!Array.isArray(namespace) || namespace[0] !== 'langchain_core' || !namespace.includes('messages')) return encoded;
    const { data, type } = original.toDict();
    return { ...data, type };
  }));
}

export function runNative(agent: any, input: unknown, thread_state: any, control?: { signal: AbortSignal }) {
  return run(agent, input, thread_state, control, true);
}

export async function* run(agent: any, input: unknown, thread_state: any, control?: { signal: AbortSignal }, native = false) {
  const owned = new AbortController();
  const external = native ? control?.signal : undefined;
  const signal = external ? AbortSignal.any([owned.signal, external]) : owned.signal;
  let iterator: any;
  let terminal: any;
  let saver: any;
  let file: string | undefined;
  try {
    const sdk = contexts.get(agent);
    check(sdk && plain(thread_state));
    check(thread_state.resume === null && typeof thread_state.contentLane === 'boolean');
    supported(agent);
    let graphInput: unknown;
    const options: Record<string, unknown> = { streamMode: ['messages', 'values'], signal };
    if (native) {
      if (typeof input !== 'string' && !plain(input)) {
        yield { ...failure(), message: 'LangGraph input must be an object or a string. Send a JSON object of channel values or a chat string.' };
        return;
      }
      graphInput = typeof input === 'string' ? { messages: [new sdk.HumanMessage(input)] } : input;
      options.outputKeys = agent.outputChannels;
      // The SDK ignores a lent saver when the graph explicitly disables checkpointing.
      if (typeof thread_state.threadId === 'string' && agent.checkpointer !== false) {
        saver = new sdk.MemorySaver();
        file = join(thread_state.dataDir, 'checkpoint.v1.bin');
        await restore(saver, file);
        options.configurable = { thread_id: thread_state.threadId, __pregel_checkpointer: saver };
      }
    } else {
      check(typeof input === 'string');
      check(Array.isArray(thread_state.history) && thread_state.history.every((turn: any) =>
        plain(turn) && ['user', 'assistant'].includes(turn.role) && typeof turn.content === 'string'));
      // Caller history is the sole replay source; previous and dataDir are intentionally unused.
      const messages = thread_state.history.map((turn: any) => turn.role === 'user'
        ? new sdk.HumanMessage(turn.content) : new sdk.AIMessage(turn.content));
      messages.push(new sdk.HumanMessage(input));
      graphInput = { messages };
    }
    const stream = await agent.stream(graphInput, options);
    iterator = stream[Symbol.asyncIterator]();
    let last: any = null;
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      check(Array.isArray(step.value) && step.value.length === 2);
      const [mode, value] = step.value;
      if (mode === 'values') {
        if (native) {
          if (sdk.isInterrupted(value) || plain(value) && Object.hasOwn(value, '__interrupt__')) { terminal = asked(); break; }
          last = value;
        } else {
          if (sdk.isInterrupted(value) || plain(value) && Object.hasOwn(value, '__interrupt__')) { terminal = asked(); break; }
          check(plain(value));
          check(Array.isArray(value.messages));
          last = value.messages.at(-1);
        }
      } else if (mode === 'messages') {
        check(Array.isArray(value));
        const chunk = value[0];
        if (chunk instanceof sdk.AIMessageChunk) {
          const delta = text(chunk.content, false);
          if (thread_state.contentLane && delta) yield { kind: 'message', text: delta };
        }
      } else check(false);
    }
    if (terminal !== undefined) {
      // The graph asked with interrupt(): nothing of this run is kept.
    } else if (native) {
      terminal = { kind: 'final', output: wireValues(last ?? null) };
    } else {
      check(last instanceof sdk.AIMessage || last instanceof sdk.AIMessageChunk);
      check([last.tool_calls, last.invalid_tool_calls, last.tool_call_chunks, last.additional_kwargs?.tool_calls]
        .every(calls => calls === undefined || Array.isArray(calls) && calls.length === 0));
      check(last.additional_kwargs?.function_call == null);
      const reason = last.response_metadata?.finish_reason ?? last.response_metadata?.stop_reason;
      check(reason == null || ['stop', 'end_turn', 'stop_sequence'].includes(reason));
      const output = text(last.content, true);
      check(output.length > 0);
      terminal = { kind: 'final', output };
    }
  } catch (error: any) {
    // Without a thread there is no saver, and the SDK refuses interrupt() itself.
    terminal = error?.lc_error_code === 'MISSING_CHECKPOINTER' ? asked() : runFailure(error);
  } finally {
    // Abort before closing: the native iterator may be waiting for its execution loop.
    owned.abort();
    try {
      if (iterator) check((await iterator.return()).done === true);
    } catch {
      // An early return must finish or throw, never yield from cleanup.
      if (!terminal) throw new Error('Agent execution failed');
      terminal = failure();
    }
  }
  external?.throwIfAborted();
  if (terminal.kind === 'final' && file && Object.keys(saver.storage).length > 0) {
    try { await persist(saver, file, external); }
    catch {
      external?.throwIfAborted();
      terminal = failure();
    }
  }
  yield terminal;
}
