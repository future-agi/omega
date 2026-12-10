import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  DELEGATE_SOCIETY_TOOL_NAME,
  DELEGATE_SOCIETY_TRACE_RESULT_KIND,
  OMEGA_DELEGATE_SOCIETY_PROTOCOL
} from "../../../delegate-society-tool.js";
import { createArtifactFs, type ArtifactFS } from "../../../harness-os-artifact-fs.js";
import type { ArtifactRef } from "../../../harness-os-contracts.js";
import type { MemoryEvent } from "../../../harness-os-memory-event-log.js";
import { OMEGA_SOCIETY_TREE_EVENT_PROTOCOL } from "../../../society-tree.js";
import type { JsonObject, ToolCall, ToolResult } from "../../../types.js";
import type { ManagedTaskExecutionContext, TaskStepResult } from "../types.js";
import { commitTurnEvidence, durableToolEvidenceId, SOCIETY_TRACE_MAX_BYTES } from "./evidence.js";
import { ToolOutputCaptureBudget } from "./tool-output.js";

const tempDirs: string[] = [];

function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-society-evidence-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function societyResult(runId = "society-run-1"): JsonObject {
  const events: JsonObject[] = [
    {
      protocol: OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
      runId,
      sequence: 0,
      timestamp: "2026-07-13T00:00:00.000Z",
      kind: "agent.task.completed",
      nodeId: "society-node-1",
      metadata: { memberId: "member-1", ok: true }
    }
  ];
  return {
    ok: true,
    executionSucceeded: true,
    runId,
    events,
    mergedArtifact: "authoritative society output",
    totalNodes: 1,
    maxDepthReached: 0,
    subSocietyCount: 0,
    resultMeta: {
      protocol: OMEGA_DELEGATE_SOCIETY_PROTOCOL,
      kind: DELEGATE_SOCIETY_TRACE_RESULT_KIND,
      runId,
      eventCount: events.length,
      totalNodes: 1,
      maxDepthReached: 0,
      subSocietyCount: 0
    }
  };
}

function context(artifacts: ArtifactFS | undefined): {
  readonly ctx: ManagedTaskExecutionContext;
  readonly committed: TaskStepResult[];
} {
  const committed: TaskStepResult[] = [];
  let memoryIndex = 0;
  const ctx = {
    task: { id: "task-1", stepResults: [] },
    spec: { id: "agent-1" },
    workspace: { id: "workspace-1", rootDir: scratchDir() },
    artifacts,
    sandbox: {
      collectArtifacts: async () => []
    },
    appendMemory: (): MemoryEvent => ({ id: `memory-${++memoryIndex}` }) as MemoryEvent,
    verify: async () => {
      throw new Error("unexpected workspace verification");
    },
    commitStep: async (step: TaskStepResult) => {
      committed.push(step);
    },
    requestApproval: async () => ({ status: "approved" as const })
  } as unknown as ManagedTaskExecutionContext;
  return { ctx, committed };
}

async function commitOne(
  content: JsonObject,
  artifacts: ArtifactFS | undefined,
  toolName = DELEGATE_SOCIETY_TOOL_NAME
): Promise<TaskStepResult> {
  const call: ToolCall = { id: "call-1", name: toolName, arguments: { task: "do the work" } };
  const result: ToolResult = { id: call.id, name: toolName, ok: true, content };
  const { ctx } = context(artifacts);
  const committed = await commitTurnEvidence({
    ctx,
    turnCalls: [call],
    resultsByCallId: new Map([[call.id, result]]),
    narration: {},
    turnSpend: { costUsd: 0, tokens: 0 },
    nextIndex: 0,
    isWriter: () => false
  });
  expect(committed.committed).toHaveLength(1);
  return committed.committed[0]!;
}

function corruptingVerifyStore(base: ArtifactFS): ArtifactFS {
  return new Proxy(base, {
    get(target, property) {
      if (property === "verify") {
        return async (ref: ArtifactRef) => ({
          status: "corrupt" as const,
          artifactId: ref.id,
          expectedHash: ref.sha256 ?? "0".repeat(64),
          actualHash: "f".repeat(64),
          sizeBytes: ref.sizeBytes
        });
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

describe("commitTurnEvidence society trace durability", () => {
  it("records a bounded return-to-root control decision without claiming society execution", async () => {
    const step = await commitOne({
      ok: true,
      executionSucceeded: false,
      control: "return_to_root",
      admission: {
        protocol: "omega-delegate-society-fan-out-admission/v0",
        decision: "single",
        reason: "insufficient-children",
        proposedChildCount: 1,
        admittedChildCount: 0,
        rejectedChildCount: 1,
        parallel: false,
        concurrency: 0,
        maxDepth: 1,
        assignmentPolicy: "direct",
        maxPeerRounds: 0
      },
      message: "Continue at the root."
    }, undefined);

    expect(step.status).toBe("passed");
    expect(step.failureReason).toBeUndefined();
    expect(step.artifactRefs).toEqual([]);
  });

  it("stores the full authoritative result as a verified trace artifact", async () => {
    const artifacts = createArtifactFs({ root: scratchDir() });
    const content = societyResult();

    const step = await commitOne(content, artifacts);

    expect(step.status).toBe("passed");
    expect(step.resultMeta).toEqual(content["resultMeta"]);
    expect(step.artifactRefs).toHaveLength(1);
    const ref = step.artifactRefs[0]!;
    expect(ref).toMatchObject({
      kind: "trace",
      contentType: "application/json",
      metadata: {
        protocol: OMEGA_DELEGATE_SOCIETY_PROTOCOL,
        kind: DELEGATE_SOCIETY_TRACE_RESULT_KIND,
        runId: "society-run-1",
        eventCount: 1,
        totalNodes: 1,
        maxDepthReached: 0,
        subSocietyCount: 0,
        label: "society-trace:society-run-1"
      }
    });
    expect(await artifacts.getText(ref)).toBe(JSON.stringify(content));
    expect(await artifacts.verify(ref)).toMatchObject({ status: "verified" });
  });

  it("fails closed without writing when a claimed canonical event is malformed", async () => {
    const artifacts = createArtifactFs({ root: scratchDir() });
    const content = societyResult();
    const event = (content["events"] as JsonObject[])[0]!;
    const malformed: JsonObject = {
      ...content,
      events: [{ ...event, sequence: 1 }]
    };

    const step = await commitOne(malformed, artifacts);

    expect(step.status).toBe("failed");
    expect(step.failureReason).toMatch(/malformed delegate_to_society trace/);
    expect(step.artifactRefs).toEqual([]);
    expect(await artifacts.list()).toEqual([]);
  });

  it("fails closed when the managed host has no artifact store", async () => {
    const step = await commitOne(societyResult(), undefined);

    expect(step.status).toBe("failed");
    expect(step.failureReason).toBe("society trace artifact store is unavailable");
    expect(step.artifactRefs).toEqual([]);
  });

  it("commits failed evidence instead of throwing for non-serializable claimed metadata", async () => {
    const artifacts = createArtifactFs({ root: scratchDir() });
    const content = societyResult();
    const meta = content["resultMeta"] as JsonObject;
    meta["runId"] = meta;

    const step = await commitOne(content, artifacts);

    expect(step.status).toBe("failed");
    expect(step.failureReason).toMatch(/malformed delegate_to_society trace/);
    expect(step.resultMeta).toBeUndefined();
    expect(step.artifactRefs).toEqual([]);
  });

  it("fails closed before storage when the serialized result exceeds 8 MiB", async () => {
    const artifacts = createArtifactFs({ root: scratchDir() });
    const content = societyResult();
    const event = (content["events"] as JsonObject[])[0]!;
    const oversized: JsonObject = {
      ...content,
      events: [{ ...event, metadata: { text: "x".repeat(SOCIETY_TRACE_MAX_BYTES) } }]
    };

    const step = await commitOne(oversized, artifacts);

    expect(step.status).toBe("failed");
    expect(step.failureReason).toContain(`${SOCIETY_TRACE_MAX_BYTES}-byte evidence cap`);
    expect(step.artifactRefs).toEqual([]);
    expect(await artifacts.list()).toEqual([]);
  });

  it("withholds the stored ref and fails the step when artifact integrity fails", async () => {
    const base = createArtifactFs({ root: scratchDir() });

    const step = await commitOne(societyResult(), corruptingVerifyStore(base));

    expect(step.status).toBe("failed");
    expect(step.failureReason).toBe("society trace artifact integrity check failed (corrupt)");
    expect(step.artifactRefs).toEqual([]);
    expect(await base.list()).toHaveLength(1);
  });

  it("leaves generic successful tool evidence unchanged", async () => {
    const artifacts = createArtifactFs({ root: scratchDir() });
    const content: JsonObject = {
      ok: true,
      stdout: "generic output",
      resultMeta: { id: "generic-result", kind: "status" }
    };

    const step = await commitOne(content, artifacts, "generic_status");

    expect(step).toMatchObject({
      status: "passed",
      exitCode: 0,
      artifactRefs: [],
      resultMeta: { id: "generic-result", kind: "status" },
      outputTail: { stdout: "generic output" }
    });
    expect(await artifacts.list()).toEqual([]);
  });

  it("commits what a non-exec tool RETURNED as the step's durable output tail", async () => {
    const step = await commitOne({
      ok: true,
      query: "omega harness",
      results: [{ title: "Omega", url: "https://example.test/omega" }]
    }, undefined, "web_search");

    expect(step.outputTail?.stdout).toBe(
      '{"ok":true,"query":"omega harness","results":[{"title":"Omega","url":"https://example.test/omega"}]}'
    );
    // The capture is managed evidence, not sandbox exec output: it must not accrue onto the storage budget.
    expect(step.outputBytes).toBe(0);
  });

  it("records the real failure of an exec-shaped result instead of treating a returned envelope as success", async () => {
    const step = await commitOne({
      exitCode: 127,
      timedOut: false,
      stdout: "",
      stderr: "executable not found"
    }, undefined, "terminal_exec");

    expect(step).toMatchObject({
      status: "failed",
      exitCode: 127,
      failureReason: "tool command exited with code 127",
      outputTail: { stderr: "executable not found" },
      outputBytes: "executable not found".length
    });
  });

  it("shares one bounded capture budget across the whole drive's committed steps", async () => {
    const { ctx, committed } = context(undefined);
    const outputBudget = new ToolOutputCaptureBudget(64);
    const commit = (callId: string) => commitTurnEvidence({
      ctx,
      turnCalls: [{ id: callId, name: "web_search", arguments: { query: "q" } }],
      resultsByCallId: new Map([[callId, {
        id: callId,
        name: "web_search",
        ok: true,
        content: { snippet: "z".repeat(200) }
      }]]),
      narration: {},
      turnSpend: { costUsd: 0, tokens: 0 },
      nextIndex: committed.length,
      isWriter: () => false,
      outputBudget
    });

    await commit("call-a");
    await commit("call-b");

    expect(Buffer.byteLength(committed[0]?.outputTail?.stdout ?? "", "utf8")).toBeLessThanOrEqual(64 + 8);
    expect(committed[1]?.outputTail).toEqual({
      stdout: "[tool output not captured: this run reached its output-capture budget]",
      truncated: true
    });
  });

  it("deduplicates replayed evidence by journal identity when provider call ids change", async () => {
    const { ctx, committed } = context(undefined);
    const committedEvidenceIds = new Set<string>();
    const metadata: JsonObject = {
      idempotencyKey: "dtsk-000000000000000000000000",
      journalStepId: `tool-${"a".repeat(64)}-1`,
      toolFingerprint: "a".repeat(64),
      journalOccurrence: 1
    };
    const commit = (callId: string, replayed: boolean) => commitTurnEvidence({
      ctx,
      turnCalls: [{ id: callId, name: "generic_status", arguments: { value: 1 } }],
      resultsByCallId: new Map([[callId, {
        id: callId,
        name: "generic_status",
        ok: true,
        content: { ok: true },
        metadata: { ...metadata, ...(replayed ? { replayed: true } : {}) }
      }]]),
      narration: {},
      turnSpend: { costUsd: 0, tokens: 0 },
      nextIndex: committed.length,
      isWriter: () => false,
      committedEvidenceIds
    });

    const first = await commit("provider-call-attempt-1", false);
    const replay = await commit("provider-call-attempt-2", true);

    expect(first.committed).toHaveLength(1);
    expect(first.committed[0]?.evidenceId).toBe("dtsk-000000000000000000000000");
    expect(durableToolEvidenceId({
      id: "provider-call-attempt-2",
      name: "generic_status",
      ok: true,
      content: { ok: true },
      metadata
    })).toBe("dtsk-000000000000000000000000");
    expect(replay).toEqual({ committed: [], nextIndex: 1 });
    expect(committed).toHaveLength(1);
  });
});

describe("writer-tool harvest carries the declarative artifact intent beside the host argv", () => {
  /**
   * The verification-completion seam (machine-exec false-negative fix): the prebuilt `command` stays
   * the byte-identical HOST realization, and `artifact` carries the venue-independent intent
   * (workspace-relative path + content digest) so a host driving a non-host-visible workspace can
   * realize the SAME check in the real venue. This test pins the evidence (agent-loop writer-tool)
   * leg of that seam on the host venue; the executor (command-plan) leg is proven end-to-end against
   * a REAL machine in `harness-os-machine-exec.test.ts`.
   */
  it("populates artifact.relativePath + artifact.sha256 matching the collected ref, command unchanged", async () => {
    const { createHash } = await import("node:crypto");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const artifacts = createArtifactFs({ root: scratchDir() });
    const { ctx, committed } = context(artifacts);
    const rootDir = ctx.workspace.rootDir;
    const writtenPath = "notes/report.txt";
    const bytes = Buffer.from("verified deliverable bytes\n", "utf8");
    mkdirSync(path.join(rootDir, "notes"), { recursive: true });
    writeFileSync(path.join(rootDir, writtenPath), bytes);
    const expectedSha = createHash("sha256").update(bytes).digest("hex");

    // Real collection into the content-addressed store (the same put the local provider performs).
    (ctx.sandbox as { collectArtifacts: unknown }).collectArtifacts = async (
      _workspace: unknown,
      patterns: readonly string[],
      store: ArtifactFS
    ): Promise<readonly ArtifactRef[]> => {
      expect(patterns).toEqual([writtenPath]);
      const ref = await store.put(bytes, { kind: "file", label: writtenPath });
      return [ref];
    };
    const verifyInputs: unknown[] = [];
    (ctx as { verify: unknown }).verify = async (input: unknown) => {
      verifyInputs.push(input);
      return { id: "gtr-test-1", status: "passed" };
    };

    const call: ToolCall = {
      id: "call-writer-1",
      name: "write_file",
      arguments: { path: writtenPath, content: "verified deliverable bytes\n" }
    };
    const result: ToolResult = { id: call.id, name: call.name, ok: true, content: { written: true } };
    const outcome = await commitTurnEvidence({
      ctx,
      turnCalls: [call],
      resultsByCallId: new Map([[call.id, result]]),
      narration: {},
      turnSpend: { costUsd: 0, tokens: 0 },
      nextIndex: 0,
      isWriter: (name: string) => name === "write_file"
    });

    expect(outcome.committed).toHaveLength(1);
    expect(outcome.committed[0]?.receiptStatus).toBe("passed");
    expect(outcome.committed[0]?.artifactRefs[0]?.sha256).toBe(expectedSha);
    expect(verifyInputs).toHaveLength(1);
    const input = verifyInputs[0] as {
      readonly command: readonly string[];
      readonly artifact?: { readonly relativePath: string; readonly sha256?: string };
    };
    // The host argv is UNCHANGED: content verification via host node against the workspace-joined path.
    expect(input.command[0]).toBe(process.execPath);
    expect(input.command[1]).toBe("-e");
    expect(input.command[3]).toBe(path.join(rootDir, writtenPath));
    expect(input.command[4]).toBe(expectedSha);
    // The declarative intent rides beside it, letting a machine-venue host realize the check in-venue.
    expect(input.artifact).toEqual({ relativePath: writtenPath, sha256: expectedSha });
    expect(committed).toHaveLength(1);
  });
});
