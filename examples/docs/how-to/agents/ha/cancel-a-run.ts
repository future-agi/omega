// How-to: cancel a run from a stop button or a deadline, and tell the two apart. Each `### Step` of
// the page includes one range of this file, in order.
// Step 1, with the imports: a slow tool that stops when the run is cancelled.
import { setTimeout as sleep } from "node:timers/promises";
import { agent, createOmega, createProviderFromModel, runAgent, tool } from "@omega/core";

export const buildReport = tool({
  name: "build_report",
  description: "Build the sales report for one quarter.",
  inputSchema: { quarter: "string" },
  execute: async ({ quarter }: { quarter: string }, context) => {
    await sleep(5_000, undefined, { signal: context.signal }); // (1)
    return { quarter, rows: 1_200 };
  }
});

export const reportWriter = agent({
  name: "Report writer",
  instructions: "Build the report, then summarise it in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [buildReport]
});

// Step 2: one signal for a stop button and a deadline.
export async function main(stop = new AbortController(), deadlineMs = 30_000) {
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(deadlineMs)]); // (1)
  try {
    const result = await runAgent(reportWriter, "Summarise the Q3 sales report.", {
      run: { signal } // (2)
    });
    console.log(`answer: ${result.content}`);
    return "answered";
  } catch (error) {
    console.log(`cancelled: ${whyCancelled(error)}`);
    return "cancelled";
  }
}

// Step 3: tell a deadline from a stop.
export function whyCancelled(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return "the deadline passed"; // (1)
  if (name === "AbortError") return "stopped by the user";
  throw error; // (2)
}

// Variation: the same signal on an app's session.
export async function inASession(signal: AbortSignal) {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [reportWriter]
  });
  const chat = app.session({ id: "reports-q3" });
  return chat.run("Summarise the Q3 sales report.", { signal }); // (1)
}

if (process.argv[1] === import.meta.filename) await main();
