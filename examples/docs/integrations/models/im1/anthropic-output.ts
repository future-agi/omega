// The "What Anthropic receives" block: runs anthropic.ts against Anthropic's recorded replies (no key, no
// network) and prints each request as the vendor received it, then the answer and the usage.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withDefaultServerTools, withReplay } from "../../../_shared/replay-fetch.ts";
import { main as example } from "./anthropic.ts";
import { recordKeyHeaders, summarize } from "./wire-summary.ts";

export async function main(): Promise<string[]> {
  process.env.ANTHROPIC_API_KEY = "<ANTHROPIC_API_KEY>";
  const print = console.log;
  console.log = () => {};
  try {
    const keys = { seen: [] as Record<string, string | null>[] };
    const { result, requests } = await withReplay(withDefaultServerTools("anthropic/tool-call"), async () => {
      const recorder = recordKeyHeaders();
      keys.seen = recorder.seen;
      try {
        return await example();
      } finally {
        recorder.restore();
      }
    });
    const usage = `${result.usage?.inputTokens} input and ${result.usage?.outputTokens} output tokens`;
    return [...summarize(requests, keys.seen), `answer: ${result.content}`, `usage: ${usage} over ${requests.length} calls`];
  } finally {
    console.log = print;
    delete process.env.ANTHROPIC_API_KEY;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
