// The command behind the smallest, brain, stores and capabilities output blocks of the
// persistent-mind page: it runs the named example in a new empty directory and removes the
// directory afterwards. brain-durable, brain-layered and brain-lifecycle run one part of brain.ts,
// for the output block under each of its three code blocks.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/mind/output.ts <smallest|brain|brain-durable|brain-layered|brain-lifecycle|stores|capabilities>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as brain, durable, layered, lifecycle } from "./brain.ts";
import { main as capabilities } from "./capabilities.ts";
import { main as smallest } from "./smallest.ts";
import { main as stores } from "./stores.ts";

const EXAMPLES = {
  smallest,
  brain,
  "brain-durable": durable,
  "brain-layered": () => layered(),
  "brain-lifecycle": () => lifecycle(),
  stores,
  capabilities
};
type Example = keyof typeof EXAMPLES;

export async function main(which: Example) {
  const dir = mkdtempSync(join(tmpdir(), "mind-"));
  try {
    return await EXAMPLES[which](dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const which = process.argv[2] ?? "smallest";
  await main(which in EXAMPLES ? (which as Example) : "smallest");
}
