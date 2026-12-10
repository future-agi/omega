// Only provider/model I/O is replaced. No SDK, agent, tool or Math.random patching.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';

const modelId = 'anthropic/claude-sonnet-5.5';
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
export const messageText = message => typeof message.content === 'string' ? message.content
  : message.content.filter(part => part.type === 'text').map(part => part.text).join('');
const finish = reason => ({ type: 'finish', usage, finishReason: { unified: reason, raw: reason } });
const send = event => { if (process.connected) process.send({ channel: 'p58-model', ...event }); };
// A FIFO observation barrier only; diagnostics never become model input.
if (process.connected) process.on('message', message => {
  if (message?.channel === 'p58-flush') send({ kind: 'flush', id: message.id });
});

function ipcGate(id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('P58 model gate timeout')); }, 5000);
    const listener = message => {
      if (message?.channel === 'p58-release' && message.id === id) { cleanup(); resolve(); }
    };
    function cleanup() { clearTimeout(timer); process.off('message', listener); }
    process.on('message', listener);
  });
}

export function installModel({ observe = send, gate = ipcGate } = {}) {
  const model = new MockLanguageModelV4({
    modelId,
    doGenerate: async () => { throw new Error('P58 requires native streaming'); },
    doStream: async ({ prompt }) => {
      // Decisions depend ONLY on this native call's prompt, never recorded observations.
      const userIndex = prompt.findLastIndex(message => message.role === 'user');
      assert.ok(userIndex >= 0);
      const current = messageText(prompt[userIndex]);
      const earlier = prompt.slice(0, userIndex);
      const results = prompt.slice(userIndex + 1).flatMap(message => Array.isArray(message.content)
        ? message.content.filter(part => part.type === 'tool-result') : []);
      const weather = results.find(part => part.toolName === 'weather');
      const conversion = results.find(part => part.toolName === 'convertFahrenheitToCelsius');
      observe({ kind: 'prompt', current, prompt,
        argv: process.argv, cwd: process.cwd(),
        controlNames: Object.keys(process.env).filter(name => /^(FI_|OMEGA_|PYTHON|NODE_)/i.test(name)) });
      const failMode = current === 'P58:error' || current === 'P58:abort';
      const invalid = current === 'P58:invalid-tool';
      let call, answer;
      if (!failMode && !weather) {
        call = { type: 'tool-call', toolCallId: 'weather-call', toolName: 'weather',
          input: JSON.stringify({ location: invalid ? 17 : 'San Francisco' }) };
      } else if (!failMode && invalid) {
        assert.ok(weather.output.type.startsWith('error-'), 'Native tool validation must reject numeric location');
        answer = 'P58 validation rejected';
      } else if (!failMode && !conversion) {
        assert.equal(weather.output.type, 'json');
        const actual = weather.output.value;
        assert.equal(actual.location, 'San Francisco');
        assert.ok(Number.isInteger(actual.temperature) && actual.temperature >= 62 && actual.temperature <= 82);
        // Feed the actual unmodified weather result to the actual conversion tool.
        call = { type: 'tool-call', toolCallId: 'conversion-call', toolName: 'convertFahrenheitToCelsius',
          input: JSON.stringify({ temperature: actual.temperature }) };
      } else if (!failMode) {
        assert.equal(conversion.output.type, 'json');
        const fahrenheit = weather.output.value.temperature;
        const celsius = conversion.output.value.celsius;
        assert.equal(celsius, Math.round((fahrenheit - 32) * (5 / 9)));
        const remembered = earlier.filter(message => message.role === 'user')
          .map(messageText).join('\n').match(/remember:([A-Za-z0-9-]+)/)?.[1] ?? 'none';
        answer = `P58 weather ${fahrenheit}F ${celsius}C; recall=${remembered}; current=${current}`;
        observe({ kind: 'actual-tools', current, fahrenheit, celsius });
      }
      return { stream: new ReadableStream({
        async start(controller) {
          try {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            if (call) {
              controller.enqueue(call);
              const interrupted = call.toolName === 'weather'
                ? current.match(/^P58:step-(length|content-filter|error)$/)?.[1] : undefined;
              controller.enqueue(finish(interrupted ?? 'tool-calls'));
              controller.close();
              return;
            }
            const id = 'answer';
            const gateId = current.match(/^P58:gate:([A-Za-z0-9-]+)$/)?.[1];
            // Register the listener before producing the chunk; no early-release race.
            const released = gateId ? gate(gateId) : null;
            if (current === 'P58:reasoning-file') controller.enqueue({ type: 'reasoning-file',
              mediaType: 'application/octet-stream', data: { type: 'data', data: new Uint8Array([1, 2, 3]) } });
            controller.enqueue({ type: 'text-start', id });
            controller.enqueue({ type: 'text-delta', id, delta: failMode ? 'P58 partial' : answer.slice(0, 4) });
            if (failMode) {
              await delay(5);
              const error = new Error('p58-private-provider-detail');
              if (current === 'P58:abort') error.name = 'AbortError';
              observe({ kind: 'provider-failure', current, name: error.name });
              controller.error(error); // Real ReadableStream failure through the native SDK.
              return;
            }
            if (released) await released;
            controller.enqueue({ type: 'text-delta', id, delta: answer.slice(4) });
            controller.enqueue({ type: 'text-end', id });
            observe({ kind: 'model-terminal', current, text: answer });
            controller.enqueue(finish('stop'));
            controller.close();
          } catch (error) { controller.error(error); }
        },
      }) };
    },
  });
  globalThis.AI_SDK_DEFAULT_PROVIDER = new MockProviderV4({ languageModels: { [modelId]: model } });
  return model;
}

installModel();
