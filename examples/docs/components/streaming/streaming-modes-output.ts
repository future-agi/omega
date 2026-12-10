// The output block under `streaming`: runs streaming-modes.ts four ways against a recorded OpenAI
// reply and the built-in echo model (no key, no network), and prints what each way sent and saw.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { RuntimeStreamingMode } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./streaming-modes.ts";

const ANSWER = "Lisbon is the capital of Portugal.";
/** The kinds in order, repeats counted, with the provider's raw chunks counted apart. */
function short(kinds: string[]): string {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind.replace("model.stream.", ""), (counts.get(kind.replace("model.stream.", "")) ?? 0) + 1);
  const raw = counts.get("raw") ?? 0;
  counts.delete("raw");
  const listed = [...counts].map(([kind, count]) => (count > 1 ? `${kind} x${count}` : kind)).join(", ") || "(none)";
  return raw > 0 ? `${listed} (+${raw} raw)` : listed;
}

async function openai(mode: RuntimeStreamingMode): Promise<string> {
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: ANSWER })] }, () =>
    example(mode)
  );
  const streamed = requests[0]!.body.stream === true ? "streaming request" : "plain request";
  return `openai ${mode.padEnd(8)} ${streamed.padEnd(17)} events: ${short(result.kinds)}`;
}

async function echo(mode: RuntimeStreamingMode): Promise<string> {
  try {
    const result = await example(mode, "echo");
    return `echo   ${mode.padEnd(8)} ${"no request".padEnd(17)} events: ${short(result.kinds)}`;
  } catch (error) {
    return `echo   ${mode.padEnd(8)} refused: ${(error as Error).message}`;
  }
}

export async function main(): Promise<string[]> {
  return [await openai("auto"), await openai("off"), await openai("required"), await echo("auto"), await echo("required")];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
