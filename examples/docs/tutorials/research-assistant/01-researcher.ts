// Tutorial "Build a research assistant", step 1: one researcher that searches the web, reads the
// pages it found, and answers with the URL of every page it used.
import {
  createDefaultWebSearchTool,
  createHttpWebFetchPort,
  createWebFetchTool,
  runAgent,
  type ToolResult,
  type WebFetchPort
} from "@future-agi/omega-core";

export const QUESTION =
  "Can our job queue run on SQLite with four worker processes writing at the same time?";

/** Where the research tools reach the web: the environment with search keys, and a page reader. */
export interface Web {
  readonly env: Record<string, string | undefined>;
  readonly pages: WebFetchPort;
}

export const liveWeb = (): Web => ({ env: process.env, pages: createHttpWebFetchPort() }); // (1)

export function researchTools(web: Web) {
  return [
    createDefaultWebSearchTool({ env: web.env }), // (2) read-only, low risk: no approval or sandbox
    createWebFetchTool(web.pages) // (3)
  ];
}

export async function main(model = "openai:gpt-6-luna", web = liveWeb()) {
  const result = await runAgent(
    {
      name: "Researcher",
      instructions:
        "Search the web, read the pages that answer the question, then answer in at most three " +
        "sentences. Cite the URL of every page you used.",
      model,
      tools: researchTools(web)
    },
    QUESTION,
    { toolConcurrency: 4 } // (4)
  );
  for (const call of result.toolResults) console.log(describeCall(call));
  console.log(`answer: ${result.content}`);
  return result;
}

/** One line per tool call: what was searched for, or which page was read. */
export function describeCall(call: ToolResult): string {
  const found = call.content as {
    ok?: boolean; error?: string; query?: string;
    resultCount?: number; url?: string; title?: string;
  };
  if (!call.ok || found.ok === false) return `${call.name} failed: ${call.error ?? found.error}`;
  if (call.name === "web_search") return `web_search "${found.query}": ${found.resultCount} hit(s)`;
  if (call.name === "web_fetch") return `web_fetch ${found.url} (${found.title})`;
  return `${call.name}: ${JSON.stringify(call.content)}`;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
