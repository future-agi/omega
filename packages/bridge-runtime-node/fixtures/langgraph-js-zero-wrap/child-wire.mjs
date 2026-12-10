import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export function modelEnvironment(url, home) {
  return {
    HOME: home, TMPDIR: home, LANG: 'C.UTF-8',
    ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'fixture-only-' + randomUUID(),
    LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false',
  };
}
export async function startChild({ runtime, project, data, home, modelUrl, evidence }) {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const token = 'fixture-bridge-' + randomUUID();
  const observation = { positionalTarget: false, nodeArguments: 1, stdoutBytes: 0, stderrBytes: 0, stopped: false };
  evidence.push(observation);
  const child = spawn(process.execPath, [runtime], {
    cwd: project,
    env: { ...modelEnvironment(modelUrl, home), OMEGA_BRIDGE_PROTOCOL: 'omega-bridge/1',
      OMEGA_BRIDGE_PORT: String(port), OMEGA_BRIDGE_TOKEN: token, OMEGA_BRIDGE_DATA: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let spawnFailed = false;
  child.on('error', () => { spawnFailed = true; });
  child.stdout.on('data', chunk => { observation.stdoutBytes += chunk.length; });
  child.stderr.on('data', chunk => { observation.stderrBytes += chunk.length; });
  let closed = false;
  const exit = new Promise(resolve => child.once('close', (code, signal) => {
    closed = true; observation.exitCode = code; observation.signal = signal; resolve();
  }));
  const request = (route, options = {}) => fetch(`http://127.0.0.1:${port}/omega-bridge/v1${route}`, {
    ...options, headers: { authorization: 'Bearer ' + token, ...options.headers },
    signal: options.signal ?? AbortSignal.timeout(15000),
  });
  const stop = async () => {
    if (!closed) {
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
      await exit;
      clearTimeout(killTimer);
    }
    observation.stopped = true;
  };
  try {
    let ready = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      assert.ok(!spawnFailed && !closed, 'Runtime child must start');
      try {
        const response = await request('/health', { signal: AbortSignal.timeout(500) });
        if (response.status === 200) { assert.deepEqual(await response.json(), { ready: true }); ready = true; break; }
      } catch {}
      await delay(50);
    }
    assert.ok(ready, 'Runtime health deadline');
    const unauthorized = await request('/health', { headers: { authorization: 'Bearer fixture-wrong-token' } });
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();
    return { request, stop, async describe() { const response = await request('/describe'); assert.equal(response.status, 200); return response.json(); } };
  } catch (error) { await stop(); throw error; }
}

export async function requireEntry(child) {
  const description = await child.describe();
  assert.equal(description.protocol, 'omega-bridge/1');
  assert.equal(description.agent.language, 'node');
  assert.deepEqual(description.entries.map(entry => entry.id), ['agent.agent'], 'Native adapter must discover the exported graph');
  const entry = description.entries[0];
  assert.equal(entry.state, 'replay');
  assert.equal(entry.interrupts, false);
  assert.ok(entry.streams.includes('message'));
  assert.ok(!Object.hasOwn(entry, 'loadError'));
  return entry;
}
export async function runWire(child, { input, history = [], threadId = 'thread-a', previous = null, contentLane = true }, onFrame = () => {}) {
  const response = await child.request('/runs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: randomUUID(), entryId: 'agent.agent', threadId, input, previous, history,
      resume: null, traceparent: '', contentLane }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const frames = [];
  let pending = '';
  const decoder = new TextDecoder();
  const consume = block => {
    const lines = block.split('\n');
    const event = lines.find(line => line.startsWith('event: '))?.slice(7);
    const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
    assert.ok(event && data);
    const payload = JSON.parse(data);
    assert.ok(!Object.hasOwn(payload, 'kind'));
    const frame = { event, payload };
    assert.ok(!frames.some(item => ['final', 'error', 'interrupt'].includes(item.event)), 'No frames after terminal');
    frames.push(frame);
    onFrame(frame);
  };
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = pending.indexOf('\n\n')) >= 0) { consume(pending.slice(0, end)); pending = pending.slice(end + 2); }
  }
  pending += decoder.decode();
  assert.equal(pending, '');
  assert.equal(frames.filter(frame => ['final', 'error', 'interrupt'].includes(frame.event)).length, 1);
  return frames;
}
export function finalText(frames, expected, contentLane = true) {
  assert.equal(frames.at(-1).event, 'final');
  assert.deepEqual(frames.at(-1).payload, { output: expected });
  assert.ok(frames.every(frame => frame.event === 'message' || frame.event === 'final'), 'No transcript side channel through update/custom');
  const messages = frames.filter(frame => frame.event === 'message');
  for (const frame of messages) assert.deepEqual(Object.keys(frame.payload), ['text']);
  if (contentLane) assert.equal(messages.map(frame => frame.payload.text).join(''), expected, 'Text deltas exactly once; no input/tool/state echo');
  else assert.equal(messages.length, 0);
  return frames.at(-1).payload.output;
}
