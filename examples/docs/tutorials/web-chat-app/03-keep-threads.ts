// Tutorial "Build a web chat app", step 3: every conversation is a thread. Its transcript is stored
// in SQLite after each turn and sent back as history on the next one, so a thread survives a page
// reload and a server restart. GET /threads/:id gives the page the stored turns to show.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createProviderFromModel, runAgent, type Message, type ModelProvider } from "@future-agi/omega-core";
import { chatRoute, forward, shopAssistant, type Turn } from "./01-stream-a-turn.ts";
import { pageRoutes } from "./02-show-the-page.ts";
import { createAppServer, json, listen, type Handler, type Send } from "./server.ts";

export interface Threads {
  load(threadId: string): Message[];
  save(threadId: string, messages: readonly Message[]): void;
  close(): void;
}

export function openThreads(file: string): Threads {
  const db = new DatabaseSync(file); // (1)
  db.exec(
    "CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at TEXT NOT NULL)"
  );
  const select = db.prepare("SELECT messages FROM threads WHERE id = ?");
  const upsert = db.prepare(
    "INSERT INTO threads (id, messages, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at"
  );
  return {
    load(threadId) {
      const row = select.get(threadId) as { messages: string } | undefined;
      return row === undefined ? [] : (JSON.parse(row.messages) as Message[]); // (2)
    },
    save(threadId, messages) {
      upsert.run(threadId, JSON.stringify(messages), new Date().toISOString());
    },
    close: () => db.close()
  };
}

/** The thread the page names, or a new one. The first event tells the page which. */
export function threadOf(body: Record<string, unknown>, send: Send) {
  const named = typeof body.threadId === "string" && /^[\w-]{1,64}$/.test(body.threadId);
  const threadId = named ? (body.threadId as string) : randomUUID();
  send("thread", { id: threadId });
  return threadId;
}

export function answerInThread(provider: ModelProvider, threads: Threads): Turn {
  return async ({ message, body, send, signal }) => {
    const threadId = threadOf(body, send);
    const result = await runAgent(shopAssistant(provider.id), message, {
      providers: [provider],
      run: { signal, history: threads.load(threadId), onModelStreamEvent: forward(send) } // (1)
    });
    threads.save(threadId, result.messages.filter((m) => m.role !== "system")); // (2)
    send("done", { threadId, content: result.content });
  };
}

/** What the page shows of a transcript: each user turn, and each answer with the tools it used. */
export function transcript(messages: readonly Message[]) {
  const turns: { role: "user" | "assistant"; text: string; tools: string[] }[] = [];
  for (const message of messages) {
    const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const text = parts.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (message.role === "user") turns.push({ role: "user", text, tools: [] });
    if (message.role !== "assistant") continue; // (1)
    if (turns.at(-1)?.role !== "assistant") turns.push({ role: "assistant", text: "", tools: [] });
    const reply = turns.at(-1)!;
    reply.text += text;
    reply.tools.push(...(message.toolCalls ?? []).map((call) => call.name));
  }
  return turns;
}

export function threadRoute(threads: Threads): Handler {
  return (_req, res, [threadId]) => json(res, 200, { id: threadId, turns: transcript(threads.load(threadId!)) });
}

export async function main(
  provider = createProviderFromModel("openai:gpt-6-luna"),
  port = 3000,
  file = "threads.db"
) {
  const threads = openThreads(file);
  const server = createAppServer({
    ...pageRoutes(),
    "GET /threads/:id": threadRoute(threads), // (1)
    "POST /chat": chatRoute(answerInThread(provider, threads))
  });
  server.on("close", () => threads.close());
  console.log(`open ${await listen(server, port)}`);
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
