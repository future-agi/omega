import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { publishStagedDist, withFilesystemRetry } from "./lib/dist-publish.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const buildScript = path.join(scriptsDir, "build-package-dist.mjs");

function withTemporaryDirectory(run) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-dist-publish-"));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The async sibling: `withTemporaryDirectory` deletes on return, which for an async callback is
 * before it has done anything. */
async function withTemporaryDirectoryAsync(run) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-dist-publish-"));
  try {
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function write(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

test("publishes every staged file and drops the ones the new build no longer produces", () => {
  withTemporaryDirectory((root) => {
    const dist = path.join(root, "dist");
    const staging = path.join(root, ".dist-staging-1");
    write(path.join(dist, "index.js"), "export const v = 1;\n");
    write(path.join(dist, "nested", "old.js"), "export const gone = true;\n");
    write(path.join(staging, "index.js"), "export const v = 2;\n");
    write(path.join(staging, "nested", "new.js"), "export const fresh = true;\n");

    const result = publishStagedDist({ stagingDir: staging, distDir: dist });

    assert.equal(readFileSync(path.join(dist, "index.js"), "utf8"), "export const v = 2;\n");
    assert.equal(existsSync(path.join(dist, "nested", "new.js")), true);
    assert.equal(existsSync(path.join(dist, "nested", "old.js")), false, "a stale file must be removed");
    assert.equal(existsSync(staging), false, "staging must not survive a publish");
    assert.equal(result.published, 2);
    assert.deepEqual(result.staleFiles, [path.join("nested", "old.js")]);
  });
});

/**
 * THE ATOMICITY SIGNATURE.
 *
 * A file replaced by `rename` gets a NEW inode, so a reader that already opened the old path keeps
 * reading the old bytes — its descriptor still points at the file it opened. A file replaced by
 * writing in place would show the reader the new bytes, or a torn mixture. Asserting the descriptor
 * still yields the OLD content is therefore a direct assertion that publishing renames, which is the
 * whole reason a concurrent importer never sees a missing module (OMEGA-QA-022).
 */
test("replaces by rename, so an already-open reader keeps a whole file", () => {
  withTemporaryDirectory((root) => {
    const dist = path.join(root, "dist");
    const staging = path.join(root, ".dist-staging-2");
    write(path.join(dist, "index.js"), "OLD\n");
    write(path.join(staging, "index.js"), "NEW\n");

    const descriptor = openSync(path.join(dist, "index.js"), "r");
    try {
      publishStagedDist({ stagingDir: staging, distDir: dist });

      const buffer = Buffer.alloc(3);
      readSync(descriptor, buffer, 0, 3, 0);
      assert.equal(buffer.toString(), "OLD", "an open reader must keep the file it opened");
      assert.equal(readFileSync(path.join(dist, "index.js"), "utf8"), "NEW\n");
    } finally {
      closeSync(descriptor);
    }
  });
});

test("refuses to publish nothing, so a compiler that emitted no files cannot empty dist", () => {
  withTemporaryDirectory((root) => {
    const dist = path.join(root, "dist");
    const staging = path.join(root, ".dist-staging-3");
    write(path.join(dist, "index.js"), "keep\n");
    mkdirSync(staging, { recursive: true });

    assert.throws(() => publishStagedDist({ stagingDir: staging, distDir: dist }), /empty build/);
    assert.equal(readFileSync(path.join(dist, "index.js"), "utf8"), "keep\n");
  });
});

test("retries a transient filesystem error instead of dying, and rethrows a real one", () => {
  let attempts = 0;
  const settled = withFilesystemRetry(() => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error("directory not empty");
      error.code = "ENOTEMPTY";
      throw error;
    }
    return "done";
  }, "test operation");
  assert.equal(settled, "done");
  assert.equal(attempts, 3);

  assert.throws(
    () =>
      withFilesystemRetry(() => {
        const error = new Error("no such file");
        error.code = "ENOENT";
        throw error;
      }, "test operation"),
    /no such file/
  );
});

test("a failed compile leaves the previous dist untouched and publishes nothing", () => {
  withTemporaryDirectory((root) => {
    write(path.join(root, "package.json"), '{"name":"@fixture/failing"}\n');
    write(path.join(root, "dist", "index.js"), "export const previous = true;\n");

    const failing = path.join(root, "failing-compiler.mjs");
    write(failing, "process.stderr.write('compile failed\\n'); process.exit(2);\n");

    const result = spawnSync(process.execPath, [buildScript, process.execPath, failing], {
      cwd: root,
      encoding: "utf8"
    });

    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /nothing was published/);
    assert.equal(readFileSync(path.join(root, "dist", "index.js"), "utf8"), "export const previous = true;\n");
    assert.equal(
      existsSync(path.join(root, `.dist-staging-${String(result.pid)}`)),
      false,
      "a failed build must not leave staging behind"
    );
  });
});

/**
 * THE DEFECT ITSELF (QA-0147), in miniature and on a clock.
 *
 * A reader imports `dist/index.js` as fast as it can while the same package is rebuilt underneath
 * it, over and over. Under the old `rmSync(dist) && compile` shape this reader crashes with
 * `ERR_MODULE_NOT_FOUND` — that is the whole defect. Publishing by rename must give it zero misses.
 *
 * A synthetic package rather than a real 3,000-file compile, so the test costs seconds and asserts
 * the mechanism rather than the compiler.
 */
test("a reader importing dist during repeated rebuilds never sees a missing module", async () => {
  await withTemporaryDirectoryAsync(async (root) => {
    write(path.join(root, "package.json"), '{"name":"@fixture/rebuilt","type":"module"}\n');
    write(path.join(root, "dist", "index.js"), "export const build = 0;\n");

    // A "compiler" that writes one module into whatever --outDir it is handed.
    const compiler = path.join(root, "compiler.mjs");
    write(
      compiler,
      [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "const out = process.argv[process.argv.indexOf('--outDir') + 1];",
        "mkdirSync(out, { recursive: true });",
        "for (let i = 0; i < 40; i += 1) {",
        "  writeFileSync(path.join(out, `mod-${i}.js`), `export const n = ${i};\\n`);",
        "}",
        "writeFileSync(path.join(out, 'index.js'), `export const build = ${Date.now()};\\n`);"
      ].join("\n")
    );

    const target = pathToFileURL(path.join(root, "dist", "index.js")).href;
    const reader = spawn(
      process.execPath,
      [
        "-e",
        [
          "let misses = 0, reads = 0;",
          "const target = process.argv[1];",
          "const deadline = Date.now() + 6000;",
          "(async () => {",
          "  while (Date.now() < deadline) {",
          "    try { await import(`${target}?v=${reads}`); reads += 1; }",
          "    catch (error) {",
          "      if (error && error.code === 'ERR_MODULE_NOT_FOUND') misses += 1;",
          "      else { process.stderr.write(String(error && error.stack || error) + '\\n'); misses += 1; }",
          "    }",
          "  }",
          "  process.stdout.write(JSON.stringify({ reads, misses }));",
          "})();"
        ].join("\n"),
        target
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    let readerOutput = "";
    reader.stdout.on("data", (chunk) => {
      readerOutput += chunk.toString();
    });

    const stopBuildingAt = Date.now() + 5200;
    let rounds = 0;
    while (Date.now() < stopBuildingAt) {
      const built = spawnSync(process.execPath, [buildScript, process.execPath, compiler], {
        cwd: root,
        encoding: "utf8"
      });
      assert.equal(built.status, 0, built.stderr);
      rounds += 1;
    }

    await new Promise((resolve) => reader.on("exit", resolve));
    const observed = JSON.parse(readerOutput || '{"reads":0,"misses":-1}');
    assert.ok(rounds >= 3, `only ${rounds} rebuilds ran, so the reader was barely raced`);
    assert.ok(observed.reads > 0, "the reader never managed a read, so the test proved nothing");
    assert.equal(
      observed.misses,
      0,
      `reader saw ${observed.misses} failed imports across ${observed.reads} reads and ${rounds} rebuilds`
    );
  });
});
