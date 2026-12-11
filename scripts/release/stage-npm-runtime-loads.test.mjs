import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stagedRuntimeLoads } from "./stage-npm.mjs";

test("stagedRuntimeLoads skips allowed node-bridge files under node_runtime/ for CLI while still rejecting unknown files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-stage-node-bridge-"));
  try {
    await mkdir(path.join(dir, "node_runtime/adapters"), { recursive: true });
    await writeFile(path.join(dir, "node_runtime/runtime.mjs"), 'export async function load(f) { return import(f); }\n', "utf8");
    await writeFile(path.join(dir, "node_runtime/adapters/vercel-ai.js"), 'export const load = (r) => r.resolve("ai");\n', "utf8");
    await writeFile(path.join(dir, "index.mjs"), 'export const ok = 1;\n', "utf8");

    const clean = await stagedRuntimeLoads(dir, { artifact: "cli" });
    // Allowed node_runtime/* files must not trigger computed-import or bare-specifier failures.
    assert.ok(
      !clean.problems.some((p) => p.includes("node_runtime/")),
      `Unexpected node_runtime problems: ${clean.problems.join("\n")}`
    );

    // A rogue JS file under node_runtime/ is NOT classified as node-bridge, so its dynamic import must still fail.
    await writeFile(path.join(dir, "node_runtime/rogue.mjs"), 'export const bad = (x) => import(x);\n', "utf8");
    const bad = await stagedRuntimeLoads(dir, { artifact: "cli" });
    assert.ok(
      bad.problems.some((p) => p.includes("node_runtime/rogue.mjs")),
      `Expected rogue node_runtime file to fail, got: ${bad.problems.join("\n")}`
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
