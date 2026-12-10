import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("documents the conditions for a rewind to cause repeat summarization", async () => {
  const audit = await readFile(new URL("../../../docs/programs/memory-eval/levers/LEVER-ctx6-AUDIT.md", import.meta.url), "utf8");
  expect(audit).toMatch(/edits call no model/i);
  expect(audit).toMatch(/rewind restores.*snapshot when all.*covered messages survive/i);
  expect(audit).toMatch(/over-budget append can repeat summarization only if no usable snapshot was restored/i);
});
