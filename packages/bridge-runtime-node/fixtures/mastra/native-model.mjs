import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve the real installed package through the PROJECT, then select its ESM export.
// require('@mastra/core/agent') selects a different constructor and is not used.
export async function sdk(project) {
  const require = createRequire(join(project, 'package.json'));
  const file = require.resolve('@mastra/core/package.json');
  assert.equal(await realpath(file), await realpath(join(project, 'node_modules/@mastra/core/package.json')));
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(manifest.version, '1.83.0', 'SETUP_ERROR: wrong Mastra version');
  const load = key => import(pathToFileURL(resolve(dirname(file), manifest.exports[key].import.default)).href);
  return { ...(await load('./agent')), ...(await load('./test-utils/llm-mock')), packageFile: file };
}

export const finish = (reason = 'stop') => ({ type: 'finish', finishReason: reason,
  usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } });
export const textChunks = text => [
  { type: 'text-start', id: 'proof-text' },
  { type: 'text-delta', id: 'proof-text', delta: text.slice(0, 5) },
  { type: 'text-delta', id: 'proof-text', delta: text.slice(5) },
  { type: 'text-end', id: 'proof-text' },
];
export function promptText(prompt) {
  return (prompt ?? []).filter(message => ['user', 'assistant'].includes(message.role))
    .map(message => typeof message.content === 'string' ? message.content :
      message.content.filter(part => part.type === 'text').map(part => part.text).join('')).join('\n');
}
export function toolResults(prompt) {
  return (prompt ?? []).flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(part => part.type === 'tool-result');
}
function unwrap(value) {
  if (value?.type === 'json') return value.value;
  if (value?.type === 'text') { try { return JSON.parse(value.value); } catch { return null; } }
  return value;
}

// Only a provider MODEL is simulated. Native Agent.stream, tool selection/execution,
// SDK transformations, step iteration and fullStream are untouched.
export function scriptedModel(createMockModel, {
  mode = 'text', text = 'Native model output.', observe = () => {}, gate,
  onProviderCancel = () => {},
} = {}) {
  const model = createMockModel({ version: 'v2', mockText: text });
  let calls = 0;
  model.doStream = async options => {
    calls++;
    assert.ok(calls <= 4, 'Model loop exceeded fixture bound');
    const results = toolResults(options.prompt);
    let chunks;
    let genuineToolResult = false;
    if (mode === 'tool' && results.length === 0) {
      assert.ok(options.tools?.some(tool => tool.name === 'weatherTool'), 'Native prompt lacks upstream tool');
      chunks = [
        { type: 'reasoning-start', id: 'proof-reasoning' },
        { type: 'reasoning-delta', id: 'proof-reasoning', delta: 'PRIVATE_REASONING_SENTINEL' },
        { type: 'reasoning-end', id: 'proof-reasoning' },
        { type: 'tool-call', toolCallId: 'proof-weather-call', toolName: 'weatherTool',
          input: JSON.stringify({ location: 'PRIVATE_LOCATION_SENTINEL' }) },
        finish('tool-calls'),
      ];
    } else {
      if (mode === 'tool') {
        const result = results.find(part => part.toolCallId === 'proof-weather-call');
        const output = unwrap(result?.output ?? result?.result);
        assert.ok(output?.temperatureCelsius === 21 && output?.conditions === 'sunny'
          && output?.location === 'PRIVATE_LOCATION_SENTINEL', 'Genuine upstream weather result was not observed');
        genuineToolResult = true;
      }
      chunks = textChunks(text);
      if (mode === 'error') chunks.push({ type: 'error', error: new Error('PRIVATE_PROVIDER_ERROR_SENTINEL') });
      else if (mode !== 'no-finish') chunks.push(finish(mode === 'finish-error' ? 'error' : 'stop'));
    }
    observe({ prompt: options.prompt, genuineToolResult, call: calls });
    chunks.unshift({ type: 'stream-start', warnings: [] });
    let index = 0;
    return { warnings: [], stream: new ReadableStream({
      async pull(controller) {
        if (index >= chunks.length) { controller.close(); return; }
        const chunk = chunks[index++];
        if (gate && chunk.type === 'finish') await gate;
        controller.enqueue(chunk);
      },
      cancel() { onProviderCancel(); },
    }) };
  };
  model.doGenerate = async () => { throw new Error('Unexpected non-streaming provider invocation'); };
  return model;
}
