// The "Check that it works" command of the Version prompts how-to. In a temporary store it captures
// version 1, publishes version 2, runs the latest, rolls back by pinning version 1, and lists the
// history with `omega prompt list`. Model replies are recorded OpenAI replies. From the repository
// root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { diffPromptVersions } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { captureCurrent, main as run, publishEdit } from "./version-prompts.ts";

export const OMEGA_CLI = fileURLToPath(new URL("../../../../../packages/cli/dist/index.js", import.meta.url));
export const V1_TEMPLATE = "Say which team should handle the ticket and why, in one sentence.";
export const V2_TEMPLATE = "Reply with exactly one word: billing, bug or other.";
export const SENTENCE = "Billing should take this one: the customer was charged twice.";

/** One model turn that must have been shown `template` as its system prompt. */
function answer(template: string, text: string, id: string) {
  return { exchanges: [replyExchange(MODELS.openai, { id, text }, { system: template })] };
}

/**
 * Run `omega prompt <args>` with no network, in `home`, which is also its home directory. Without
 * `--store`, the CLI reads `.omega/prompts.json` in that directory.
 */
export function omegaPrompt(args: readonly string[], home: string) {
  const result = spawnSync(process.execPath, [OMEGA_CLI, "prompt", ...args], {
    cwd: home,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: home, OMEGA_NO_UPDATE_CHECK: "1" }
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Run the whole task in a temporary directory and return what each step produced. */
export async function runChecked() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-prompts-"));
  const store = join(dir, "prompts.json");
  try {
    const v1 = await captureCurrent(store);
    const v2 = await publishEdit(store);
    const diff = diffPromptVersions(v1, v2);
    const latest = await withReplay(answer(V2_TEMPLATE, "billing", "01"), () => run(store, undefined));
    const rolledBack = await withReplay(answer(V1_TEMPLATE, SENTENCE, "02"), () => run(store, v1.id));
    const list = omegaPrompt(["list", "--store", store], dir);
    const cliDiff = omegaPrompt(["diff", "--from", v1.id, "--to", v2.id, "--store", store], dir);
    return { v1, v2, diff, latest, rolledBack, list, cliDiff };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main() {
  const check = await runChecked();
  console.log("$ omega prompt list");
  process.stdout.write(check.list.stdout);
  console.log(`$ omega prompt diff --from ${check.v1.id} --to ${check.v2.id}`);
  process.stdout.write(check.cliDiff.stdout);
  return check;
}

if (process.argv[1] === import.meta.filename) await main();
