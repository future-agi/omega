import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stagedRuntimeLoads } from "./stage-npm.mjs";

test("stagedRuntimeLoads takes the files under node_runtime/ as the bridge's own, and refuses a load in them that nobody reviewed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-stage-node-bridge-"));
  try {
    await mkdir(path.join(dir, "node_runtime/adapters"), { recursive: true });
    // The line and the argument are those of a reviewed row; the file nobody named here loads nothing.
    await writeFile(path.join(dir, "node_runtime/runtime.mjs"), `${"\n".repeat(35)}await import(pathToFileURL(file).href);\n`, "utf8");
    await writeFile(path.join(dir, "node_runtime/adapters/vercel-ai.js"), 'export const load = (r) => r.resolve("ai");\n', "utf8");
    await writeFile(path.join(dir, "node_runtime/new-helper.mjs"), 'import path from "node:path";\nexport const name = path.basename;\n', "utf8");
    await writeFile(path.join(dir, "index.mjs"), 'export const ok = 1;\n', "utf8");

    const clean = await stagedRuntimeLoads(dir, { artifact: "cli" });
    // Reviewed loads and files without one must not fail, whatever the file is called.
    assert.ok(
      !clean.problems.some((p) => p.includes("node_runtime/")),
      `Unexpected node_runtime problems: ${clean.problems.join("\n")}`
    );

    // A file that nobody reviewed, and a load that moved in a reviewed one, must fail.
    await writeFile(path.join(dir, "node_runtime/rogue.mjs"), 'export const bad = (x) => import(x);\n', "utf8");
    const bad = await stagedRuntimeLoads(dir, { artifact: "cli" });
    assert.ok(
      bad.problems.some((p) => p.includes("node_runtime/rogue.mjs")),
      `Expected rogue node_runtime file to fail, got: ${bad.problems.join("\n")}`
    );
    await rm(path.join(dir, "node_runtime/rogue.mjs"));
    await writeFile(path.join(dir, "node_runtime/runtime.mjs"), "await import(anything);\n", "utf8");
    const changed = await stagedRuntimeLoads(dir, { artifact: "cli" });
    assert.ok(changed.problems.some((p) => p.includes("node_runtime/runtime.mjs")), changed.problems.join("\n"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
