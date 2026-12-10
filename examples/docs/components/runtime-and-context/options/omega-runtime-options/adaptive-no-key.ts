// Run adaptive.ts once per helper with no API key, and print where each one showed up: the first
// request that carried its hint, or the trace events it recorded.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { HELPERS, main as example } from "./adaptive.ts";

const check = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name: "fetch_status", arguments: {} }] });

export const RECORDED: readonly ReplayExchange[] = [
  check("01"),
  check("02"),
  check("03"),
  replyExchange(MODELS.openai, { id: "04", text: "Yes, it is up." })
];

const TRACE_PREFIX: Record<string, string> = { embodiment: "embodiment.", contextManager: "context." };

export async function main() {
  const lines: string[] = [];
  for (const helper of Object.keys(HELPERS) as (keyof typeof HELPERS)[]) {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => example(helper));
    const prefix = TRACE_PREFIX[helper];
    if (prefix !== undefined) {
      const kinds = [...new Set(result.trace.events.map((e) => e.kind))].filter((k) => k.startsWith(prefix));
      lines.push(`${helper.padEnd(15)} trace: ${kinds.join(", ")}`);
      continue;
    }
    const at = requests.findIndex((r) => /\[[A-Z-]+\]/.test([r.view.system, ...r.view.messages.map((m) => m.text)].join("\n")));
    const text = [requests[at]!.view.system, ...requests[at]!.view.messages.map((m) => m.text)].join("\n");
    lines.push(`${helper.padEnd(15)} hint ${text.match(/\[[A-Z-]+\]/)![0]} in request ${at + 1}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
