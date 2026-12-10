// Run communication.ts with no API key (one recorded OpenAI reply per agent step) in a new
// directory, then run `omega trace communication-summary` and `communication-review --check` on the
// trace file it wrote. Prints the commands' output.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { omega } from "./cli.ts";
import { main as example } from "./communication.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Sorry for the delay; your parcel ships today." }),
  replyExchange(MODELS.openai, { id: "02", text: "Sorry: your parcel ships today." })
];

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-trace-"));
  try {
    const traceFile = join(dir, ".omega", "traces.json");
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(traceFile));
    const summary = omega(["trace", "communication-summary", "--trace-file", ".omega/traces.json"], dir);
    const review = omega(["trace", "communication-review", "--trace-file", ".omega/traces.json", "--check"], dir);
    console.log(`$ omega trace communication-summary --trace-file .omega/traces.json`);
    console.log(summary.stdout.trimEnd());
    console.log(`$ omega trace communication-review --trace-file .omega/traces.json --check`);
    console.log(review.stdout.trimEnd());
    console.log(`(exit code ${review.status})`);
    return { run: result, summary, review };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
