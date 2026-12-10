import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  captureUnattestedTerminalBenchTaskSnapshot,
  createTerminalBenchReleaseTaskBinding,
  OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS,
  OMEGA_TERMINAL_BENCH_UNATTESTED_SNAPSHOT_PROTOCOL
} from "./terminal-bench-release-task-binding.js";

describe("Terminal-Bench unattested task capture", () => {
  it("keeps the legacy alpha-parity hash separate from Final-50 authority", async () => {
    const root = await canonicalTempDirectory("omega-tb-compatibility-binding-");
    try {
      await writeTaskFixture(root, "task-a");
      const binding = await createTerminalBenchReleaseTaskBinding({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });
      const snapshot = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });

      expect(binding).toMatchObject({
        taskId: "task-a",
        contentSha256: snapshot.contentSha256
      });
      expect(binding.materialTaskSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(binding.taskBindingSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(binding).not.toHaveProperty("authorization");
      expect(snapshot.executionEligible).toBe(false);
      expect(snapshot.authorization.status).toBe("absent");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns an immutable detached snapshot with explicit absent authorization", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      const snapshot = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });
      const testScript = snapshot.files.find((file) => file.path === "tests/test.sh");

      expect(snapshot).toMatchObject({
        protocol: OMEGA_TERMINAL_BENCH_UNATTESTED_SNAPSHOT_PROTOCOL,
        trust: "unattested",
        executionEligible: false,
        authorization: {
          status: "absent",
          campaignId: null,
          surface: null,
          authorizationReceiptSha256: null
        },
        pathSafety: {
          status: "snapshot-only",
          nativeOpenatBinding: false,
          executionPathReusePermitted: false
        },
        datasetVersion: "2.1",
        taskId: "task-a",
        taskContract: {
          dockerImage: "example/task:20260723",
          verifierTimeoutSec: 900
        }
      });
      expect(snapshot).not.toHaveProperty("taskBindingSha256");
      expect(snapshot).not.toHaveProperty("datasetPath");
      expect(Buffer.from(testScript!.contentBase64, "base64").toString("utf8"))
        .toBe("#!/bin/sh\nexit 0\n");
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.authorization)).toBe(true);
      expect(Object.isFrozen(snapshot.files)).toBe(true);
      expect(Object.isFrozen(testScript)).toBe(true);

      await writeFile(
        path.join(taskRoot, "tests", "test.sh"),
        "#!/bin/sh\nexit 9\n",
        "utf8"
      );
      expect(Buffer.from(testScript!.contentBase64, "base64").toString("utf8"))
        .toBe("#!/bin/sh\nexit 0\n");
      const changed = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });
      expect(changed.snapshotSha256).not.toBe(snapshot.snapshotSha256);
      expect(changed.testsSnapshotSha256).not.toBe(snapshot.testsSnapshotSha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects accessor-backed caller input without invoking the accessor", async () => {
    let getterCalls = 0;
    const input = {
      datasetVersion: "2.1",
      taskId: "task-a"
    } as Record<string, unknown>;
    Object.defineProperty(input, "datasetPath", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "/tmp";
      }
    });

    await expect(captureUnattestedTerminalBenchTaskSnapshot(
      input as unknown as {
        readonly datasetPath: string;
        readonly datasetVersion: string;
        readonly taskId: string;
      }
    )).rejects.toThrow(/own string data property/i);
    expect(getterCalls).toBe(0);
  });

  it("binds file mode in snapshot identity", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-mode-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      const testPath = path.join(taskRoot, "tests", "test.sh");
      const before = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });
      await chmod(testPath, 0o600);
      const after = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });

      expect(after.contentSha256).toBe(before.contentSha256);
      expect(after.materialSnapshotSha256).not.toBe(before.materialSnapshotSha256);
      expect(after.snapshotSha256).not.toBe(before.snapshotSha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("canonicalizes dataset aliases but rejects symbolic-link task material", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-link-");
    try {
      const realDataset = path.join(root, "real-dataset");
      const taskRoot = await writeTaskFixture(realDataset, "task-a");
      const linkedDataset = path.join(root, "linked-dataset");
      await symlink(realDataset, linkedDataset);

      const aliased = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: linkedDataset,
        datasetVersion: "2.1",
        taskId: "task-a"
      });
      expect(aliased.pathSafety.executionPathReusePermitted).toBe(false);
      expect(aliased).not.toHaveProperty("datasetPath");

      const external = path.join(root, "external-test.sh");
      await writeFile(external, "#!/bin/sh\nexit 0\n", "utf8");
      await rm(path.join(taskRoot, "tests", "test.sh"));
      await symlink(external, path.join(taskRoot, "tests", "test.sh"));
      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: realDataset,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/must not contain symlinks/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects hardlinked task material with an external alias", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-hardlink-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      const external = path.join(root, "external-test.sh");
      await writeFile(external, "#!/bin/sh\nexit 0\n", "utf8");
      await rm(path.join(taskRoot, "tests", "test.sh"));
      await link(external, path.join(taskRoot, "tests", "test.sh"));

      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/single-link regular file/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["boolean", "true"],
    ["quoted string", "\"900\""],
    ["array", "[900]"]
  ])("rejects a %s verifier timeout instead of coercing it", async (_label, value) => {
    const root = await canonicalTempDirectory("omega-tb-unattested-type-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      await writeTaskToml(taskRoot, value);

      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/timeout_sec to be a positive finite number/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("decodes TOML Unicode escapes for the exact Docker image identity", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-unicode-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      await writeTaskToml(taskRoot, "900", "example\\u002ftask:20260723");
      const snapshot = await captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      });

      expect(snapshot.taskContract.dockerImage).toBe("example/task:20260723");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects duplicate TOML keys instead of applying last-value wins", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-duplicate-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      await writeFile(
        path.join(taskRoot, "task.toml"),
        [
          "[verifier]",
          "timeout_sec = 900",
          "timeout_sec = 1",
          "[environment]",
          'docker_image = "example/task:20260723"',
          ""
        ].join("\n"),
        "utf8"
      );

      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/duplicate task\.toml key/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid UTF-8 before constructing a snapshot", async () => {
    const root = await canonicalTempDirectory("omega-tb-unattested-utf8-");
    try {
      const taskRoot = await writeTaskFixture(root, "task-a");
      await writeFile(path.join(taskRoot, "instruction.md"), Buffer.from([0xff]));

      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: root,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/instruction\.md must be valid UTF-8/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces recursive depth, directory-count, and file-count limits", async () => {
    const depthRoot = await canonicalTempDirectory("omega-tb-unattested-depth-");
    const directoryRoot = await canonicalTempDirectory("omega-tb-unattested-directories-");
    const countRoot = await canonicalTempDirectory("omega-tb-unattested-count-");
    try {
      const depthTask = await writeTaskFixture(depthRoot, "task-a");
      let nested = path.join(depthTask, "tests");
      for (
        let index = 0;
        index <= OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxDepth;
        index += 1
      ) {
        nested = path.join(nested, `d${index}`);
        await mkdir(nested);
      }
      await writeFile(path.join(nested, "too-deep.txt"), "x", "utf8");
      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: depthRoot,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/depth limit/i);

      const directoryTask = await writeTaskFixture(directoryRoot, "task-a");
      await Promise.all(Array.from({
        length: OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxDirectories
      }, async (_unused, index) =>
        mkdir(path.join(
          directoryTask,
          "tests",
          `directory-${String(index).padStart(4, "0")}`
        ))
      ));
      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: directoryRoot,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/directory limit/i);

      const countTask = await writeTaskFixture(countRoot, "task-a");
      const existingFiles = 5;
      const additions =
        OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFiles - existingFiles + 1;
      await Promise.all(Array.from({ length: additions }, async (_unused, index) =>
        writeFile(
          path.join(countTask, "tests", `extra-${String(index).padStart(4, "0")}.txt`),
          "x",
          "utf8"
        )
      ));
      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: countRoot,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/file limit/i);
    } finally {
      await Promise.all([
        rm(depthRoot, { recursive: true, force: true }),
        rm(directoryRoot, { recursive: true, force: true }),
        rm(countRoot, { recursive: true, force: true })
      ]);
    }
  });

  it("enforces per-file and aggregate byte limits before oversized allocation", async () => {
    const fileRoot = await canonicalTempDirectory("omega-tb-unattested-file-size-");
    const aggregateRoot = await canonicalTempDirectory("omega-tb-unattested-total-size-");
    try {
      const fileTask = await writeTaskFixture(fileRoot, "task-a");
      await writeFile(path.join(fileTask, "tests", "oversized.bin"), "");
      await truncate(
        path.join(fileTask, "tests", "oversized.bin"),
        OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFileBytes + 1
      );
      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: fileRoot,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/per-file limit/i);

      const aggregateTask = await writeTaskFixture(aggregateRoot, "task-a");
      const largeFileCount =
        Math.floor(
          OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxAggregateBytes /
          OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFileBytes
        ) + 1;
      for (let index = 0; index < largeFileCount; index += 1) {
        await writeFile(path.join(aggregateTask, "tests", `large-${index}.bin`), "");
        await truncate(
          path.join(aggregateTask, "tests", `large-${index}.bin`),
          OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFileBytes
        );
      }
      await expect(captureUnattestedTerminalBenchTaskSnapshot({
        datasetPath: aggregateRoot,
        datasetVersion: "2.1",
        taskId: "task-a"
      })).rejects.toThrow(/aggregate limit/i);
    } finally {
      await Promise.all([
        rm(fileRoot, { recursive: true, force: true }),
        rm(aggregateRoot, { recursive: true, force: true })
      ]);
    }
  });
});

async function canonicalTempDirectory(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function writeTaskFixture(datasetRoot: string, taskId: string): Promise<string> {
  const taskRoot = path.join(datasetRoot, taskId);
  await mkdir(path.join(taskRoot, "tests"), { recursive: true });
  await writeFile(
    path.join(taskRoot, "instruction.md"),
    "Create the requested file and verify it.\n",
    "utf8"
  );
  await writeTaskToml(taskRoot, "900.0");
  await writeFile(path.join(taskRoot, "tests", "test.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  await writeFile(
    path.join(taskRoot, "tests", "test_outputs.py"),
    "print('expected')\n",
    "utf8"
  );
  await writeFile(path.join(taskRoot, "tests", "verify.txt"), "expected\n", "utf8");
  return taskRoot;
}

async function writeTaskToml(
  taskRoot: string,
  verifierTimeout: string,
  dockerImage = "example/task:20260723"
): Promise<void> {
  await writeFile(
    path.join(taskRoot, "task.toml"),
    [
      'schema_version = "1.1"',
      "",
      "[verifier]",
      `timeout_sec = ${verifierTimeout}`,
      "",
      "[agent]",
      "timeout_sec = 900.0",
      "",
      "[environment]",
      `docker_image = "${dockerImage}"`,
      "allow_internet = false",
      ""
    ].join("\n"),
    "utf8"
  );
}
