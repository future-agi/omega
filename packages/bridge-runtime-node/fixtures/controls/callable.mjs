import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay, setImmediate as checkpoint } from 'node:timers/promises';

export async function invoke(body, control) {
  const { input } = body;
  if (!Object.isFrozen(control) || Object.keys(control).join() !== 'signal') throw new Error('fixture-private-detail');
  const { signal } = control;
  writeFileSync(input.started, 'started');
  try {
    if (input.mode === 'wait') await delay(60000, undefined, { signal });
    if (input.mode === 'checkpoint') {
      while (!signal.aborted) {
        for (let i = 0; i < 10000; i++) Math.sqrt(i);
        await checkpoint();
      }
      signal.throwIfAborted();
    }
    if (input.mode === 'blocking') {
      const end = Date.now() + 350;
      while (Date.now() < end) Math.sqrt(Date.now());
    }
    while (input.release && !existsSync(input.release)) await delay(10);
    return body;
  } finally {
    writeFileSync(input.closed, 'closed');
  }
}
