/**
 * Cookbook 24: a cross-session user profile. A travel concierge remembers each user's seat and meal
 * preferences in every new conversation, and never shows one user's profile to another.
 *
 * The runtime's automatic memory writes are session-scoped, so they do not follow a user into a new
 * session. A profile is therefore written explicitly, at scope "user" with the user's id as ownerId:
 * by your app (saveProfileFact) or by the agent through a tool (rememberPreference).
 *
 * Keyless by default: a scripted model books from whatever preferences the runtime recalled into its
 * system prompt. With OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) the two bookings run on Gemini
 * through Vertex AI: usually two model calls, six at most.
 *
 *     node examples/cookbook/24-cross-session-user-profile/index.mjs
 */
import { createMemoryRecord, InMemoryMemoryStore, runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. A profile fact is a user-scoped record owned by one user. Your onboarding form or settings page
//    would call this. Recall admits a user-scoped record only for a run whose userId equals ownerId.
export async function saveProfileFact(store, { userId, content }) {
  return store.put(
    createMemoryRecord({ scope: "user", ownerId: userId, kind: "preference", tags: ["profile"], importance: 0.8, content })
  );
}

// 2. The agent recalls the user's profile and this session's turns. It still writes its own turns at
//    session scope, so a new session starts with the profile and nothing else.
export function concierge(model, tools = []) {
  return {
    id: "travel-concierge",
    name: "Travel concierge",
    instructions:
      "You book flights for the signed-in traveller. Apply every seat and meal preference in the memory context. " +
      "When the traveller states a lasting preference and a remember_preference tool is available, save it with that tool. " +
      "Reply in one sentence.",
    model: model.id,
    tools,
    memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true, topK: 5 }
  };
}

export async function ask({ store, model, userId, sessionId, question, tools }) {
  return runAgent(concierge(model, tools), question, {
    providers: [model],
    memory: store,
    run: { sessionId, ...(userId !== undefined ? { userId } : {}) }
  });
}

// 3. The scripted model books from the "Memory context" block of its system prompt, the only place a
//    preference can come from.
export function memoryContext(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const at = system.indexOf("Memory context");
  return at === -1 ? "" : system.slice(at);
}

export function bookFromMemory(request) {
  const memory = memoryContext(request);
  const seat = /\b(window|aisle) seat\b/.exec(memory)?.[1];
  const meal = /\bvegetarian\b/.test(memory) ? "a vegetarian meal" : "the standard meal";
  return `Booked ${seat ? `a ${seat} seat` : "a seat"} on Friday's flight to Oslo, with ${meal}.`;
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-concierge", turns: [bookFromMemory, bookFromMemory] }, maxCalls: 6 });
}

// 4. Optional: let the agent save a preference itself. A tool's execute receives the run's context,
//    including userId and remember(), which stores a record exactly as given (no scope rewriting).
export const rememberPreference = tool({
  name: "remember_preference",
  description: "Save a lasting preference of the signed-in traveller, such as a seat or meal preference.",
  inputSchema: { preference: "string" },
  execute: async ({ preference }, context) => {
    if (context.userId === undefined) {
      return { saved: false, reason: "No signed-in traveller, so nothing was saved." };
    }
    const saved = await context.remember({
      scope: "user",
      ownerId: context.userId,
      kind: "preference",
      tags: ["profile"],
      importance: 0.8,
      content: preference
    });
    return { saved: true, id: saved.id };
  }
});

export const QUESTION = "Book me a seat on Friday's flight to Oslo and order my meal.";

if (isMain(import.meta.url)) {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: "Seat preference: a window seat on every flight." });
  await saveProfileFact(store, { userId: "alice", content: "Meal preference: vegetarian meals only." });

  const model = createModel();
  for (const userId of ["alice", "bob"]) {
    const result = await ask({ store, model, userId, sessionId: `${userId}-tuesday`, question: QUESTION });
    const recalled = (result.memoriesRecalled ?? []).map((record) => `[${record.scope}] ${record.content}`);
    console.log(`${userId}, new session: ${result.content}`);
    console.log(`  recalled: ${recalled.join(" | ") || "nothing"}`);
  }
}
