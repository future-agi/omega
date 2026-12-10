import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDistribution, mapSpecifier, npmScope } from "./coordinates.mjs";
import { lintStagedText, stageLibrary } from "./stage-npm.mjs";

const dist = loadDistribution();

async function write(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

test("runtime metadata that names a shipped package stages lint-clean under the published name", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "omega-stage-guidance-"));
  try {
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    const pkg = path.join(repo, "packages", "core");
    await write(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/core", version: "0.0.1", private: true, type: "module", description: "Core.", license: "Apache-2.0", files: ["dist", "README.md", "LICENSE"], exports: { ".": "./dist/index.js" } }));
    await write(path.join(pkg, "README.md"), "# @omega/core\n\nCore.\n\n## Limitations\n\nCaller-owned configuration.\n");
    await write(path.join(pkg, "dist", "index.js"), 'export function metadata() {\n  return { provider: { id: "room", package: "@omega/core", scope: "@omega/core" } };\n}\n');
    const result = await stageLibrary(dist, { repoRoot: repo, workspaceName: "@omega/core", version: "1.2.3", outDir: path.join(repo, "out") });
    const staged = await readFile(path.join(result.stageDir, "dist", "index.js"), "utf8");
    assert.ok(staged.includes(`package: "${mapSpecifier(dist, "@omega/core")}"`), staged);
    assert.ok(staged.includes('scope: "@omega/core"'), "a label under another key is data and stays");
    assert.deepEqual(await lintStagedText(result.stageDir, { workspace: "@omega/core", scope: npmScope(dist) }), []);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
