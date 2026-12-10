// Tutorial "Build a governed coding agent", step 4: read the process's approval decisions back from
// the governed memory log. The log lives under the harness root, so a harness started again on the
// same root reads the same entries; a stopped harness refuses to read at all.
import { join } from "node:path";
import { defineCoder, startHarness } from "./03-governed.ts";
import { createProject, tempDir } from "./project.ts";

export async function main(model = "openai:gpt-4o-mini", home = tempDir("omega-coder-")) {
  const project = await createProject(join(home, "project"));
  const harness = await startHarness(home);
  const run = await defineCoder(harness, project, model).start();
  const scope = run.value!.scope; // (1)

  const trail = harness.defineMemoryView({ id: "coder-audit", scope }); // (2)
  console.log(`audit trail: ${trail.entries().length} entries`);
  for (const entry of trail.entries()) console.log(`  ${entry.text}`);

  await harness.stop();
  try {
    trail.entries(); // (3)
  } catch (error) {
    console.log(`after stop: ${(error as Error).name} (${(error as { code?: string }).code})`);
  }

  const rebooted = await startHarness(home); // (4)
  const replayed = rebooted.defineMemoryView({ id: "coder-audit", scope }).entries();
  console.log(`after a restart: ${replayed.length} entries`);
  await rebooted.stop();
  return { run, replayed, home };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
