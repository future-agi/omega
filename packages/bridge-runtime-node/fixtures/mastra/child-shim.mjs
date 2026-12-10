import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Load the guard before ANY optional SDK/project import.
await import('./loopback-guard.mjs');
const runtime = process.env.MASTRA_PROOF_RUNTIME;
const project = process.env.MASTRA_PROOF_PROJECT;
const observations = process.env.MASTRA_PROOF_OBSERVATIONS;
const childId = process.env.MASTRA_PROOF_CHILD_ID;
if (!runtime || !project || !observations || !childId) throw new Error('SETUP_ERROR: child paths missing');

// The proof imports the definition to assert identity before discovery. Hide the
// bridge controls during that import, then let the REAL runtime capture/strip them.
const hidden = new Map();
for (const name of Object.keys(process.env)) {
  if (/^(FI_|OMEGA_|PYTHON|NODE_)/i.test(name)) { hidden.set(name, process.env[name]); delete process.env[name]; }
}
const { sdk, scriptedModel, promptText } = await import('./native-model.mjs');
const { Agent, createMockModel } = await sdk(project);
const original = Agent.prototype.stream;
const outputText = 'NATIVE_WEATHER_OUTPUT: sunny, 21 C.';
let invocation = 0;
Agent.prototype.stream = function (messages, options) {
  const callId = ++invocation;
  const model = scriptedModel(createMockModel, { mode: 'tool', text: outputText, observe(event) {
    const text = promptText(event.prompt);
    appendFileSync(observations, JSON.stringify({ childId, callId, modelCall: event.call,
      genuineToolResult: event.genuineToolResult,
      firstInput: text.includes('FIRST_TURN_MARKER'),
      firstOutput: text.includes(outputText),
      secondInput: text.includes('SECOND_TURN_MARKER'),
      restartInput: text.includes('RESTART_TURN_MARKER'),
      freshInput: text.includes('FRESH_TURN_MARKER'),
      assistantOutput: event.prompt.some(message => message.role === 'assistant'
        && promptText([message]).includes(outputText)),
    }) + '\n', { mode: 0o600 });
  } });
  // Only the model is substituted. Preserve the native method, messages, options,
  // tools, all SDK loops, stream transformation and completion lifecycle.
  return original.call(this, messages, { ...options, model });
};
const { weatherAgent } = await import(pathToFileURL(join(project, 'src/mastra/agents/weather-agent.ts')).href);
if (!(weatherAgent instanceof Agent)) throw new Error('SETUP_ERROR: project ESM identity mismatch');
for (const [name, value] of hidden) process.env[name] = value;
hidden.clear();
const file = join(runtime, 'src/runtime.mjs');
process.argv = [process.execPath, file]; // NO explicit callable target: actual discovery mode.
await import(pathToFileURL(file).href);
