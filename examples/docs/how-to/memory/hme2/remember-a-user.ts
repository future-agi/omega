// The steps in "Remember a user": a keyless profile recipe using public package entry points.
import { agent, runAgent, tool, type ModelProvider, type ModelRequest, type ToolDefinition } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";

export async function saveProfileFact(store: MemoryStore, input: { userId: string; content: string }) {
  const userId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  const content = Object.hasOwn(input, "content") ? input.content : undefined;
  if (userId === undefined || content === undefined) throw new TypeError("Own userId and content are required.");
  return store.put({
    scope: "user", ownerId: userId, kind: "preference",
    tags: ["profile"], importance: 0.8, content
  });
}

export function concierge(model: ModelProvider, tools: ToolDefinition[] = []) {
  return agent({
    id: "travel-concierge",
    name: "Travel concierge",
    instructions:
      "Apply the traveller's seat and meal preferences from memory. " +
      "When asked to save a preference, use remember_preference if available. Reply in one sentence.",
    model: model.id,
    tools,
    memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true, topK: 5 }
  });
}

export async function ask(input: {
  store: MemoryStore; model: ModelProvider; userId?: string; sessionId: string;
  question: string; tools?: ToolDefinition[];
}) {
  const store = Object.hasOwn(input, "store") ? input.store : undefined;
  const model = Object.hasOwn(input, "model") ? input.model : undefined;
  const userId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  const sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
  const question = Object.hasOwn(input, "question") ? input.question : undefined;
  const tools = Object.hasOwn(input, "tools") ? input.tools : undefined;
  if (store === undefined || model === undefined || sessionId === undefined || question === undefined) {
    throw new TypeError("Own store, model, sessionId and question are required.");
  }
  return runAgent(concierge(model, tools), question, {
    providers: [model],
    memory: store,
    run: { sessionId, ...(userId === undefined ? {} : { userId }) }
  });
}

export function memoryContext(request: ModelRequest) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  if (typeof system !== "string") return "";
  const at = system.indexOf("Memory context");
  return at === -1 ? "" : system.slice(at);
}

export function bookFromMemory(request: ModelRequest) {
  const memory = memoryContext(request);
  const seat = /\b(window|aisle) seat\b/.exec(memory)?.[1];
  const meal = /\bvegetarian\b/.test(memory) ? "a vegetarian meal" : "the standard meal";
  return `Booked ${seat ? `a ${seat} seat` : "a seat"} on Friday's flight to Oslo, with ${meal}.`;
}

export function createModel() {
  return scriptedModel({ id: "scripted-concierge", turns: [bookFromMemory, bookFromMemory] });
}

export const rememberPreference = tool({
  name: "remember_preference",
  description: "Save a lasting preference of the signed-in traveller.",
  inputSchema: { preference: "string" },
  execute: async ({ preference }: { preference: string }, context) => {
    const userId = Object.hasOwn(context, "userId") ? context.userId : undefined;
    if (userId === undefined) {
      return { saved: false, reason: "No signed-in traveller, so nothing was saved." };
    }
    const saved = await context.remember({
      scope: "user", ownerId: userId, kind: "preference",
      tags: ["profile"], importance: 0.8, content: preference
    });
    return { saved: true, id: saved.id };
  }
});

export const QUESTION = "Book me a seat on Friday's flight to Oslo and order my meal.";

export async function main() {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: "Seat preference: a window seat on every flight." });
  await saveProfileFact(store, { userId: "alice", content: "Meal preference: vegetarian meals only." });
  const model = createModel();
  const results = [];
  for (const userId of ["alice", "bob"]) {
    const result = await ask({ store, model, userId, sessionId: `${userId}-tuesday`, question: QUESTION });
    const recalled = (result.memoriesRecalled ?? []).map((record) => `[${record.scope}] ${record.content}`);
    console.log(`${userId}, new session: ${result.content}`);
    console.log(`  recalled: ${recalled.join(" | ") || "nothing"}`);
    results.push(result);
  }
  return { store, model, results };
}

if (process.argv[1] === import.meta.filename) await main();
