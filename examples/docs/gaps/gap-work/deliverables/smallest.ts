// Components "Deliverables", smallest working example: register an engine, create a deliverable,
// and read it back. Its id is the hash of its content, so the same spec always has the same id.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeDeliverableId,
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createPassthroughGenerator,
  createProviderFromModel
} from "@omega/core";

export async function main() {
  const registry = createDeliverableRegistry();
  registry.register(createPassthroughGenerator("doc")); // (1)

  const store = createDeliverableStore({
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "deliverables-")) }), // (2)
    registry,
    gemini: createProviderFromModel("openai:gpt-4o-mini"), // (3)
    now: () => "2026-09-27T00:00:00.000Z"
  });

  const prompt = "Weekly status for the platform team";
  const created = await store.create({ kind: "doc", prompt });
  console.log(`id:     ${created.id}`);
  console.log(`title:  ${created.title}`);
  console.log(`html:   ${created.html?.length} bytes, no external files`);
  const recomputed = computeDeliverableId("doc", created.spec);
  console.log(`id is the content hash: ${recomputed === created.id}`);

  const read = await store.get(created.id); // (4)
  const file = await store.export(created.id);
  console.log(`read back: "${read.title}", exported as ${file.filename}`);
  return { created, read, file };
}

if (process.argv[1] === import.meta.filename) await main();
