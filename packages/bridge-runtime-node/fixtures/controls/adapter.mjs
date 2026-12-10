import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, symlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay, setImmediate as checkpoint } from 'node:timers/promises';

export const ADAPTER_ID = 'controls-synthetic';
export const IMPORT_ROOTS = ['@bridge-fixture/native'];
export function find(module) {
  return Object.keys(module).filter(name => !name.startsWith('_')).map(name => ({
    agent: module[name],
    entry: { id: `${module.__name__}.${name}`, label: name, framework: 'synthetic-controls',
      state: 'native', streams: ['message', 'custom'], interrupts: true, requiredEnv: [] },
  }));
}
const mark = (file, value = 'yes') => { if (file) writeFileSync(file, value, { mode: 0o600 }); };
async function gate(file) {
  while (file && !existsSync(file)) await delay(10);
}
export async function* run(agent, input, state, control) {
  if (!Object.isFrozen(control) || Object.keys(control).join() !== 'signal' || !(control.signal instanceof AbortSignal)) throw new Error('fixture-private-detail: control');
  const signal = control.signal;
  const mutable = { value: 'before' };
  let aborts = 0;
  signal.addEventListener('abort', () => { aborts++; mark(input.aborts, String(aborts)); }, { once: false });
  mark(input.started);
  try {
    yield { kind: 'custom', name: 'ready', data: { state, input, frozen: Object.isFrozen(control) } };
    if (input.mode === 'wait') await delay(60000, undefined, { signal });
    if (input.mode === 'checkpoint') {
      while (!signal.aborted) {
        let sum = 0;
        for (let i = 0; i < 10000; i++) sum += i;
        await checkpoint();
      }
      signal.throwIfAborted();
    }
    if (input.mode === 'flood') {
      for (let i = 0; i < 256; i++) {
        signal.throwIfAborted();
        yield { kind: 'message', text: 'x'.repeat(1024 * 1024) };
      }
    }
    await gate(input.release);
    if (input.mode === 'reason') throw signal.reason;
    if (input.mode === 'cause') throw Object.assign(new Error('fixture-private-detail', { cause: signal.reason }), { name: 'AbortError' });
    if (input.mode === 'name-only') throw new DOMException('fixture-private-detail', 'AbortError');
    if (input.mode === 'other-fault') throw new Error('fixture-private-detail');
    if (input.mode === 'invalid') { yield { kind: 'message', text: 17 }; return; }
    if (input.mode === 'error') { yield { kind: 'error', message: 'Synthetic error', code: 'synthetic' }; return; }
    if (input.mode === 'missing') return;
    if (input.mode === 'interrupt') { yield { kind: 'interrupt', value: { continue: true } }; return; }
    if (input.mode === 'content') yield { kind: 'message', text: 'after-cancel' };
    yield { kind: 'final', output: input.mode === 'snapshot' ? mutable : { input, state }, save: { committed: true } };
    mark(input.trailing, 'must-not-pull');
    yield { kind: 'message', text: 'must-not-pull' };
  } finally {
    mark(input.closing);
    await gate(input.cleanupRelease);
    mutable.value = 1n;
    if (input.cleanup === 'yield') yield { kind: 'message', text: 'unfinished-cleanup' };
    mark(input.closed);
    if (input.cleanup === 'throw') throw new Error('fixture-private-detail: cleanup');
  }
}
