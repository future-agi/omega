import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const ADAPTER_ID = 'synthetic-native';
export const IMPORT_ROOTS = ['@bridge-fixture/native'];

// Loading metadata does not import the optional project package.
export async function find(module) {
  if (!Object.isFrozen(module)) throw new Error('fixture-private-detail: mutable namespace');
  const { NativeAgent } = await import(pathToFileURL(createRequire(module.__file__).resolve(IMPORT_ROOTS[0])).href);
  const seen = new Set();
  const found = [];
  for (const name of Object.keys(module).sort()) {
    if (name.startsWith('_') || !(module[name] instanceof NativeAgent) || seen.has(module[name])) continue;
    seen.add(module[name]);
    found.push({ agent: module[name], entry: {
      id: `${module.__name__}.${name}`, label: name, framework: IMPORT_ROOTS[0],
      state: 'replay', streams: ['message', 'update', 'custom'], interrupts: true,
      requiredEnv: [], optionalEnv: ['OPTIONAL_MODEL_NAME'],
    } });
  }
  return found;
}

export async function* run(agent, input, state) {
  let pulledAfterTerminal = false;
  const mutable = { value: 'before' };
  try {
    if (['mutate-bigint', 'mutate-infinity'].includes(input?.mode)) { yield { kind: 'final', output: mutable }; return; }
    if (input?.mode === 'throw') throw new Error('fixture-private-detail');
    if (input?.mode === 'invalid') { yield { kind: 'message', text: 7 }; return; }
    if (input?.mode === 'nonfinite') { yield { kind: 'final', output: Infinity }; return; }
    if (input?.mode === 'missing') { yield { kind: 'update', node: 'agent', data: null }; return; }
    yield { kind: 'message', text: 'chunk-one' };
    if (input?.mode === 'gated') {
      const until = Date.now() + 5000;
      while (!existsSync(input.releasePath) && Date.now() < until) await delay(10);
      if (!existsSync(input.releasePath)) throw new Error('fixture-private-detail: gate timeout');
    }
    yield { kind: 'update', node: 'agent', data: { input, state } };
    yield { kind: 'custom', name: 'synthetic', data: [null, true, 3] };
    if (input?.mode === 'interrupt') yield { kind: 'interrupt', value: { prompt: 'continue' } };
    else if (input?.mode === 'error') yield { kind: 'error', message: 'Synthetic adapter error', code: 'synthetic_error' };
    else yield { kind: 'final', output: { input, state }, save: { saved: true } };
    pulledAfterTerminal = true;
    yield { kind: 'message', text: 'must-not-be-pulled' };
  } finally {
    if (input?.mode === 'mutate-bigint') mutable.value = 1n;
    if (input?.mode === 'mutate-infinity') mutable.value = Infinity;
    if (input?.mode === 'cleanup-yield') yield { kind: 'message', text: 'cleanup-not-finished' };
    writeFileSync(join(state.dataDir, 'lifecycle.json'), JSON.stringify({ closed: true, pulledAfterTerminal }));
    if (input?.mode === 'cleanup-throw') throw new Error('fixture-private-detail: cleanup');
  }
}
