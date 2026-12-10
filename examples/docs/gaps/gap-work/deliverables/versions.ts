// Edit a deliverable in place: saving an edited spec with `parentId` stores a new version with a
// new id, keeps the lineage, and `compare` reports what changed as JSON Pointer paths.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createProviderFromModel,
  sheetGenerator
} from "@omega/core";

export async function main() {
  const registry = createDeliverableRegistry();
  registry.register(sheetGenerator);
  const store = createDeliverableStore({
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "versions-")) }),
    registry,
    gemini: createProviderFromModel("openai:gpt-4o-mini"),
    now: () => "2026-09-27T00:00:00.000Z"
  });

  const budget = (hosting: number) => ({
    version: "omega-sheet-spec/v1",
    title: "Q4 budget",
    sheets: [{
      name: "Budget",
      columns: [{ header: "Line", type: "text" }, { header: "USD", type: "currency", unit: "$" }],
      rows: [["Hosting", hosting], ["Support", 1200], ["Total", "=SUM(B2:B3)"]]
    }]
  });
  const v1 = await store.create({ kind: "sheet", spec: budget(4000) });
  const v2 = await store.create({ kind: "sheet", spec: budget(3500), parentId: v1.id }); // (1)

  const history = await store.versions(v2.id);
  console.log(`versions: ${history.total}, root ${history.rootId === v1.id ? "is v1" : "?"}`);
  const diff = await store.compare({ baseId: v1.id, targetId: v2.id }); // (2)
  for (const change of diff.changes) {
    const { before, after } = change;
    console.log(`${change.operation} ${change.path}: ${before?.value} -> ${after?.value}`);
  }
  const csv = new TextDecoder().decode((await store.export(v2.id, "csv")).bytes);
  console.log(csv.trim().split("\n").at(-1));
  return { v1, v2, history, diff };
}

if (process.argv[1] === import.meta.filename) await main();
