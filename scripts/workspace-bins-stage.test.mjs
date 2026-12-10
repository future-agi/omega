import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadDistribution } from "./release/coordinates.mjs";
import { stageLibrary, stagedRuntimeLoads } from "./release/stage-npm.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const distribution = loadDistribution();
for (const name of readdirSync(path.join(root, "packages"))) {
  const dir = path.join(root, "packages", name);
  if (!existsSync(path.join(dir, "package.json"))) continue;
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  // The bundled CLI has its own launcher and stageCli tests; it never uses stageLibrary.
  if (!manifest.bin || manifest.name === distribution.ship.cli) continue;
  test(`${manifest.name}: release staging includes standalone bin launchers`, async (t) => {
    const scratch = mkdtempSync(path.join(tmpdir(), "omega-bin-stage-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const pkg = path.join(scratch, "packages", name);
    mkdirSync(path.join(pkg, "dist"), { recursive: true });
    cpSync(path.join(dir, "bin"), path.join(pkg, "bin"), { recursive: true });
    writeFileSync(path.join(scratch, "LICENSE"), "Apache-2.0\n");
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ ...manifest, dependencies: {} }));
    for (const bin of Object.values(manifest.bin)) {
      const target = readFileSync(path.join(dir, bin), "utf8").match(/await import\("(\.\.\/dist\/[^"/]+\.js)"\)/)?.[1];
      assert.ok(target);
      writeFileSync(path.resolve(pkg, "bin", target), 'console.log("staged command executed");\n');
    }
    const staged = await stageLibrary(distribution, { repoRoot: scratch, workspaceName: manifest.name, version: "0.0.1", outDir: path.join(scratch, "stage") });
    const shipped = JSON.parse(readFileSync(path.join(staged.stageDir, "package.json"), "utf8"));
    assert.ok(shipped.files.includes("bin"));
    assert.deepEqual(shipped.bin, manifest.bin);
    assert.deepEqual((await stagedRuntimeLoads(staged.stageDir, { artifact: manifest.name })).problems, []);
    for (const bin of Object.values(shipped.bin)) {
      const run = spawnSync(process.execPath, [path.join(staged.stageDir, bin)], { cwd: scratch, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, "staged command executed\n");
    }
  });
}
