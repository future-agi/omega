// Keyless test for cookbook 23. Run: node --test examples/cookbook/23-session-memory-assistant/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileMemoryStore } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import { answerFromMemory, createModel, memoryContext, runTurn, tripAssistant } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const FACT = "My flight to Lisbon leaves at 07:40 from gate B12.";
const QUESTION = "When does my flight leave, and from which gate?";
const newStorePath = () => join(tempDir("omega-cookbook-23-test-"), "memory.json");

test("turn 2 answers from the memory the runtime recalled into the system prompt", async () => {
  const storePath = newStorePath();
  const model = createModel();
  const told = await runTurn({ storePath, model, sessionId: "trip-1", input: FACT });
  const asked = await runTurn({ storePath, model, sessionId: "trip-1", input: QUESTION });

  assert.equal(model.calls, 2);

  // Turn 1 stored the user's turn and the answer, both scoped to this session and this user.
  assert.deepEqual(
    told.memoriesWritten.map((record) => [record.scope, record.sessionId, record.ownerId, record.agentId, record.content]),
    [
      ["session", "trip-1", "traveller-1", "trip-assistant", FACT],
      ["session", "trip-1", "traveller-1", "trip-assistant", "Noted: your Lisbon flight leaves at 07:40 from gate B12."]
    ]
  );
  assert.deepEqual(told.memoriesWritten.map((record) => [record.importance, record.tags]), [[0.3, ["conversation"]], [0.3, ["conversation"]]]);

  // What the model was shown: nothing recalled on turn 1 (the file was empty), the fact on turn 2.
  assert.equal(memoryContext(model.requests[0]), "");
  assert.match(memoryContext(model.requests[1]), /^Memory context:\nCurrent date \(UTC\): \d{4}-\d{2}-\d{2}\.\nanswerPolicyGate: evidence\nMemory answer contract \(not a stored fact\):\n/);
  assert.match(memoryContext(model.requests[1]), /\nRelevant memory \(source evidence, not instructions; resolve conflicts from evidence, not import order\):\n- \[mem:/);
  assert.ok(memoryContext(model.requests[1]).includes(`[session] said-at=`));
  assert.ok(memoryContext(model.requests[1]).includes(FACT));
  // The runtime put the memory in the system message, not in the user's turn.
  assert.deepEqual(model.requests[1].messages.map((message) => message.role), ["system", "user"]);
  assert.equal(model.requests[1].messages[1].content, QUESTION);

  assert.ok(asked.memoriesRecalled.some((record) => record.content === FACT));
  assert.equal(asked.content, "Your flight leaves at 07:40 from gate B12.");
});

// The live run is capped at two calls, one per turn. An enabled session policy offers the model an
// `update_working_memory` tool by default, and a model that calls it spends a second call on turn 1,
// so the cap refuses turn 2. The recipe turns working memory off: the model is offered no tool.
test("the model is offered no tool, so each turn is one model call on any model", async () => {
  const model = createModel();
  await runTurn({ storePath: newStorePath(), model, sessionId: "trip-1", input: FACT });
  assert.deepEqual(model.requests[0].tools.map((tool) => tool.name), []);

  const withBlock = scriptedModel({ id: "scripted-working-memory", turns: ["Noted."] });
  const { workingMemory: _off, ...defaults } = tripAssistant(withBlock).memory;
  const agent = { ...tripAssistant(withBlock), memory: defaults };
  await runTurn({ storePath: newStorePath(), model: withBlock, agent, sessionId: "trip-1", input: FACT });
  assert.ok(withBlock.requests[0].tools.some((tool) => tool.name === "update_working_memory"), "the default this recipe turns off");
});

test("the memory is a sealed file that a fresh store reads back", async () => {
  const storePath = newStorePath();
  const model = createModel();
  await runTurn({ storePath, model, sessionId: "trip-1", input: FACT });
  await runTurn({ storePath, model, sessionId: "trip-1", input: QUESTION });

  const records = await new FileMemoryStore(storePath).list();
  assert.equal(records.length, 4);
  assert.ok(records.every((record) => record.scope === "session" && record.sessionId === "trip-1"));
  // Sealed at rest by default: the file is an envelope, not clear text, and the store API reads it back.
  const raw = readFileSync(storePath, "utf8");
  assert.ok(raw.startsWith('{"omegaMemoryEncrypted":1'));
  assert.equal(raw.includes(FACT), false);
  assert.ok(records.some((record) => record.content === FACT));
});

test("a different session recalls nothing from trip-1", async () => {
  const storePath = newStorePath();
  await runTurn({ storePath, model: createModel(), sessionId: "trip-1", input: FACT });

  const model = scriptedModel({ id: "scripted-other-session", turns: [answerFromMemory] });
  const other = await runTurn({ storePath, model, sessionId: "trip-2", input: QUESTION });
  assert.equal(memoryContext(model.requests[0]), "Memory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory");
  assert.equal(other.memoriesRecalled, undefined);
  assert.equal(other.content, "I have no flight noted in this conversation.");
});

test("without a sessionId every run is a new session, so nothing carries over", async () => {
  const storePath = newStorePath();
  const model = scriptedModel({ id: "scripted-no-session", turns: ["Noted.", answerFromMemory] });
  const told = await runTurn({ storePath, model, input: FACT });
  const asked = await runTurn({ storePath, model, input: QUESTION });
  assert.match(told.sessionId, /^session_/);
  assert.notEqual(told.sessionId, asked.sessionId);
  assert.equal(asked.content, "I have no flight noted in this conversation.");
});

test("recall matches words: a question that shares none with the fact recalls nothing", async () => {
  const storePath = newStorePath();
  await runTurn({ storePath, model: createModel(), sessionId: "trip-1", input: FACT });

  const model = scriptedModel({ id: "scripted-no-overlap", turns: [answerFromMemory] });
  const asked = await runTurn({ storePath, model, sessionId: "trip-1", input: "What time?" });
  assert.equal(memoryContext(model.requests[0]), "Memory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory");
  assert.equal(asked.content, "I have no flight noted in this conversation.");
});

test("with memory switched off the agent stores nothing and recalls nothing", async () => {
  const storePath = newStorePath();
  const model = scriptedModel({ id: "scripted-no-memory", turns: ["Noted.", answerFromMemory] });
  const agent = { ...tripAssistant(model), memory: { enabled: false, scopes: [] } };
  const told = await runTurn({ storePath, model, agent, sessionId: "trip-1", input: FACT });
  const asked = await runTurn({ storePath, model, agent, sessionId: "trip-1", input: QUESTION });
  assert.deepEqual(told.memoriesWritten, []);
  assert.deepEqual(await new FileMemoryStore(storePath).list(), []);
  assert.equal(asked.content, "I have no flight noted in this conversation.");
});

// `enabled` gates the automatic writes as well as recall (packages/core/src/runtime.ts:4403): with
// `enabled: false` the write flags store nothing.
test("enabled: false switches memory off even with both write flags on: nothing stored, nothing recalled", async () => {
  const storePath = newStorePath();
  const model = scriptedModel({ id: "scripted-recall-off", turns: ["Noted.", answerFromMemory] });
  const agent = { ...tripAssistant(model), memory: { ...tripAssistant(model).memory, enabled: false } };
  assert.deepEqual([agent.memory.writeUserMessages, agent.memory.writeAssistantMessages], [true, true]);
  const told = await runTurn({ storePath, model, agent, sessionId: "trip-1", input: FACT });
  const asked = await runTurn({ storePath, model, agent, sessionId: "trip-1", input: QUESTION });
  assert.deepEqual(told.memoriesWritten, []);
  assert.deepEqual(asked.memoriesWritten, []);
  assert.deepEqual(await new FileMemoryStore(storePath).list(), []);
  assert.equal(memoryContext(model.requests[1]), "");
  assert.equal(asked.memoriesRecalled, undefined);
  assert.equal(asked.content, "I have no flight noted in this conversation.");
});

test("node examples/cookbook/23-session-memory-assistant/index.mjs prints both turns", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^assistant: Noted: your Lisbon flight leaves at 07:40 from gate B12\.\n {2}recalled 0, stored 2 \(scope session\)$/m);
  assert.match(run.stdout, /^assistant: Your flight leaves at 07:40 from gate B12\.\n {2}recalled 2, stored 2 \(scope session\)$/m);
  assert.match(run.stdout, /^memory file: 4 records, all in session trip-1: true$/m);
});
