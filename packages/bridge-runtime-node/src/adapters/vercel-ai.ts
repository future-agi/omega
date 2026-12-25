import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { ReadableStream, ReadableStreamDefaultReader } from 'node:stream/web';
import { pathToFileURL } from 'node:url';
import { missingKey, runFailure } from '../load-failure.mjs';

export const ADAPTER_ID = 'vercel-ai';
export const IMPORT_ROOTS = ['ai'];
export const ANY_PROVIDER = true;

type Module = Readonly<Record<string, unknown> & { __file__: string; __name__: string }>;
type Message = { role: 'user' | 'assistant'; content: string };
type Part = {
  type: string; text?: unknown; finishReason?: unknown; invalid?: boolean;
  toolCallId?: unknown; preliminary?: boolean;
};
type NativeAgent = {
  stream(options: { messages: Message[]; abortSignal: AbortSignal }): PromiseLike<{
    fullStream: ReadableStream<Part>; text: PromiseLike<string>;
  }>;
};
type State = Readonly<{ history: readonly unknown[]; resume: unknown; contentLane: boolean }>;
type Terminal = { kind: 'final'; output: string } | { kind: 'error'; message: string; code: string };
const failure = (error?: unknown): Terminal => runFailure(error);

type AgentClass = abstract new (...given: never[]) => unknown;
const looksLikeAgent = (value: unknown): boolean => value !== null && typeof value === 'object'
  && ['generate', 'stream'].every(name => typeof (value as Record<string, unknown>)[name] === 'function');
/**
 * The agent classes of the project's SDK: ToolLoopAgent, in version 5 Experimental_Agent. Versions 5 and 6 hold one copy for `import` and one
 * for `require`, each with classes of its own, and an agent belongs to the copy that the project loaded. The copy for `import` comes first.
 */
async function* agentClasses(file: string): AsyncGenerator<AgentClass> {
  const require = createRequire(file), packageFile = require.resolve('ai/package.json');
  const main = JSON.parse(await readFile(packageFile, 'utf8')).exports?.['.'];
  const targets = [main?.import, main?.default, main?.require].map(target => target?.default ?? target).filter(target => typeof target === 'string');
  for (const copy of new Set([...targets.map(target => resolve(dirname(packageFile), target)), require.resolve('ai')])) {
    const sdk = await import(pathToFileURL(copy).href);
    for (const name of ['ToolLoopAgent', 'Experimental_Agent']) if (typeof sdk[name] === 'function') yield sdk[name];
  }
}

// Optional SDK loading happens only during discovery, using the project's package identity.
export async function find(module: Module) {
  // A copy is loaded only while an export with an agent's methods is still without its class.
  const open = new Set(Object.keys(module).filter(name => !name.startsWith('_')).map(name => module[name]).filter(looksLikeAgent));
  const native = new Set<unknown>();
  if (open.size > 0) for await (const Agent of agentClasses(module.__file__)) {
    for (const agent of open) if (agent instanceof Agent) { native.add(agent); open.delete(agent); }
    if (open.size === 0) break;
  }
  const seen = new Set<unknown>();
  const found = [];
  for (const name of Object.keys(module).sort()) {
    const agent = module[name];
    if (name.startsWith('_') || !native.has(agent) || seen.has(agent)) continue;
    seen.add(agent);
    const settings = agent as { settings?: { model?: unknown }; _settings?: { model?: unknown } };
    const lacks = missingKey(settings.settings?.model ?? settings._settings?.model);
    found.push({ agent, entry: {
      id: `${module.__name__}.${name}`, label: name, framework: 'ai',
      state: 'replay', streams: ['message'], interrupts: false,
      // Provider configuration is unknown, not inferred from the SDK or environment.
      requiredEnv: [], inputSchema: { type: 'string' },
      ...(lacks === undefined ? {} : { missingEnv: [lacks] }),
    } });
  }
  return found;
}

export async function* run(agent: NativeAgent, input: unknown, state: State) {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Part> | undefined;
  let terminal: Terminal | undefined;
  try {
    if (typeof input !== 'string' || !Array.isArray(state.history) || state.resume != null
      || typeof state.contentLane !== 'boolean') throw new Error('Unsupported input');
    // Copy only supported messages; never inspect previous or mutate caller-owned state.
    const messages: Message[] = state.history.map((turn: unknown) => {
      if (turn === null || typeof turn !== 'object') throw new Error('Unsupported history');
      const { role, content } = turn as { role?: unknown; content?: unknown };
      if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
        throw new Error('Unsupported history');
      }
      return { role, content };
    });
    messages.push({ role: 'user', content: input });
    const result = await agent.stream({ messages, abortSignal: controller.signal });
    reader = result.fullStream.getReader();
    // Observe rejection immediately. This native getter also drains the SDK's replay branch.
    const outputPromise = Promise.resolve(result.text).then(
      text => ({ ok: true as const, text }), () => ({ ok: false as const }),
    );
    let finished = false;
    const pendingTools = new Set<string>();
    for (;;) {
      const { done, value: part } = await reader.read();
      if (done) break;
      if (finished) throw new Error('Unexpected trailing output');
      switch (part.type) {
        case 'text-delta':
          if (typeof part.text !== 'string') throw new Error('Invalid text');
          if (state.contentLane) yield { kind: 'message', text: part.text };
          break;
        case 'error':
          throw (part as { error?: unknown }).error ?? new Error('The model gave an error without a reason');
        case 'abort':
        case 'tool-error':
        case 'tool-output-denied':
        case 'tool-approval-request':
        case 'tool-approval-response':
        case 'file':
        case 'reasoning-file':
        case 'custom':
          throw new Error('Unsupported or failed execution');
        case 'tool-call':
          if (part.invalid || typeof part.toolCallId !== 'string' || !part.toolCallId
            || pendingTools.has(part.toolCallId)) throw new Error('Invalid tool call');
          pendingTools.add(part.toolCallId);
          break;
        case 'tool-result':
          if (typeof part.toolCallId !== 'string' || !pendingTools.has(part.toolCallId)) {
            throw new Error('Invalid tool result');
          }
          if (!part.preliminary) pendingTools.delete(part.toolCallId);
          break;
        case 'finish-step':
          if (part.finishReason !== 'stop' && part.finishReason !== 'tool-calls') throw new Error('Incomplete step');
          break;
        case 'finish':
          // Paused tools, truncation, filtering and unknown finishes are not successful text runs.
          if (part.finishReason !== 'stop' || pendingTools.size) throw new Error('Incomplete execution');
          finished = true;
      }
    }
    if (!finished) throw new Error('Missing finish');
    // Never wait for final text after an interrupted or failed stream.
    const output = await outputPromise;
    if (!output.ok || typeof output.text !== 'string' || output.text.length === 0) {
      throw new Error('Invalid final text');
    }
    terminal = { kind: 'final', output: output.text };
  } catch (error) {
    terminal = failure(error);
  } finally {
    try {
      controller.abort();
      if (reader) {
        try { await reader.cancel(); } finally { reader.releaseLock(); }
      }
    } catch {
      // Early return must finish (or reject), never yield from cleanup.
      if (!terminal) throw new Error('Agent execution failed');
      terminal = failure();
    }
  }
  // Cleanup precedes the sole terminal; runtime.return() therefore completes immediately.
  if (terminal) yield terminal;
}
