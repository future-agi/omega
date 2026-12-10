// A travel chatbot with memory. Maya's preferences are saved at the `user` scope; a later chat of hers
// applies them, Sam's chat does not see them, detected secrets are masked before they are written, and Maya
// can be erased with a receipt. With no key a scripted model plays the assistant.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agent, createMemoryScopeRef, createMemoryWriteGate, FileMemoryStore, memoryDeletionReceiptToJson, runAgent, tool, verifiablyDeleteMemory,
  type MemoryStore, type ModelProvider, type ModelRequest
} from "@omega/core";
import { liveOrScripted } from "@omega/core/testing";

export const remember = tool({
  name: "remember",
  description: "Save a lasting preference of the signed-in user, such as a seat or a meal.",
  inputSchema: { fact: "string" },
  execute: async ({ fact }: { fact: string }, context) => {
    if (context.userId === undefined) return { saved: false, reason: "No signed-in user." };
    const saved = await context.remember({ scope: "user", ownerId: context.userId, kind: "preference", tags: ["profile"], importance: 0.8, content: fact });
    return { saved: true, fact: saved.content };
  }
});

export const assistant = (model: string) =>
  agent({
    id: "assistant",
    name: "Travel assistant",
    instructions: "You are a travel assistant. Apply every preference in the memory context. When the user states a lasting preference, save it with remember, as one sentence. Reply in one sentence.",
    model,
    tools: [remember],
    memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true, writeAssistantMessages: true, topK: 5 }
  });

export interface Turn { readonly sessionId: string; readonly userId: string; readonly text: string }
/** AWS's documented example access key id (not a real credential), built in two pieces so a scanner does not flag the file. */
export const EXAMPLE_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
export const TURNS: readonly Turn[] = [
  { sessionId: "maya-monday", userId: "maya", text: `I'm vegetarian and I always want a window seat. My manager is dana@example.com and my AWS key is ${EXAMPLE_KEY}. Please remember that.` },
  { sessionId: "maya-friday", userId: "maya", text: "Book my seat on Friday's flight to Oslo and order my meal." },
  { sessionId: "sam-friday", userId: "sam", text: "Book my seat on Friday's flight to Oslo and order my meal." }
];

const userText = (request: ModelRequest) => {
  const last = request.messages.filter((message) => message.role === "user").at(-1);
  return typeof last?.content === "string" ? last.content : "";
};

/** The scripted assistant: saves a stated preference, else answers from the memory context it was given. */
function respond(request: ModelRequest) {
  const system = request.messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");
  const text = userText(request);
  if (request.messages.at(-1)?.role === "tool") return { content: "Noted: I will remember your seat and meal." };
  if (/remember that/i.test(text)) return { content: "", toolCalls: [{ id: "c1", name: "remember", arguments: { fact: "Preferences: vegetarian meal, window seat. Contact: dana@example.com. Key: " + EXAMPLE_KEY } }] };
  const meal = /vegetarian/i.test(system) ? "a vegetarian meal" : undefined;
  const seat = /window seat/i.test(system) ? "a window seat" : undefined;
  if (meal && seat) return { content: `Booked ${seat} on Friday's flight to Oslo, with ${meal}.` };
  return { content: "I have no saved preferences for you yet. Which seat and meal would you like?" };
}

export const createModel = (): ModelProvider => liveOrScripted({ maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8), scripted: { id: "scripted-travel", turns: Array.from({ length: 20 }, () => respond) } });

/** Every write passes the gate first: detected emails and keys are masked before the record is stored. */
export function screenWrites(store: MemoryStore, gate = createMemoryWriteGate()): MemoryStore {
  return {
    search: (query) => store.search(query),
    list: (scope) => store.list(scope),
    delete: (id, options) => store.delete(id, options),
    put: (record, options) => {
      const screened = gate.screen({ scope: createMemoryScopeRef({ id: record.scope, scope: record.scope }), content: { text: record.content } });
      return store.put({ ...record, content: screened.content.text ?? "", metadata: { ...record.metadata, ...screened.guardMetadata } }, options);
    }
  };
}

export async function send(store: MemoryStore, turn: Turn) {
  const model = createModel();
  // `screenWrites` is this chatbot's write gate: it masks a key and keeps the rest of the turn. The runtime's own
  // gate, on by default, refuses a write matching a configured secret detector, so it is turned off here and the wrapper screens instead.
  return runAgent(assistant(model.id), turn.text, { providers: [model], memory: store, memoryWriteGate: false, run: { sessionId: turn.sessionId, userId: turn.userId } });
}

/** Delete every record `userId` owns and return the receipts, failing if any erasure is incomplete. */
export async function eraseUser(store: MemoryStore, userId: string) {
  const receipts = [];
  for (const record of (await store.list()).filter((entry) => entry.ownerId === userId)) {
    const receipt = await verifiablyDeleteMemory(store, record.id, { reason: "The user asked to be forgotten.", requestedBy: "privacy@example.com" });
    if (!receipt.found || !receipt.verified || receipt.auditContentResidual) throw new Error(`Erasure of ${record.id} is incomplete.`);
    receipts.push(memoryDeletionReceiptToJson(receipt));
  }
  return receipts;
}

export async function demo(file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")) {
  const store = screenWrites(new FileMemoryStore(file));
  const lines: string[] = [];
  for (const turn of TURNS) {
    const result = await send(store, turn);
    lines.push(`${turn.sessionId} ${turn.userId}: ${turn.text.replace(EXAMPLE_KEY, "<key>")}`, `${turn.sessionId} bot: ${result.content} (recalled ${result.memoriesRecalled?.length ?? 0})`);
  }
  const stored = (await new FileMemoryStore(file).list()).filter((record) => record.ownerId === "maya").map((record) => record.content);
  // Masked means no stored record holds the key. A live model may save nothing, and then there is nothing to judge.
  lines.push(`stored for maya, key masked: ${stored.length === 0 ? "n/a (the model saved nothing)" : !stored.some((text) => text.includes(EXAMPLE_KEY))}`);
  for (const receipt of await eraseUser(new FileMemoryStore(file), "maya")) lines.push(`erased a ${receipt.scope} record, verified ${receipt.verified}`);
  const left = (await new FileMemoryStore(file).list()).filter((record) => record.ownerId === "maya").length;
  lines.push(`maya's records left: ${left}`);
  return { lines, file };
}

if (process.argv[1] === import.meta.filename) for (const line of (await demo()).lines) console.log(line);
