import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type RunOutput
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import {
  captureGitWorkingTreePatchInputs,
  resolveCodeWorkerPatchCaptureBase,
  runGitCapture,
  codeWorkerPatchCaptureFromGitInputs,
  codeWorkerPatchCaptureRecordInput,
  maybeCaptureCodeWorkerPatchFromRun,
  type CodeWorkerPatchCaptureFromRunInput,
  type GitWorkingTreePatchInputs
} from "./code-worker-patch-capture-persistence.js";

describe("code-worker patch-capture persistence", () => {
  it("builds worker patch captures from code-worker run and git evidence", () => {
    const capture = codeWorkerPatchCaptureFromGitInputs([
      "--patch-capture-id",
      "patch-capture-1",
      "--delegated-session-id",
      "delegated-session",
      "--workspace-ref",
      "file:/workspace-override",
      "--plan-id",
      "plan-1",
      "--work-item-id",
      "work-1",
      "--worktree-lease-id",
      "lease-1",
      "--no-patch-diff",
      "--no-redact-patch",
      "--patch-summary",
      "captured the worker patch",
      "--evidence-ref",
      "omega://evidence/manual",
      "--evidence-ref",
      " omega://evidence/manual "
    ], runInput(), gitInputs());

    expect(capture).toMatchObject({
      protocol: "omega-worker-patch-capture/v0",
      captureId: "patch-capture-1",
      method: "git-working-tree",
      status: "captured",
      workspaceRef: "file:/workspace-override",
      baseRef: "base-ref",
      headRef: "head-ref",
      sessionId: "delegated-session",
      planId: "plan-1",
      workItemId: "work-1",
      worktreeLeaseId: "lease-1",
      evidenceRefs: [
        "omega://traces/trace-1",
        "omega://code-worker-runs/run-1",
        `file:${path.resolve("out.json")}`,
        `file:${path.resolve("trace.json")}`,
        "omega://evidence/manual"
      ],
      summary: "captured the worker patch",
      metadata: expect.objectContaining({
        source: "omega-cli",
        surface: "code-worker-chat",
        noUiPrototype: true,
        runId: "run-1",
        traceId: "trace-1",
        providerId: "provider-1",
        sandboxRoot: "/tmp/omega-workspace",
        terminalWorkerProfileId: "profile-1"
      })
    });
    expect(capture.files).toEqual([
      expect.objectContaining({
        path: "omega-answer.txt",
        changeKind: "modified",
        insertions: 1,
        deletions: 0
      })
    ]);
    expect(capture).not.toHaveProperty("diff");
  });

  it("builds worker patch capture record inputs", () => {
    const capture = codeWorkerPatchCaptureFromGitInputs([], runInput(), gitInputs());
    const recordInput = codeWorkerPatchCaptureRecordInput([
      "--patch-capture-record-id",
      "patch-record",
      "--patch-source",
      "omega-cli:test-patch",
      "--tag",
      "repair",
      "--tag",
      " repair "
    ], runInput(), capture);

    expect(recordInput).toMatchObject({
      id: "patch-record",
      artifact: expect.objectContaining({
        protocol: "omega-worker-patch-capture/v0",
        sessionId: "delegated-code-worker-run-1"
      }),
      source: "omega-cli:test-patch",
      tags: ["worker-patch-capture", "code-worker", "run-1", "repair"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-chat",
        runId: "run-1",
        traceId: "trace-1"
      }
    });
  });

  it("skips patch capture when disabled", async () => {
    await expect(maybeCaptureCodeWorkerPatchFromRun({
      capturePatch: false,
      savePatchRecord: true,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      args: [],
      run: runInput(),
      patchInputs: gitInputs()
    })).resolves.toBeUndefined();
  });

  it("returns patch captures without records when no save target is enabled", async () => {
    const writes: Array<{ readonly outputPath: string; readonly value: unknown }> = [];
    const result = await maybeCaptureCodeWorkerPatchFromRun({
      capturePatch: true,
      savePatchRecord: false,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      args: ["--capture-patch", "--patch-out", "patch.json"],
      run: runInput(),
      patchInputs: gitInputs(),
      writePatchCapture: async (outputPath, value) => {
        writes.push({ outputPath, value });
      }
    });

    expect(result).toMatchObject({
      capture: expect.objectContaining({
        protocol: "omega-worker-patch-capture/v0",
        sessionId: "delegated-code-worker-run-1"
      }),
      patchOut: "patch.json"
    });
    expect(result).not.toHaveProperty("record");
    expect(result).not.toHaveProperty("recordRef");
    expect(writes).toEqual([
      {
        outputPath: "patch.json",
        value: expect.objectContaining({
          protocol: "omega-worker-patch-capture/v0"
        })
      }
    ]);
  });

  it("saves patch capture records through the injected saver", async () => {
    let savedInput: OmegaDelegatedWorkArtifactRecordCreateInput | undefined;
    const result = await maybeCaptureCodeWorkerPatchFromRun({
      capturePatch: true,
      savePatchRecord: true,
      saveRecord: async (input) => {
        savedInput = input;
        return delegatedRecord({
          id: input.id ?? "patch-record",
          artifact: input.artifact,
          source: input.source,
          tags: input.tags,
          metadata: input.metadata
        });
      },
      args: ["--capture-patch", "--patch-record-id", "patch-record", "--tag", "saved"],
      run: runInput(),
      patchInputs: gitInputs()
    });

    expect(savedInput).toMatchObject({
      id: "patch-record",
      source: "omega-cli:code-worker-chat-patch",
      tags: ["worker-patch-capture", "code-worker", "run-1", "saved"],
      artifact: expect.objectContaining({
        protocol: "omega-worker-patch-capture/v0",
        sessionId: "delegated-code-worker-run-1"
      })
    });
    expect(result).toMatchObject({
      record: expect.objectContaining({
        id: "patch-record",
        kind: "worker_patch_capture"
      }),
      recordRef: "omega://delegated-work-artifact-records/patch-record"
    });
  });
});

function runInput(): CodeWorkerPatchCaptureFromRunInput {
  return {
    now: "2026-06-05T00:00:00.000Z",
    task: "Capture the worker patch and preserve it as delegated-work evidence.",
    sandboxRoot: "/tmp/omega-workspace",
    providerId: "provider-1",
    output: runOutput(),
    profile: profile(),
    outPath: "out.json",
    traceOut: "trace.json"
  };
}

function runOutput(): RunOutput {
  return {
    id: "run-1",
    agentId: "omega-code-worker",
    sessionId: "runtime-session-1",
    content: "done",
    messages: [],
    toolResults: [{} as never],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1"
  };
}

function profile(): OmegaTerminalWorkerProfile {
  return {
    profileId: "profile-1",
    name: "Profile One",
    adapterManifest: { adapterId: "adapter-1" }
  } as unknown as OmegaTerminalWorkerProfile;
}

function gitInputs(): GitWorkingTreePatchInputs {
  return {
    baseRef: "base-ref",
    headRef: "head-ref",
    statusPorcelain: " M omega-answer.txt\n",
    numstat: "1\t0\tomega-answer.txt\n",
    diffText: [
      "diff --git a/omega-answer.txt b/omega-answer.txt",
      "index 0000000..1111111 100644",
      "--- a/omega-answer.txt",
      "+++ b/omega-answer.txt",
      "@@ -0,0 +1 @@",
      "+answer"
    ].join("\n")
  };
}

function delegatedRecord(input: {
  readonly id: string;
  readonly artifact: unknown;
  readonly source?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly metadata?: unknown;
}): OmegaDelegatedWorkArtifactRecord {
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: "omega-worker-patch-capture/v0",
    kind: "worker_patch_capture",
    status: "captured",
    createdAt: "2026-06-05T00:00:00.000Z",
    artifactCreatedAt: "2026-06-05T00:00:00.000Z",
    fingerprint: `${input.id}-fingerprint`,
    source: input.source,
    tags: input.tags ?? [],
    summary: {},
    metadata: input.metadata,
    artifact: input.artifact
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}

describe("code-worker patch capture against a real git repository", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
  function repo(): { dir: string; first: string; cleanup: () => void } {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-patch-base-"));
    git(dir, "init", "-q");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "first");
    const first = git(dir, "rev-parse", "HEAD");
    writeFileSync(path.join(dir, "a.txt"), "two\n");
    git(dir, "commit", "-qam", "second");
    return { dir, first, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("resolves a base ref to the commit it names, and keeps the diff against it", async () => {
    const { dir, first, cleanup } = repo();
    try {
      expect(await resolveCodeWorkerPatchCaptureBase(dir, "HEAD~1")).toBe(first);
      const inputs = await captureGitWorkingTreePatchInputs(dir, "HEAD~1", 10);
      expect(inputs.baseRef).toBe(first);
      expect(inputs.diffText).toContain("-one");
    } finally { cleanup(); }
  });

  it("refuses a base that does not name a commit in this repository", async () => {
    const { dir, cleanup } = repo();
    try {
      for (const base of ["no-such-ref", "0000000000000000000000000000000000000001", "HEAD:a.txt"]) {
        await expect(resolveCodeWorkerPatchCaptureBase(dir, base)).rejects.toThrow(/does not name a commit/u);
        await expect(captureGitWorkingTreePatchInputs(dir, base, 10)).rejects.toThrow(/does not name a commit/u);
      }
    } finally { cleanup(); }
  });

  it("refuses a base that git would read as an option", async () => {
    const { dir, cleanup } = repo();
    try {
      const target = path.join(dir, "injected.txt");
      await expect(resolveCodeWorkerPatchCaptureBase(dir, `--output=${target}`)).rejects.toThrow(/does not name a commit/u);
      await expect(captureGitWorkingTreePatchInputs(dir, `--output=${target}`, 10)).rejects.toThrow(/does not name a commit/u);
      expect(() => execFileSync("test", ["-e", target])).toThrow();
    } finally { cleanup(); }
  });

  it("lists untracked files NUL-separated, so a name with a newline or a quote is captured whole", async () => {
    const { dir, cleanup } = repo();
    try {
      mkdirSync(path.join(dir, "d"));
      writeFileSync(path.join(dir, "d", 'odd "name".txt'), "x\n");
      writeFileSync(path.join(dir, "line\nbreak.txt"), "y\n");
      const inputs = await captureGitWorkingTreePatchInputs(dir, undefined, 10);
      expect(inputs.diffText).toContain('odd \\"name\\".txt'); // git writes the name quoted in its diff header
      expect(inputs.diffText).toContain("+y");
    } finally { cleanup(); }
  });

  it("stops a git command whose output is larger than the cap instead of buffering it", async () => {
    const { dir, cleanup } = repo();
    try {
      const result = await runGitCapture(dir, ["log", "--format=%H"], { maxBytes: 10 });
      expect(result.truncated).toBe(true);
      expect(result.stdout.length).toBeLessThanOrEqual(10);
    } finally { cleanup(); }
  });
});
