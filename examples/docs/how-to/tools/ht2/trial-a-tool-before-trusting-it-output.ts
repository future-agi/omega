// The command behind the "Trial a tool before trusting it" page's check. Admission runs the probes
// as real `node` subprocesses and needs no model. The agent step runs against two recorded OpenAI
// replies (no key, no network). The governed runtime keeps its ledger in a temporary directory.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/trial-a-tool-before-trusting-it-output.ts
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./trial-a-tool-before-trusting-it.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(
    MODEL,
    { id: "01", toolCalls: [{ id: "call_1", name: "slugify", arguments: { text: "Release Notes: 2.4" } }] },
    { tools: ["slugify"] }
  ),
  replyExchange(MODEL, { id: "02", text: "release-notes-2-4" }, { toolResultIncludes: ["release-notes-2-4"] })
];

export async function main() {
  // The probe workspaces go under the OS temp directory, which the local provider refuses when it is
  // a symlink (macOS /tmp when TMPDIR is unset). Point TMPDIR at its real path first.
  process.env.TMPDIR = realpathSync(tmpdir());
  const rootDir = await mkdtemp(join(realpathSync(tmpdir()), "omega-howto-trial-"));
  try {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => example(rootDir));
    return { ...result, requests, rootDir };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
