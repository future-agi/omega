// How-to: run read-only tool calls in parallel. Each `### Step` on the page includes one range of
// this file, in page order. The tools write "start …" and "end …" to a timeline, so the page can
// show which calls overlapped.
import { runAgent, tool } from "@omega/core";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTools(timeline: string[]) {
  // Step 1: mark the lookup read-only.
  const fetchPage = tool({
    name: "fetch_page",
    description: "Fetch one page of the product docs by path.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true }, // (1)
    execute: async ({ path }: { path: string }) => {
      timeline.push(`start fetch_page ${path}`);
      await wait(50); // (2)
      timeline.push(`end   fetch_page ${path}`);
      return { path, title: path.slice(1).replace(/-/g, " ") };
    }
  });

  // Step 2: leave the write unannotated.
  const saveSummary = tool({
    name: "save_summary",
    description: "Save a summary of the pages you read.",
    inputSchema: { text: "string" }, // (1)
    execute: async ({ text }: { text: string }) => {
      timeline.push("start save_summary");
      await wait(5);
      timeline.push("end   save_summary");
      return { saved: text.length };
    }
  });

  return [fetchPage, saveSummary];
}

// Step 3: set toolConcurrency on the run.
export async function main(toolConcurrency = 4) {
  const timeline: string[] = [];
  const result = await runAgent(
    {
      name: "Docs researcher",
      instructions: "Fetch every page you need in one turn, save a summary, then answer briefly.",
      model: "openai:gpt-4o-mini",
      tools: createTools(timeline)
    },
    "Summarise the install, quickstart and tools pages.",
    { toolConcurrency } // (1)
  );
  for (const line of timeline) console.log(line);
  console.log(`results: ${result.toolResults.map((call) => call.id).join(", ")}`); // (2)
  return { result, timeline };
}

if (process.argv[1] === import.meta.filename) await main();
