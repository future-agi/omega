import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { missingKey, runFailure } from '../load-failure.mjs';

export const ADAPTER_ID = 'mastra';
export const IMPORT_ROOTS = ['@mastra/core'];
export const ANY_PROVIDER = true;

export async function find(module: Record<string, unknown>) {
  const require = createRequire(module.__file__ as string);
  let packageFile: string;
  try { packageFile = require.resolve('@mastra/core/package.json'); }
  catch (error) {
    if ((error as { code?: string }).code === 'MODULE_NOT_FOUND') return [];
    throw error;
  }
  const manifest = JSON.parse(await readFile(packageFile, 'utf8'));
  const load = async (target: unknown) => {
    if (typeof target !== 'string' || !target.startsWith('./')) throw new TypeError('Unsupported Mastra ESM export');
    const { Agent } = await import(pathToFileURL(resolve(dirname(packageFile), target)).href);
    if (typeof Agent !== 'function') throw new TypeError('Missing native Mastra Agent');
    return Agent;
  };
  const Agent = await load(manifest.exports?.['./agent']?.import?.default);
  // A CommonJS project holds the package's other copy, with a class of its own.
  const common = manifest.exports?.['./agent']?.require?.default;
  const other = Object.keys(module).some(name => {
    const value = module[name] as { generate?: unknown; stream?: unknown } | null;
    return !name.startsWith('_') && value !== null && typeof value === 'object' && !(value instanceof Agent)
      && typeof value.generate === 'function' && typeof value.stream === 'function';
  });
  const classes = other && typeof common === 'string' ? [Agent, await load(common)] : [Agent];
  const seen = new Set<unknown>();
  const found = [];
  for (const name of Object.keys(module).sort()) {
    const agent = module[name];
    if (name.startsWith('_') || seen.has(agent) || !classes.some(native => agent instanceof native)) continue;
    seen.add(agent);
    const lacks = missingKey((agent as { model?: unknown }).model);
    found.push({ agent, entry: { id: `${module.__name__}.${name}`, label: name,
      framework: '@mastra/core', state: 'replay', streams: ['message', 'update'],
      interrupts: false, requiredEnv: [], ...(lacks === undefined ? {} : { missingEnv: [lacks] }) } });
  }
  return found;
}

type ThreadState = {
  entryId: string; resume: unknown; contentLane: boolean;
  history: readonly { role: string; content: unknown }[];
};
type Chunk = { type: string; payload?: {
  text?: unknown; toolName?: unknown; toolCallId?: unknown; stepResult?: { reason?: unknown };
} };
type NativeOutput = { fullStream: ReadableStream<Chunk>; text: Promise<string>; status: string };
type NativeAgent = {
  stream(messages: { role: string; content: string }[], options: { abortSignal: AbortSignal }): Promise<NativeOutput>;
};
// Bound native work even when a consumer stalls or the model never finishes.
const RUN_DEADLINE_MS = 300_000;
const failures = new Set(['error', 'abort', 'tripwire', 'tool-call-approval', 'tool-call-suspended']);
const updates = new Set(['start', 'step-start', 'step-finish', 'tool-call', 'tool-result', 'tool-error']);
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string') throw new TypeError('Mastra input must be JSON');
  return encoded;
}

export async function* run(agent: unknown, input: unknown, threadState: ThreadState) {
  try { yield* execute(agent, input, threadState); } catch (error) { yield runFailure(error); }
}
async function* execute(agent: unknown, input: unknown, threadState: ThreadState) {
  if (threadState.resume !== null) throw new Error('Mastra resume is unsupported');
  const messages = [...threadState.history.map(turn => ({ role: turn.role, content: text(turn.content) })),
    { role: 'user', content: text(input) }];
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), RUN_DEADLINE_MS);
  let reader: ReadableStreamDefaultReader<Chunk> | undefined;
  let finalText: string;
  try {
    const output = await (agent as NativeAgent).stream(messages, { abortSignal: controller.signal });
    const resultText = output.text;
    void resultText.catch(() => {});
    reader = output.fullStream.getReader();
    let finished = false;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      if (failures.has(chunk.type)) throw (chunk.payload as { error?: unknown } | undefined)?.error ?? new Error('Mastra execution did not complete');
      if (chunk.type === 'finish') {
        const reason = chunk.payload?.stepResult?.reason;
        if (reason !== 'stop' && reason !== 'length') throw new Error('Mastra completion was unsuccessful');
        finished = true;
      } else if (chunk.type === 'text-delta' && threadState.contentLane) {
        if (typeof chunk.payload?.text !== 'string') throw new TypeError('Invalid Mastra text delta');
        yield { kind: 'message', text: chunk.payload.text };
      } else if (updates.has(chunk.type)) {
        const data: Record<string, string> = { type: chunk.type };
        for (const key of ['toolName', 'toolCallId'] as const) {
          if (typeof chunk.payload?.[key] === 'string') data[key] = chunk.payload[key];
        }
        yield { kind: 'update', node: threadState.entryId, data };
      }
    }
    if (!finished || output.status !== 'success') throw new Error('Mastra stream did not finish successfully');
    finalText = await resultText;
    if (typeof finalText !== 'string') throw new TypeError('Invalid Mastra final text');
  } finally {
    clearTimeout(deadline);
    // Abort native work before detaching the reader, including early consumer return.
    controller.abort();
    if (reader) {
      try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
  }
  yield { kind: 'final', output: finalText };
}
