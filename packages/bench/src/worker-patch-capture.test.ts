import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isOmegaWorkerPatchCapture,
  parseOmegaWorkerPatchCapture,
  LocalSandbox
} from "@omega/core";
import {
  createWorkerPatchCaptureFromRepairRun,
  createWorkerPatchCaptureFromRepairSnapshots,
  createTerminalBenchWorkspaceSnapshot,
  InMemoryTerminalBenchWorkspaceSnapshotStore,
  loadTerminalBenchTask
} from "./index.js";

async function writeMinimalTask(taskDir: string): Promise<void> {
  await writeFile(
    path.join(taskDir, "task.yaml"),
    [
      "instruction: |-",
      "  Write omega into answer.txt.",
      "difficulty: easy",
      "category: patch-capture",
      "parser_name: bash",
      "max_agent_timeout_sec: 10",
      "max_test_timeout_sec: 10"
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(taskDir, "run-tests.sh"),
    "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
    { encoding: "utf8", mode: 0o755 }
  );
  await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");
}

describe("createWorkerPatchCaptureFromRepairSnapshots", () => {
  it("diffs real baseline vs post-edit workspace snapshots into a v0 capture", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-patch-"));
    try {
      await writeMinimalTask(taskDir);
      // Seed the workspace files the worker will mutate.
      await writeFile(path.join(taskDir, "keep.txt"), "unchanged\n", "utf8");
      await writeFile(path.join(taskDir, "edit-me.txt"), "before\n", "utf8");
      await writeFile(path.join(taskDir, "remove-me.txt"), "doomed\n", "utf8");

      const task = await loadTerminalBenchTask(taskDir);
      const sandbox = new LocalSandbox(taskDir);

      // Baseline snapshot before the repair worker edits anything.
      const baseline = await createTerminalBenchWorkspaceSnapshot(task, sandbox, {
        runId: "tb_repair_patchcap",
        sequence: 1,
        status: "started"
      });

      // The worker mutates the workspace: add, modify, delete.
      await sandbox.writeFile("new-file.txt", "fresh content\n");
      await sandbox.writeFile("edit-me.txt", "after\n");
      await unlink(path.join(taskDir, "remove-me.txt"));

      const post = await createTerminalBenchWorkspaceSnapshot(task, sandbox, {
        runId: "tb_repair_patchcap",
        sequence: 5,
        status: "finalized"
      });

      const capture = createWorkerPatchCaptureFromRepairSnapshots(baseline, post, {
        sessionId: "session-patchcap",
        planId: "plan-patchcap",
        workItemId: "work-patchcap"
      });

      expect(isOmegaWorkerPatchCapture(capture)).toBe(true);
      // Round-trips through the strict parser => valid omega-worker-patch-capture/v0.
      expect(() => parseOmegaWorkerPatchCapture(capture)).not.toThrow();
      expect(capture.protocol).toBe("omega-worker-patch-capture/v0");
      expect(capture.method).toBe("file-snapshot");
      expect(capture.status).toBe("captured");

      expect(capture.stats.filesChanged).toBe(3);
      expect(capture.stats.added).toBe(1);
      expect(capture.stats.modified).toBe(1);
      expect(capture.stats.deleted).toBe(1);
      // Hash-only snapshots => no line counts and no unified diff.
      expect(capture.stats.insertions).toBe(0);
      expect(capture.stats.deletions).toBe(0);
      expect(capture.diff).toBeUndefined();

      const byPath = new Map(capture.files.map((file) => [file.path, file]));
      expect(byPath.get("new-file.txt")?.changeKind).toBe("added");
      expect(byPath.get("edit-me.txt")?.changeKind).toBe("modified");
      expect(byPath.get("remove-me.txt")?.changeKind).toBe("deleted");
      // Unchanged file must NOT appear in the change set.
      expect(byPath.has("keep.txt")).toBe(false);

      // Provenance: snapshot ids are the diff endpoints and evidence refs.
      expect(capture.baseRef).toBe(baseline.id);
      expect(capture.headRef).toBe(post.id);
      expect(capture.evidenceRefs).toContain(baseline.id);
      expect(capture.evidenceRefs).toContain(post.id);
      expect(capture.sessionId).toBe("session-patchcap");
      expect(capture.planId).toBe("plan-patchcap");
      expect(capture.workItemId).toBe("work-patchcap");
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  it("selects run endpoints by sequence (not createdAt) via the snapshot store helper", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-patch-store-"));
    try {
      await writeMinimalTask(taskDir);
      await writeFile(path.join(taskDir, "edit-me.txt"), "before\n", "utf8");

      const task = await loadTerminalBenchTask(taskDir);
      const sandbox = new LocalSandbox(taskDir);
      const store = new InMemoryTerminalBenchWorkspaceSnapshotStore();

      const baseline = await createTerminalBenchWorkspaceSnapshot(task, sandbox, {
        runId: "tb_repair_store",
        sequence: 1,
        status: "started"
      });
      await sandbox.writeFile("edit-me.txt", "after\n");
      const post = await createTerminalBenchWorkspaceSnapshot(task, sandbox, {
        runId: "tb_repair_store",
        sequence: 4,
        status: "finalized"
      });

      // Make sequence and createdAt DISAGREE: the real baseline (sequence 1) is
      // forced to have the LATER timestamp, and the real post (sequence 4) the
      // earlier one. A createdAt-ordered selection would invert the endpoints;
      // only the sequence tie-break picks them correctly.
      await store.save({ ...baseline, createdAt: "2030-01-01T00:00:02.000Z" });
      await store.save({ ...post, createdAt: "2030-01-01T00:00:01.000Z" });

      // A snapshot from an unrelated run must not be picked up.
      const otherRun = await createTerminalBenchWorkspaceSnapshot(task, sandbox, {
        runId: "tb_repair_other",
        sequence: 1,
        status: "started"
      });
      await store.save(otherRun);

      const capture = await createWorkerPatchCaptureFromRepairRun({
        snapshotStore: store,
        runId: "tb_repair_store"
      });

      expect(capture).toBeDefined();
      expect(capture!.method).toBe("file-snapshot");
      // Endpoints chosen by sequence: lowest=baseline, highest=post, despite the
      // inverted timestamps above.
      expect(capture!.baseRef).toBe(baseline.id);
      expect(capture!.headRef).toBe(post.id);
      expect(capture!.stats.filesChanged).toBe(1);
      expect(capture!.stats.modified).toBe(1);

      // Single-snapshot runs have nothing to diff.
      const none = await createWorkerPatchCaptureFromRepairRun({
        snapshotStore: store,
        runId: "tb_repair_other"
      });
      expect(none).toBeUndefined();
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });
});
