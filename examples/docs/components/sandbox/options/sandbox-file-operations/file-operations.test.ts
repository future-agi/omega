// The file-operation options change what LocalSandbox does: metadata only for the first N files,
// a bounded listing that keeps the lexical first N and says it is truncated, deadlines that stop
// work, and overwrite and recursive guards that refuse by default.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DockerSandbox, LocalSandbox } from "@omega/core";
import { main } from "./file-operations.ts";

test("each option changes the result, and the defaults refuse", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { listed, bounded, refused, replaced, kept, removed } = await main();
  assert.equal(listed.length, 4, "every entry is listed");
  assert.deepEqual(
    listed.filter((e) => e.size !== undefined).map((e) => e.name),
    ["a.log"],
  );
  assert.deepEqual(
    bounded.entries.map((e) => e.name),
    ["a.log", "b.log"],
  );
  assert.equal(bounded.complete, true);
  assert.equal(bounded.stopReason, "entry_limit");
  assert.match(refused, /^Sandbox destination already exists: logs\/b\.log/);
  assert.equal(replaced, "done");
  assert.equal(kept, "ENOTEMPTY");
  assert.equal(removed, "done");
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    [
      "listEntries:        4 entries, size loaded for a.log",
      "listEntriesBounded: a.log, b.log; truncated=true, total 4",
      "moveFile:           Sandbox destination already exists: logs/b.log; with overwrite: done",
      "deleteDirectory:    ENOTEMPTY; with recursive: done",
    ],
  );
});

test("deadlines, copyFile, the root and invalid limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-files-edge-"));
  const sandbox = new LocalSandbox({ mode: "local", root });
  try {
    await sandbox.writeFile("logs/a.log", "first");
    await sandbox.writeFile("logs/b.log", "second");
    const past = Date.now() - 1;
    const late = await sandbox.listEntriesBounded("logs", { maxEntries: 10, deadlineAtMs: past });
    assert.deepEqual(late, {
      entries: [],
      complete: false,
      truncated: true,
      enumeratedEntries: 0,
      stopReason: "deadline",
    });
    const noMetadata = await sandbox.listEntries("logs", { metadataDeadlineAtMs: past });
    assert.ok(
      noMetadata.every((entry) => entry.size === undefined),
      "no metadata after the deadline",
    );
    const full = await sandbox.listEntries("logs");
    assert.ok(
      full.every((entry) => typeof entry.size === "number"),
      "metadata for every file by default",
    );

    await assert.rejects(
      sandbox.copyFile("logs/a.log", "logs/b.log"),
      /Sandbox destination already exists/,
    );
    await sandbox.copyFile("logs/a.log", "logs/b.log", { overwrite: true });
    assert.equal(await sandbox.readFile("logs/b.log"), "first");

    await assert.rejects(
      sandbox.deleteDirectory(".", { recursive: true }),
      /refuses to delete the sandbox root/,
    );
    await assert.rejects(
      sandbox.listEntriesBounded("logs", { maxEntries: 0 }),
      /maxEntries must be a positive safe integer/,
    );
    await assert.rejects(
      sandbox.listEntries("logs", { maxFileMetadataEntries: -1 }),
      /non-negative safe integer/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an aborted signal stops a verification copy before any staging", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-attempt-"));
  try {
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "alpine:3",
      root,
      dockerExecutable: "/bin/true",
    });
    const stop = new AbortController();
    stop.abort(new Error("the user stopped the run"));
    // Rejects with the signal's reason before it copies the workspace or calls Docker.
    await assert.rejects(
      sandbox.beginExecutedVerificationAttempt({ signal: stop.signal }),
      /the user stopped the run/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
