// The command behind the held-out eval output block: held-out-eval.ts twice, against recorded
// OpenAI replies. In the first run the answer changes with the skill; in the second it does not.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/it1/skills/options/held-out-eval-output.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { HELD_OUT_GAIN, HELD_OUT_NO_GAIN } from "../replies.ts";
import { main as example } from "./held-out-eval.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-held-out-"));
  const runs = [];
  try {
    for (const [label, exchanges] of [["with a gain", HELD_OUT_GAIN], ["with no gain", HELD_OUT_NO_GAIN]] as const) {
      const run = await withReplay({ exchanges }, () => example(join(dir, label.replaceAll(" ", "-"))));
      const { admission } = run.result;
      const receipt = admission.decision?.groundTruthReceipts[0];
      const probe = receipt?.checks.find((check) => check.id === "probe:late-refund");
      console.log(`${label}: admitted=${admission.admitted}`);
      console.log(`  probe: ${probe?.summary}`);
      console.log(`  decision: ${admission.decision?.decision} (producer ${admission.decision?.subject.processRef?.agentId})`);
      console.log(`  reason: ${admission.reason}`);
      runs.push(run);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
