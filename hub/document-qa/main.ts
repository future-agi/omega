// Ask the handbook. The agent searches, answers from the best page and cites it; when the search finds
// nothing it says so. Then a page is taken down and the same question has no answer any more.
import { runAgent, tool, type ModelRequest } from "@omega/core";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";
import { buildIndex, search, takeDown, type Page } from "./search.ts";

export function searchTool(index: Page[]) {
  return tool({
    name: "search_docs",
    description: "Search the handbook. Returns the best pages as { id, score, text }; an empty list means the handbook does not cover it.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true },
    execute: ({ query }: { query: string }) => ({ hits: search(index, query) })
  });
}

const lastQuestion = (request: ModelRequest) => {
  const last = request.messages.filter((message) => message.role === "user").at(-1);
  return typeof last?.content === "string" ? last.content : "";
};

export function createModel() {
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8),
    scripted: {
      id: "scripted-handbook",
      turns: [
        (request) => ({ content: "", toolCalls: [{ id: "c1", name: "search_docs", arguments: { query: lastQuestion(request) } }] }),
        (request) => {
          const [result] = lastToolOutputs<{ hits: { id: string; text: string }[] }>(request);
          const best = result?.output.hits[0];
          if (!best) return { content: "The handbook does not cover that, so I will not guess. Ask the People team." };
          const sentence = best.text.split(/(?<=\.)\s+/).slice(0, 2).join(" ");
          return { content: `${sentence} [${best.id}]` };
        }
      ]
    }
  });
}

export async function ask(index: Page[], question: string) {
  const model = createModel();
  const result = await runAgent(
    { name: "Handbook assistant", instructions: "Answer only from search_docs results and cite the page id in square brackets. If the search returns nothing, say the handbook does not cover it.", model: model.id, tools: [searchTool(index)] },
    question,
    { providers: [model] }
  );
  return String(result.content);
}

export async function demo() {
  const index = buildIndex();
  const lines: string[] = [];
  for (const question of ["Do I need approval for an expense of $800?", "How early do I book a flight?", "Can I bring my dog to the office?"]) {
    lines.push(`you: ${question}`, `bot: ${await ask(index, question)}`);
  }
  takeDown(index, "expenses");
  lines.push("-- the expenses page is taken down --", "you: Do I need approval for an expense of $800?", `bot: ${await ask(index, "Do I need approval for an expense of $800?")}`);
  return lines;
}

if (process.argv[1] === import.meta.filename) for (const line of await demo()) console.log(line);
