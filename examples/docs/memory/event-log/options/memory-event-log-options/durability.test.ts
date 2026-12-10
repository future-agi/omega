import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./durability.ts";

test("fsync flushes each append; fsync: false does not", async (t) => {
  // Count fsync calls: the log imports fsyncSync from node:fs, so patch the builtin and resync it.
  const fsync = t.mock.method(fs, "fsyncSync");
  syncBuiltinESMExports();
  t.after(() => {
    fsync.mock.restore();
    syncBuiltinESMExports();
  });
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-"));
  await main(dir);
  // durable.jsonl: 1 append; damaged.jsonl: 2 appends; fast.jsonl (fsync: false): none. Each flushed
  // append is four fsyncs: the log file, the anchor's temporary file, the pinned directory fd and the directory path.
  assert.equal(fsync.mock.callCount(), 3 * 4);
});

test("a damaged line is skipped and reported, or refused under strictLoad", async () => {
  const { loaded, report, strict } = await main(mkdtempSync(join(tmpdir(), "omega-docs-")));
  assert.equal(loaded, 2, "both good events load");
  assert.equal(report?.quarantined.length, 1);
  assert.equal(report?.quarantined[0]?.code, "invalid_json");
  assert.equal(report?.quarantined[0]?.line, 2);
  assert.equal(report?.truncatedTornTail, false);
  assert.equal(strict, "MEV_CORRUPT_PERSISTENCE");
});
