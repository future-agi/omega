// The harness work queue (queue/work.jsonl under rootDir) fsyncs each appended event by default.

import { fsyncSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createHarnessOs } from "./harness-os-runtime.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("harness work queue durability default", () => {
  it("fsyncs each event of the harness queue log without any option", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-harness-queue-durable-"));
    dirs.push(root);
    let calls = 0;
    runWithPersistenceSyncIoForTest(
      {
        fsyncSync: (fd: number) => {
          calls += 1;
          fsyncSync(fd);
        }
      },
      () => {
        const os = createHarnessOs({ rootDir: root });
        os.workQueue.enqueue({ idempotencyKey: "report-1", kind: "report", payload: {} });
        const lease = os.workQueue.lease("worker");
        os.workQueue.complete(lease!.leaseId);
      }
    );
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});
