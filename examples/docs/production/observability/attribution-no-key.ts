// Run attribution.ts with no API key (one recorded OpenAI reply per run) in a new directory, then
// `omega attribute --trace run-output.json`. Prints the command's output with the ids, which differ
// on every run, replaced by <id> (and the fingerprint by <fingerprint>), so the page can show it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { omega } from "./cli.ts";
import { main as example } from "./attribution.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Noted." }),
  replyExchange(MODELS.openai, { id: "02", text: "You live in Lisbon." })
];

/** Replaces the per-run ids and the fingerprint in `omega attribute` output with stable markers. */
export function redactIds(text: string): string {
  return text
    .replace(/\b(run|trace|mem|evt)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "$1_<id>")
    .replace(/\b(ca-[a-z_]+)-[0-9a-f]{16}\b/g, "$1-<id>")
    .replace(/^(fingerprint {2})[0-9a-f]{64}$/m, "$1<fingerprint>");
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-attribute-"));
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(join(dir, "run-output.json")));
    const run = omega(["attribute", "--trace", "run-output.json"], dir);
    console.log("$ omega attribute --trace run-output.json");
    console.log(redactIds(run.stdout.trimEnd()));
    return { output: result, run };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
