// The report must group by subtask even when the planner names a subtask with several words
// ("Implement slugify helper"), as real models do. Found by running the showcase on live models.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { report, teamLog } from "./trace.ts";

test("report groups a multi-word subtask name", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    writeFileSync(file, "");
    const log = teamLog(file, "1");
    log({ node: "plan", kind: "plan", text: ["Implement slugify helper", "engineer", "src/slugify.js"].join("\t") });
    log({ node: "Implement slugify helper", kind: "spend", text: "0.001" });
    log({ node: "Implement slugify helper", kind: "ci", text: "ci test/slugify.test.js 3/3 -> pass" });
    const lines = report(dir);
    assert.ok(lines.includes("  Implement slugify helper engineer   src/slugify.js"), lines.join("\n"));
    assert.ok(lines.includes("  run 1  ci test/slugify.test.js 3/3 -> pass"), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith("  budget:Implement slugify helper") && l.includes("1 call ")), lines.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
