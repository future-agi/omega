import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// A paired source-install check can point these same tests at a baseline checkout.
const root = process.env.OMEGA_BIN_TEST_ROOT ?? fileURLToPath(new URL("../", import.meta.url));
const packages = readdirSync(path.join(root, "packages")).flatMap((name) => {
  const dir = path.join(root, "packages", name);
  const manifestPath = path.join(dir, "package.json");
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  return manifest.bin ? [{ dir, manifest }] : [];
});

for (const { dir, manifest } of packages) {
  for (const [name, bin] of Object.entries(manifest.bin)) {
    test(`${name}: installable without a build, with a package-local launcher`, (t) => {
      assert.match(bin, /^(\.\/)?bin\/[^/]+\.mjs$/);
      const launcher = path.join(dir, bin);
      assert.ok(existsSync(launcher), `${bin} must exist before install`);
      assert.match(readFileSync(launcher, "utf8"), /^#!\/usr\/bin\/env node\n/);
      assert.notEqual(statSync(launcher).mode & 0o111, 0, "launcher must be executable");
      assert.ok(manifest.files.includes("bin"), "release staging must include launchers");
      const scratch = mkdtempSync(path.join(tmpdir(), "omega bin "));
      t.after(() => rmSync(scratch, { recursive: true, force: true }));
      cpSync(path.join(dir, "bin"), path.join(scratch, "bin"), { recursive: true });
      const entry = path.join(scratch, bin);
      const unbuilt = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
      assert.equal(unbuilt.status, 1);
      assert.equal(unbuilt.stdout, "");
      assert.match(unbuilt.stderr, /not built.*pnpm build/);
      assert.doesNotMatch(unbuilt.stderr, /ERR_MODULE_NOT_FOUND|at file:/);
    });

    test(`${name}: preserves argv, cwd, environment, stdin and exit status`, (t) => {
      const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omega bin ")));
      t.after(() => rmSync(scratch, { recursive: true, force: true }));
      cpSync(path.join(dir, "bin"), path.join(scratch, "bin"), { recursive: true });
      writeFileSync(path.join(scratch, "package.json"), '{"type":"module"}\n');
      mkdirSync(path.join(scratch, "dist"));
      const source = readFileSync(path.join(dir, bin), "utf8");
      const target = source.match(/await import\("(\.\.\/dist\/[^"/]+\.js)"\)/)?.[1];
      assert.ok(target, "use a literal package-local import, checked by release tooling");
      const dist = path.resolve(scratch, "bin", target);
      writeFileSync(dist, `import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
if (process.argv[1] !== fileURLToPath(import.meta.url)) throw new Error("main guard did not run");
console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), marker: process.env.OMEGA_BIN_FIXTURE, input: readFileSync(0, "utf8") }));
process.exitCode = 23;
`);
      const entry = path.join(scratch, bin);
      chmodSync(entry, 0o755);
      const run = spawnSync(process.execPath, [entry, "argument with spaces", "--flag=value", ""], {
        cwd: scratch, env: { ...process.env, OMEGA_BIN_FIXTURE: "present" }, input: "stdin fixture\n", encoding: "utf8"
      });
      assert.ifError(run.error);
      assert.equal(run.status, 23);
      assert.equal(run.stderr, "");
      assert.deepEqual(JSON.parse(run.stdout), {
        args: ["argument with spaces", "--flag=value", ""], cwd: scratch, marker: "present", input: "stdin fixture\n"
      });
      writeFileSync(dist, 'import "./missing-dependency.js";\n');
      const broken = spawnSync(process.execPath, [entry], { encoding: "utf8" });
      assert.equal(broken.status, 1);
      assert.match(broken.stderr, /ERR_MODULE_NOT_FOUND.*|Cannot find module/);
      assert.match(broken.stderr, /missing-dependency/);
      assert.doesNotMatch(broken.stderr, /not built|pnpm build/);
      writeFileSync(dist, 'throw new Error("actual runtime failure");\n');
      const runtime = spawnSync(process.execPath, [entry], { encoding: "utf8" });
      assert.equal(runtime.status, 1);
      assert.match(runtime.stderr, /actual runtime failure/);
      assert.doesNotMatch(runtime.stderr, /not built|pnpm build/);
      if (process.platform !== "win32") {
        writeFileSync(dist, 'process.kill(process.pid, "SIGTERM");\n');
        const signal = spawnSync(process.execPath, [entry], { encoding: "utf8" });
        assert.equal(signal.signal, "SIGTERM");
      }
    });
  }
}

test("the workspace has bin-bearing packages", () => assert.ok(packages.length > 0));
