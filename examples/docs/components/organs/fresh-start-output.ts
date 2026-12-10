// Run fresh-start.ts twice on recorded replies. In the first run the agent takes the new approach
// after the fresh start and answers; in the second it repeats itself again, and the run stops.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./fresh-start.ts";

const search = (id: string, query: string): ReplayExchange =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "search_docs", arguments: { query } }]
  });

export const ANSWER = "Refunds are accepted for 30 days from delivery.";

/** Three identical searches, a fresh start, then a different search and the answer. */
export const RECOVERS: readonly ReplayExchange[] = [
  search("01", "refund window"),
  search("02", "refund window"),
  search("03", "refund window"),
  search("04", "returns policy"),
  replyExchange(MODELS.openai, { id: "05", text: ANSWER })
];

/** Three identical searches, a fresh start, and three more: no fresh start is left. */
export const STAYS_STUCK: readonly ReplayExchange[] = [
  ...["01", "02", "03", "04", "05", "06"].map((id) => search(id, "refund window"))
];

const heads = (text: string) => [...text.matchAll(/^\[([A-Z][A-Z: -]*[A-Z])/gm)].map((m) => m[1]);

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  const lines: string[] = [];
  const recovers = await withReplay({ exchanges: RECOVERS }, () => example());
  const reseeded = recovers.requests[3]!.view;
  const results = recovers.requests.map((r) => r.view.toolResults.length);
  lines.push(`tool results per request: ${results.join(" ")}`);
  lines.push(`request 4 starts: ${heads(reseeded.messages[0]!.text).join(" ")}`);
  lines.push(`answer: ${recovers.result.result.content}`);

  const stuck = await withReplay({ exchanges: STAYS_STUCK }, () => example());
  const kinds = stuck.result.trace.events
    .map((e) => e.kind)
    .filter((k) => /fresh_start|escalated/.test(k));
  const escalated = stuck.result.trace.events.find((e) => e.kind === "context.escalated");
  lines.push(`stuck again: ${kinds.join(", ")}`);
  lines.push(`answer: ${JSON.stringify(stuck.result.result.content)}`);
  lines.push(`reason: ${String((escalated?.data as { reason?: string } | undefined)?.reason)}`);
  for (const line of lines) console.log(line);
  return { recovers, stuck, lines };
}

if (process.argv[1] === import.meta.filename) await main();
