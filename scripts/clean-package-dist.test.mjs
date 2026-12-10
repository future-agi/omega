import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "clean-package-dist.mjs");

function withTemporaryDirectory(run) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-clean-dist-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("removes only the current named package's dist directory", () => {
  withTemporaryDirectory((root) => {
    const outside = path.join(root, "outside.txt");
    mkdirSync(path.join(root, "dist", "stale"), { recursive: true });
    writeFileSync(path.join(root, "package.json"), '{"name":"@fixture/package"}\n');
    writeFileSync(path.join(root, "dist", "stale", "private.js"), "export {};\n");
    writeFileSync(outside, "keep\n");

    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(path.join(root, "dist")), false);
    assert.equal(existsSync(outside), true);
  });
});

test("fails closed before deleting output when package.json is missing", () => {
  withTemporaryDirectory((root) => {
    mkdirSync(path.join(root, "dist"), { recursive: true });
    writeFileSync(path.join(root, "dist", "keep.js"), "export {};\n");

    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /valid package\.json/);
    assert.equal(existsSync(path.join(root, "dist", "keep.js")), true);
  });
});
