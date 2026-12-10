// Memory in agents, live: the trip assistant on a real model. No history is passed between the two
// runs; the second answer can name the time only because the runtime stored the first turn in the
// session's memory and recalled it into the second run's prompt.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/memory/in-agents/trip-assistant.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { mirrorGaps } from "../../_shared/mirror.ts";

const live = liveModel();

test("a real model answers the second question from the memory the first run stored", { skip: live.skip }, async () => {
  const tripAssistant = agent({
    name: "Trip assistant",
    instructions: "Confirm travel details in one sentence. Answer questions from memory.",
    model: live.id!,
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true }
  });
  const memory = new InMemoryMemoryStore();
  const run = { sessionId: "trip-1", userId: "ada" };
  const answers: string[] = [];
  const recalled: number[] = [];
  liveLog(`model: ${live.label}`);
  for (const input of ["My flight to Lisbon leaves at 07:40 from gate B12.", "When does my flight leave?"]) {
    const result = await runAgent(tripAssistant, input, { memory, run, providers: [live.provider!] });
    answers.push(liveText(result.content));
    recalled.push(result.memoriesRecalled?.length ?? 0);
    liveLog(`user: ${input}`);
    liveLog(`assistant: ${liveText(result.content)}`);
    liveLog(`  recalled ${result.memoriesRecalled?.length ?? 0}, stored ${result.memoriesWritten.length}`);
  }
  assert.equal(recalled[0], 0);
  assert.ok(recalled[1]! > 0, "the second run recalled the first turn");
  assert.match(answers[1]!, /07:40|7:40/);
});

// MIRROR-CHECK: the fragments this file copies from the page example. Keyless, so CI runs it.
test("the live copy still matches the page's trip assistant", () => {
  const gaps = mirrorGaps(new URL("./trip-assistant.ts", import.meta.url), new URL(import.meta.url), [
    'name: "Trip assistant"',
    'instructions: "Confirm travel details in one sentence. Answer questions from memory."',
    'enabled: true',
    'scopes: ["session"]',
    'writeUserMessages: true',
    'writeAssistantMessages: true',
    'new InMemoryMemoryStore()',
    '{ sessionId: "trip-1", userId: "ada" }',
    '"My flight to Lisbon leaves at 07:40 from gate B12."',
    '"When does my flight leave?"',
    'runAgent(tripAssistant, input, { memory, run'
  ]);
  assert.deepEqual(gaps, [], "update this live test to match the page example");
});
