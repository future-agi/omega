// The deliverables page, live: the doc engine with a real model. The model writes the document's
// blocks, the store keeps it under its content hash, and it exports as Markdown.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/deliverables/deliverables.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArtifactFs, createDeliverableRegistry, createDeliverableStore, docGenerator } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model writes a doc deliverable that exports as Markdown", { skip: live.skip }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "doc-engine-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = createDeliverableRegistry();
  registry.register(docGenerator);
  const store = createDeliverableStore({ artifactFs: createArtifactFs({ root }), registry, gemini: live.provider! });

  const doc = await store.create({
    kind: "doc",
    prompt: "A one-page brief on moving our job queue from cron to durable runs",
    options: { docType: "brief", audience: "platform team", sections: 2 }
  });
  const spec = doc.spec as { blocks: { kind: string }[] };
  const markdown = await store.export(doc.id, "md");
  const text = new TextDecoder().decode(markdown.bytes);

  liveLog(`model: ${live.label}`);
  liveLog(`id:     ${doc.id.slice(0, 19)}...`);
  liveLog(`title:  ${doc.title}`);
  liveLog(`blocks: ${spec.blocks.map((block) => block.kind).join(", ")}`);
  liveLog(`export: ${markdown.filename}, ${markdown.mime}, first line "${text.split("\n")[0]}"`);
  assert.ok(doc.title.length > 0);
  assert.ok(spec.blocks.length >= 2);
  assert.match(markdown.mime, /^text\/markdown/);
  assert.ok(text.startsWith("# "), "the Markdown export opens with the title");
  assert.equal((await store.get(doc.id))?.id, doc.id, "the store returns the deliverable by its id");
});
