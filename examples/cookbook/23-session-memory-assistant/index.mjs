/**
 * Cookbook 23: a session memory assistant. The agent remembers what the traveller said earlier in the
 * same conversation, and the memory lives in a JSON file, so it survives a restart.
 *
 * Keyless by default: a scripted model plays the LLM. It has no memory of its own, so its second
 * answer can only come from the memory the runtime recalled into its system prompt. With
 * OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) the same two turns run on Gemini through Vertex AI:
 * two model calls.
 *
 *     node examples/cookbook/23-session-memory-assistant/index.mjs
 */
import { join } from "node:path";
import { FileMemoryStore, runAgent } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. The memory policy lives on the agent. After each run the runtime stores the user's turn and the
//    answer (`writeUserMessages`, `writeAssistantMessages`). Before each run it recalls up to `topK`
//    records from the listed `scopes` into the system prompt. A session-scoped record is recalled
//    only by a run that passes the same `sessionId`.
export function tripAssistant(model) {
  return {
    id: "trip-assistant",
    name: "Trip assistant",
    instructions:
      "You keep track of one traveller's trip. When they tell you a detail, confirm it in one short sentence. " +
      "When they ask a question, answer from the memory context if it holds the answer; otherwise say you have nothing noted.",
    model: model.id,
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true, topK: 5 }
  };
}

// 2. The scripted model. Turn 1 confirms the detail. Turn 2 reads only the "Memory context" block
//    that the runtime appended to the system prompt, so it can answer only if recall worked.
export function memoryContext(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const at = system.indexOf("Memory context");
  return at === -1 ? "" : system.slice(at);
}

export function answerFromMemory(request) {
  const flight = /leaves at (\d{2}:\d{2}) from gate (\w+)/.exec(memoryContext(request));
  return flight ? `Your flight leaves at ${flight[1]} from gate ${flight[2]}.` : "I have no flight noted in this conversation.";
}

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-trip-assistant",
      turns: ["Noted: your Lisbon flight leaves at 07:40 from gate B12.", answerFromMemory]
    }
  });
}

// 3. One turn. Each call opens a new FileMemoryStore over the same file, the way a restarted process
//    would, so anything turn 2 recalls made the round trip through the file.
export async function runTurn({ storePath, model, sessionId, userId = "traveller-1", input, agent = tripAssistant(model) }) {
  return runAgent(agent, input, {
    providers: [model],
    memory: new FileMemoryStore(storePath),
    run: { ...(sessionId !== undefined ? { sessionId } : {}), userId }
  });
}

if (isMain(import.meta.url)) {
  const storePath = join(tempDir("omega-cookbook-23-"), "memory.json");
  const model = createModel();
  const turns = [
    "My flight to Lisbon leaves at 07:40 from gate B12.",
    "When does my flight leave, and from which gate?"
  ];
  for (const input of turns) {
    const result = await runTurn({ storePath, model, sessionId: "trip-1", input });
    console.log(`user: ${input}`);
    console.log(`assistant: ${result.content}`);
    console.log(`  recalled ${result.memoriesRecalled?.length ?? 0}, stored ${result.memoriesWritten.length} (scope ${result.memoriesWritten[0]?.scope})`);
  }
  const onDisk = await new FileMemoryStore(storePath).list();
  console.log(`memory file: ${onDisk.length} records, all in session trip-1: ${onDisk.every((record) => record.sessionId === "trip-1")}`);
}
