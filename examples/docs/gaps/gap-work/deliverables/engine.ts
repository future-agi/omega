// A real engine: the doc engine asks a model for a structured document, normalizes the reply
// into a DocSpec, renders it, and the store content-addresses it. Any model provider works.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createProviderFromModel,
  docGenerator
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const registry = createDeliverableRegistry();
  registry.register(docGenerator);
  const store = createDeliverableStore({
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "doc-engine-")) }),
    registry,
    gemini: createProviderFromModel(model), // (1)
    now: () => "2026-09-27T00:00:00.000Z"
  });

  const doc = await store.create({
    kind: "doc",
    prompt: "A one-page brief on moving our job queue from cron to durable runs",
    options: { docType: "brief", audience: "platform team", sections: 2 } // (2)
  });
  const spec = doc.spec as { blocks: { kind: string }[] };
  console.log(`title:  ${doc.title}`);
  console.log(`blocks: ${spec.blocks.map((block) => block.kind).join(", ")}`);
  console.log(`model:  ${doc.meta.model}`);

  const markdown = await store.export(doc.id, "md"); // (3)
  console.log(`export: ${markdown.filename}, ${markdown.mime}`);
  console.log(new TextDecoder().decode(markdown.bytes).split("\n")[0]);
  return doc;
}

if (process.argv[1] === import.meta.filename) await main();
