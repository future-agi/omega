// The "From a spec file" variation: `omega framework bundle` writes the same layout as the code path,
// under `.omega/framework/<bundle id>/`, and checks it as it writes it.
import assert from "node:assert/strict";
import { copyFile, readFile, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "node:test";
import { BUNDLE_ARGS, SPEC, main } from "./cli-bundle.ts";
import { runOmega, tempProject } from "./run-omega.ts";

async function listFiles(dir: string, root = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, root)));
    else out.push(relative(root, full));
  }
  return out.sort();
}

test("the command prints where it wrote the manifest and that the bundle has no errors", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "Framework bundle written: .omega/framework/support-desk/omega.framework.json (4 file(s), 0 error(s), 0 warning(s))",
    "Inspect commands: omega framework commands .omega/framework/support-desk/omega.framework.json"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("it writes the same four files as prepareFramework, with the case as an eval case", async () => {
  const project = await tempProject();
  try {
    await copyFile(SPEC, join(project, "support.agent.json"));
    assert.equal(runOmega(BUNDLE_ARGS, project).code, 0);
    assert.deepEqual(await listFiles(join(project, ".omega/framework/support-desk")), [
      "agents/support.json",
      "evals/support-desk-support-agent-eval.json",
      "omega.framework.json",
      "optimizations/support-desk-support-agent-optimization.json"
    ]);
    const suite = JSON.parse(
      await readFile(join(project, ".omega/framework/support-desk/evals/support-desk-support-agent-eval.json"), "utf8")
    ) as { cases: { id: string; input: string; judges: unknown[] }[] };
    assert.deepEqual(suite.cases.map((item) => [item.id, item.input, item.judges]), [
      ["gift-return", "Can I return a gift?", [{ id: "expected-output", kind: "output.contains", params: { all: ["30 days"] } }]]
    ]);
    const manifest = JSON.parse(await readFile(join(project, ".omega/framework/support-desk/omega.framework.json"), "utf8")) as {
      name: string;
      version: string;
    };
    assert.deepEqual([manifest.name, manifest.version], ["Support Desk", "1.0.0"]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("--out-dir moves the bundle, and a spec with no --spec or --workflow is refused", async () => {
  const project = await tempProject();
  try {
    await copyFile(SPEC, join(project, "support.agent.json"));
    const moved = runOmega(["framework", "bundle", "--spec", "support.agent.json", "--out-dir", "dist/bundle"], project);
    assert.equal(moved.code, 0);
    assert.match(moved.stdout, /^Framework bundle written: dist\/bundle\/omega\.framework\.json/m);
    // With no --name, the bundle is named after the one agent.
    const manifest = JSON.parse(await readFile(join(project, "dist/bundle/omega.framework.json"), "utf8")) as { id: string; name: string };
    assert.deepEqual([manifest.id, manifest.name], ["support-framework", "Support Framework"]);

    const refused = runOmega(["framework", "bundle"], project);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /Usage: omega framework bundle --spec omega\.agent\.json/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
