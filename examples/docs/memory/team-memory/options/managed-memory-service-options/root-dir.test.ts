// rootDir writes two append-only logs; a service reopened over the same rootDir and event log
// rebuilds the node, the grant and the memory; one opened without rootDir knows no nodes.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./root-dir.ts";

test("rootDir makes the tree and grants survive a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-team-"));
  try {
    const result = await main(dir);
    assert.deepEqual(result.files, ["grants.jsonl", "tree.jsonl"]);
    assert.deepEqual(result.reopened, ["Close on day 3."]);
    assert.equal(result.ephemeralKnowsNode, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
