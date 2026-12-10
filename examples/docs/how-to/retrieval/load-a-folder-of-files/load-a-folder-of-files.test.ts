// Writes a small handbook folder in a temp directory and loads it: no network, no model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadFolder, main } from "./load-a-folder-of-files.ts";

/** A handbook folder: two loadable files, a subfolder, a draft, a hidden file and a file type the loaders skip. */
async function handbook(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "load-a-folder-"));
  await mkdir(join(dir, "policies"));
  await mkdir(join(dir, "drafts"));
  await writeFile(join(dir, "welcome.md"), "Welcome to Kestrel\nStart here.");
  await writeFile(join(dir, "policies", "returns.txt"), "Returns policy\nItems can be returned within thirty days.");
  await writeFile(join(dir, "policies", "rates.csv"), "region,days\neu,3\nus,5\n");
  await writeFile(join(dir, "drafts", "next.md"), "Unfinished");
  await writeFile(join(dir, ".notes.txt"), "Private notes");
  await writeFile(join(dir, "logo.png"), "not text");
  return dir;
}

async function example(): Promise<void> {
  const dir = await handbook();
  try { await main(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

if (process.argv.includes("--example")) {
  await example();
} else {
  test("the folder loads in path order with file metadata", async () => {
    const dir = await handbook();
    try {
      const { documents } = await loadFolder(dir);
      assert.deepEqual(documents.map((doc) => doc.metadata.fileName), ["rates.csv", "rates.csv", "returns.txt", "welcome.md"]);
      assert.equal(documents[2]!.metadata.source, join(dir, "policies", "returns.txt"));
      assert.equal(documents[2]!.metadata.extension, ".txt");
      assert.equal(documents[2]!.metadata.collection, "handbook");
      assert.equal(typeof documents[2]!.metadata.sizeBytes, "number");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("hidden, excluded and unsupported entries are reported, not loaded", async () => {
    const dir = await handbook();
    try {
      const { skipped } = await loadFolder(dir);
      assert.deepEqual(skipped, [
        { path: ".notes.txt", reason: "hidden" },
        { path: "drafts/next.md", reason: "excluded" },
        { path: "logo.png", reason: "unsupported_extension" }
      ]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("check that it works: the command prints one line per document and per skipped entry", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.test.ts", "--example"
    ], { encoding: "utf8", env });
    assert.equal(output, [
      "rates.csv: region: eu",
      "rates.csv: region: us",
      "returns.txt: Returns policy",
      "welcome.md: Welcome to Kestrel",
      "skipped .notes.txt: hidden",
      "skipped drafts/next.md: excluded",
      "skipped logo.png: unsupported_extension",
      ""
    ].join("\n"));
  });
}
