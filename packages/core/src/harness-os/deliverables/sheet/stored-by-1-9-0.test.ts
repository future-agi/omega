import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createArtifactFs } from "../../artifact/index.js";
import { createDeliverableRegistry } from "../registry.js";
import { createDeliverableStore } from "../store.js";
import { sheetGenerator } from "./generator.js";

/** The file that the npm package 1.9.0 wrote into a store folder, and what it wrote into the CSV file for it. */
const ID = "sha256-ae904adc65da109fbe153cf972737403ed93651900dc160fa394c862c68fa29b";
const STORED = {
  kind: "sheet",
  spec: {
    metadata: { generator: "stub", prompt: "x" },
    sheets: [
      {
        columns: [
          { header: "Task", type: "text" },
          { header: "Done", type: "text" },
          { header: "Share", type: "percent" },
        ],
        name: "Done",
        rows: [
          ["a", true, "=SUM(B2:B4)/3"],
          ["b", true, "=AVERAGE(B2:B4)"],
          ["c", false, "=COUNT(B2:B4)"],
          ["All", "=SUM(B2:B4)", null],
        ],
      },
      {
        columns: [
          { header: "In", type: "currency", unit: "$" },
          { header: "Out", type: "currency", unit: "$" },
          { header: "2025", type: "currency", unit: "$" },
        ],
        name: "Year",
        rows: [
          [1000, 200, "=C1+A2-B2"],
          [500, 5, "=C2+A3-B3"],
          [300, 100, "=C3+A4-B4"],
        ],
      },
      {
        columns: [
          { header: "Item", type: "text" },
          { header: "Amount", type: "currency", unit: "$" },
        ],
        name: "Space",
        rows: [
          ["a", 1200],
          ["b", 300],
          ["Total", "=SUM(B2:B3)"],
          ["Tax", "=B4*10%"],
        ],
      },
    ],
    title: "Old",
    version: "omega-sheet-spec/v1",
  },
};
const PUBLISHED_CSV = [
  "# Done",
  "Task,Done,Share",
  "a,TRUE,0.666666666667",
  "b,TRUE,0.666666666667",
  "c,FALSE,3",
  "All,2,",
  "",
  "# Year",
  "In,Out,2025",
  "1000,200,800",
  "500,5,1295",
  "300,100,1495",
  "",
  "# Space",
  "Item,Amount",
  "a,1200",
  "b,300",
  "Total,1500",
  "Tax,150",
];

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-sheet-store-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("gives a sheet that 1.9.0 stored the same values under the same id", async () => {
  const hash = ID.slice("sha256-".length);
  await mkdir(path.join(root, hash.slice(0, 2)));
  await writeFile(path.join(root, hash.slice(0, 2), hash), JSON.stringify(STORED, null, 2));
  const registry = createDeliverableRegistry();
  registry.register(sheetGenerator);
  const store = createDeliverableStore({ artifactFs: createArtifactFs({ root }), registry });

  expect((await store.get(ID)).id).toBe(ID);
  const csv = await store.export(ID, "csv");
  expect(Buffer.from(csv.bytes).toString().split("\r\n")).toEqual(PUBLISHED_CSV);
});
