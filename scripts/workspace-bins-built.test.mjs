import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Run after a clean install and build, WITHOUT reinstalling. Exercise the links
// pnpm created before dist existed, not only `node packages/.../dist/*.js`.
const root = fileURLToPath(new URL("../", import.meta.url));
const dirs = [root, ...readdirSync(path.join(root, "packages")).map((name) => path.join(root, "packages", name))];
const env = { ...process.env, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", OMEGA_FI_TRACING: "off", NO_COLOR: "1" };
const cleanStderr = (text) => text.replace(/\(node:\d+\)/g, "(node:PID)");
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, stderr: cleanStderr(result.stderr) };
};

for (const dir of dirs.slice(1)) {
  if (!existsSync(path.join(dir, "package.json"))) continue;
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  for (const [name, bin] of Object.entries(manifest.bin ?? {})) {
    test(`${name}: installed link runs the built command and preserves failures`, () => {
      const launcher = path.join(dir, bin);
      const target = readFileSync(launcher, "utf8").match(/await import\("(\.\.\/dist\/[^"/]+\.js)"\)/)?.[1];
      assert.ok(target);
      const dist = path.resolve(path.dirname(launcher), target);
      const links = dirs.map((parent) => path.join(parent, "node_modules", ".bin", name)).filter(existsSync);
      assert.ok(links.length > 0, `pnpm must have linked ${name} during install`);
      const direct = run(process.execPath, [dist, "--help"]);
      assert.equal(direct.status, 0, JSON.stringify(direct));
      assert.ok(direct.stdout.trim(), "help must actually execute, not silently import the module");
      assert.deepEqual(run(process.execPath, [launcher, "--help"]), direct);
      // Every existing link must work without the second install old dist bins needed.
      for (const link of links) assert.deepEqual(run(link, ["--help"]), direct, link);
      const invalidArgs = name === "omega-memory-eval" ? ["--store", "__invalid__"] : ["__omega_bin_invalid_command__"];
      const bad = run(process.execPath, [dist, ...invalidArgs]);
      assert.notEqual(bad.status, 0, "the negative control must fail");
      assert.deepEqual(run(links[0], invalidArgs), bad);
    });
  }
}
