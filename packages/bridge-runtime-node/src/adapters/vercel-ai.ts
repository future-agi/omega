import { createRequire } from 'node:module';
import type { ReadableStream, ReadableStreamDefaultReader } from 'node:stream/web';
import { pathToFileURL } from 'node:url';

export const ADAPTER_ID = 'vercel-ai';
export const IMPORT_ROOTS = ['ai'];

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
const failure = (): Terminal => ({ kind: 'error', message: 'Agent execution failed', code: 'adapter_failed' });

// Optional SDK loading happens only during discovery, using the project's package identity.
export async function find(module: Module) {
  const { ToolLoopAgent } = await import(pathToFileURL(createRequire(module.__file__).resolve('ai')).href);
  const seen = new Set<unknown>();
  const found = [];
  for (const name of Object.keys(module).sort()) {
    const agent = module[name];
    if (name.startsWith('_') || !(agent instanceof ToolLoopAgent) || seen.has(agent)) continue;
    seen.add(agent);
    found.push({ agent, entry: {
      id: `${module.__name__}.${name}`, label: name, framework: 'ai',
      state: 'replay', streams: ['message'], interrupts: false,
      // Provider configuration is unknown, not inferred from the SDK or environment.
      requiredEnv: [], inputSchema: { type: 'string' },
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
  } catch {
    terminal = failure();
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
