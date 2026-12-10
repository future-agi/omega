// Omega memory as two tools on the Messages API, called with `fetch`: Claude asks for a tool, your
// code runs it for the signed-in user, and the result goes back as a `tool_result` block.
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";
import { memoryTools } from "./memory-tools.ts";

const TOOLS = [
  {
    name: "remember",
    description: "Save a fact about the user for later conversations.",
    input_schema: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] }
  },
  {
    name: "recall",
    description: "Look up what you know about the user that bears on a question.",
    input_schema: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"]
    }
  }
];

interface Block {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: { readonly fact?: string; readonly question?: string };
  readonly text?: string;
}

async function callClaude(messages: readonly unknown[]) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1024, tools: TOOLS, messages })
  });
  if (!response.ok) throw new Error(`Messages API ${response.status}: ${await response.text()}`);
  return (await response.json()) as { content: Block[]; stop_reason: string };
}

export async function chat(store: MemoryStore, userId: string, question: string) {
  const memory = memoryTools(store, userId); // (1)
  const messages: unknown[] = [{ role: "user", content: question }];
  for (let turn = 0; turn < 5; turn += 1) {
    const reply = await callClaude(messages);
    messages.push({ role: "assistant", content: reply.content });
    if (reply.stop_reason !== "tool_use") {
      return reply.content.map((block) => block.text ?? "").join("");
    }
    const results = [];
    for (const call of reply.content.filter((block) => block.type === "tool_use")) {
      const output =
        call.name === "remember"
          ? await memory.remember(call.input?.fact ?? "") // (2)
          : await memory.recall(call.input?.question ?? "");
      results.push({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(output) });
    }
    messages.push({ role: "user", content: results }); // (3)
  }
  throw new Error("Claude did not answer within five turns.");
}

export async function main() {
  // Ana asked the assistant to keep her billing address, so this store keeps personal data as written.
  const store = new InMemoryMemoryStore({ writeGate: { redactPii: false } }); // (4)
  const fact = "Ana wants invoices sent to billing@ana-studio.example.";
  await memoryTools(store, "ana").remember(fact);
  const answer = await chat(store, "ana", "Where should my invoices go?"); // (5)
  console.log(answer);
  return answer;
}

if (process.argv[1] === import.meta.filename) await main();
