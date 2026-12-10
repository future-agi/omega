// rootDir decides durability and whether artifacts exist; planes.artifacts: false removes the
// artifact store; the next boot on the same rootDir reads the process table back.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./root-dir.ts";

test("rootDir makes the harness durable and gives it an artifact store", async (t) => {
  const { root, inMemory, onDisk, noArtifacts, remembered } = await main();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(inMemory, { durable: false, artifact: "artifacts_unavailable" });
  assert.deepEqual(onDisk, { durable: true, artifact: "stored" });
  assert.deepEqual(noArtifacts, { durable: true, artifact: "artifacts_unavailable" });
  assert.deepEqual(remembered, ["stopped", "failed"], "the reboot reads back both runs made on the rootDir");
  assert.ok(existsSync(join(root, "state", "artifacts")));
  assert.ok(existsSync(join(root, "state", "process", "kernel.snapshot.json")));
});
