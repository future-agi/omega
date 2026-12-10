import { describe, expect, it } from "vitest";
import {
  OMEGA_SOCIAL_LEARNING_PROTOCOL,
  defaultPatternDistiller,
  distillFromPeerTrace,
  type DistillFromPeerTraceInput,
  type PeerTrace,
  type SocialLearningCandidate,
  type SocialLearningDistiller,
  type SocialLearningDistillResult,
  type SocialLearningTaskDescriptor
} from "./social-learning.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AT = "2026-06-13T00:00:00.000Z";

const TASK: SocialLearningTaskDescriptor = {
  taskId: "task-bash-list-files",
  taskName: "List files in a directory",
  description: "Agent must list all .ts files under /src",
  tags: ["bash", "file_ops"]
};

const SUCCESSFUL_TRACE: PeerTrace = {
  peerId: "agent-alpha",
  peerLabel: "Alpha Agent",
  steps: [
    { step: 1, action: "bash", description: "Run ls -la /src", input: { cmd: "ls -la /src" }, output: { files: ["a.ts", "b.ts"] } },
    { step: 2, action: "bash", description: "Filter .ts files", input: { cmd: "ls /src/*.ts" }, output: { files: ["a.ts", "b.ts"] } },
    { step: 3, action: "return_result", description: "Return the file list", output: { result: ["a.ts", "b.ts"] } }
  ],
  outcome: "passed",
  note: "Used two bash calls then returned.",
  recordedAt: AT
};

const FAILED_TRACE: PeerTrace = {
  peerId: "agent-beta",
  peerLabel: "Beta Agent",
  steps: [
    { step: 1, action: "bash", input: { cmd: "ls /src" } },
    { step: 2, action: "bash", input: { cmd: "ls /no-such-dir" } }
  ],
  outcome: "failed",
  note: "Second bash errored.",
  recordedAt: AT
};

const UNKNOWN_OUTCOME_TRACE: PeerTrace = {
  peerId: "agent-gamma",
  steps: [{ step: 1, action: "bash" }],
  outcome: "unknown"
};

// ---------------------------------------------------------------------------
// Core contract: successful trace yields a candidate
// ---------------------------------------------------------------------------

describe("distillFromPeerTrace — successful trace", () => {
  it("returns a candidate when outcome is passed", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result).not.toBeUndefined();
  });

  it("candidate has status 'proposal' (never auto-adopted)", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.status).toBe("proposal");
  });

  it("candidate provenance.source is 'imitation'", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.provenance.source).toBe("imitation");
  });

  it("candidate provenance.peerId matches the peer trace", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.provenance.peerId).toBe("agent-alpha");
  });

  it("candidate provenance carries the task id and name", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.provenance.taskId).toBe("task-bash-list-files");
    expect(result?.provenance.taskName).toBe("List files in a directory");
  });

  it("candidate provenance.protocol is the correct constant", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.provenance.protocol).toBe(OMEGA_SOCIAL_LEARNING_PROTOCOL);
  });

  it("candidate has a non-empty pattern containing the task name", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.pattern).toContain("List files in a directory");
  });

  it("candidate has a non-empty skillSummary containing the peer id", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.skillSummary).toContain("agent-alpha");
  });

  it("candidate confidence is within [0, 1]", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.confidence).toBeGreaterThan(0);
    expect(result?.confidence).toBeLessThanOrEqual(1);
  });

  it("candidate has a unique id with prefix slc_", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.id).toMatch(/^slc_/);
  });

  it("candidate createdAt matches injected 'at'", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.createdAt).toBe(AT);
  });

  it("candidate tags include 'social-learning', 'imitation', peer id, task id, and task tags", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.tags).toContain("social-learning");
    expect(result?.tags).toContain("imitation");
    expect(result?.tags).toContain("agent-alpha");
    expect(result?.tags).toContain("task-bash-list-files");
    expect(result?.tags).toContain("bash");
    expect(result?.tags).toContain("file_ops");
  });

  it("candidate evidence records stepCount and peerId", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.evidence.stepCount).toBe(3);
    expect(result?.evidence.peerId).toBe("agent-alpha");
  });

  it("is deterministic: two calls with same input yield same pattern + confidence", () => {
    const input: DistillFromPeerTraceInput = { trace: SUCCESSFUL_TRACE, task: TASK, at: AT };
    const a = distillFromPeerTrace(input);
    const b = distillFromPeerTrace(input);
    expect(a?.pattern).toBe(b?.pattern);
    expect(a?.confidence).toBe(b?.confidence);
    expect(a?.skillSummary).toBe(b?.skillSummary);
  });
});

// ---------------------------------------------------------------------------
// FAIL-CLOSED: failed / unknown traces yield nothing
// ---------------------------------------------------------------------------

describe("distillFromPeerTrace — fail-closed on non-passing traces", () => {
  it("returns undefined for a failed trace (never imitate failure)", () => {
    const result = distillFromPeerTrace({ trace: FAILED_TRACE, task: TASK, at: AT });
    expect(result).toBeUndefined();
  });

  it("returns undefined for an unknown-outcome trace", () => {
    const result = distillFromPeerTrace({ trace: UNKNOWN_OUTCOME_TRACE, task: TASK, at: AT });
    expect(result).toBeUndefined();
  });

  it("a failed trace yields nothing even if steps look valid", () => {
    const traceWithGoodSteps: PeerTrace = {
      peerId: "agent-delta",
      steps: [
        { step: 1, action: "bash", description: "List files" },
        { step: 2, action: "return_result", description: "Return" }
      ],
      outcome: "failed"
    };
    const result = distillFromPeerTrace({ trace: traceWithGoodSteps, task: TASK, at: AT });
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Injected model-based distiller overrides default extractor
// ---------------------------------------------------------------------------

describe("distillFromPeerTrace — injected distiller", () => {
  const modelDistiller: SocialLearningDistiller = {
    distill(_trace: PeerTrace, task: SocialLearningTaskDescriptor): SocialLearningDistillResult {
      return {
        pattern: `MODEL_PATTERN:${task.taskId}`,
        skillSummary: `MODEL_SUMMARY:${task.taskId}`,
        confidence: 0.99,
        evidence: { source: "model" }
      };
    }
  };

  it("uses the injected distiller's pattern when provided", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT, distiller: modelDistiller });
    expect(result?.pattern).toBe("MODEL_PATTERN:task-bash-list-files");
  });

  it("uses the injected distiller's skillSummary", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT, distiller: modelDistiller });
    expect(result?.skillSummary).toBe("MODEL_SUMMARY:task-bash-list-files");
  });

  it("uses the injected distiller's confidence", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT, distiller: modelDistiller });
    expect(result?.confidence).toBe(0.99);
  });

  it("still enforces fail-closed: injected distiller + failed trace yields nothing", () => {
    const result = distillFromPeerTrace({ trace: FAILED_TRACE, task: TASK, at: AT, distiller: modelDistiller });
    expect(result).toBeUndefined();
  });

  it("provenance.source is still 'imitation' with injected distiller", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT, distiller: modelDistiller });
    expect(result?.provenance.source).toBe("imitation");
  });
});

// ---------------------------------------------------------------------------
// Discernment gate (caller-supplied)
// ---------------------------------------------------------------------------

describe("distillFromPeerTrace — discernment gate", () => {
  it("returns candidate when gate returns true", () => {
    const result = distillFromPeerTrace({
      trace: SUCCESSFUL_TRACE,
      task: TASK,
      at: AT,
      discernmentGate: (_c) => true
    });
    expect(result).not.toBeUndefined();
  });

  it("returns undefined when gate returns false (fail-closed)", () => {
    const result = distillFromPeerTrace({
      trace: SUCCESSFUL_TRACE,
      task: TASK,
      at: AT,
      discernmentGate: (_c) => false
    });
    expect(result).toBeUndefined();
  });

  it("gate receives the full candidate including provenance", () => {
    let capturedCandidate: SocialLearningCandidate | undefined;
    distillFromPeerTrace({
      trace: SUCCESSFUL_TRACE,
      task: TASK,
      at: AT,
      discernmentGate: (c) => {
        capturedCandidate = c;
        return true;
      }
    });
    expect(capturedCandidate?.provenance.source).toBe("imitation");
    expect(capturedCandidate?.provenance.peerId).toBe("agent-alpha");
  });

  it("gate can reject low-confidence candidates", () => {
    // Use a trace with no described steps (low density → low confidence from default distiller)
    const sparseTrace: PeerTrace = {
      peerId: "agent-sparse",
      steps: [{ step: 1, action: "bash" }], // no description
      outcome: "passed"
    };
    const result = distillFromPeerTrace({
      trace: sparseTrace,
      task: TASK,
      at: AT,
      discernmentGate: (c) => c.confidence >= 0.9 // high threshold
    });
    // density = 0, confidence = 0.55 < 0.9 → gate rejects
    expect(result).toBeUndefined();
  });

  it("gate is never called for a failed trace (fail-closed before gate)", () => {
    let gateCalled = false;
    const result = distillFromPeerTrace({
      trace: FAILED_TRACE,
      task: TASK,
      at: AT,
      discernmentGate: (_c) => {
        gateCalled = true;
        return true;
      }
    });
    expect(result).toBeUndefined();
    expect(gateCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_SOCIAL_LEARNING_PROTOCOL constant", () => {
  it("equals 'omega-social-learning/v0'", () => {
    expect(OMEGA_SOCIAL_LEARNING_PROTOCOL).toBe("omega-social-learning/v0");
  });
});

// ---------------------------------------------------------------------------
// defaultPatternDistiller (standalone tests)
// ---------------------------------------------------------------------------

describe("defaultPatternDistiller", () => {
  it("produces a pattern containing the task name", () => {
    const result = defaultPatternDistiller.distill(SUCCESSFUL_TRACE, TASK);
    expect(result.pattern).toContain("List files in a directory");
  });

  it("produces a pattern containing the action sequence", () => {
    const result = defaultPatternDistiller.distill(SUCCESSFUL_TRACE, TASK);
    expect(result.pattern).toContain("bash → bash → return_result");
  });

  it("produces higher confidence for described steps than undescribed steps", () => {
    const dense = defaultPatternDistiller.distill(SUCCESSFUL_TRACE, TASK); // 3/3 described
    const sparse: PeerTrace = {
      peerId: "p",
      steps: [{ step: 1, action: "bash" }, { step: 2, action: "ls" }], // 0/2 described
      outcome: "passed"
    };
    const sparseResult = defaultPatternDistiller.distill(sparse, TASK);
    expect(dense.confidence).toBeGreaterThan(sparseResult.confidence);
  });

  it("handles zero-step traces without throwing", () => {
    const emptyTrace: PeerTrace = { peerId: "p", steps: [], outcome: "passed" };
    const result = defaultPatternDistiller.distill(emptyTrace, TASK);
    expect(result.pattern).toContain("No action steps");
    expect(result.confidence).toBeGreaterThan(0);
  });

  it("is deterministic across two calls", () => {
    const a = defaultPatternDistiller.distill(SUCCESSFUL_TRACE, TASK);
    const b = defaultPatternDistiller.distill(SUCCESSFUL_TRACE, TASK);
    expect(a.pattern).toBe(b.pattern);
    expect(a.confidence).toBe(b.confidence);
    expect(a.skillSummary).toBe(b.skillSummary);
  });
});

// ---------------------------------------------------------------------------
// Metadata forwarding
// ---------------------------------------------------------------------------

describe("distillFromPeerTrace — metadata forwarding", () => {
  it("attaches caller metadata to the candidate", () => {
    const result = distillFromPeerTrace({
      trace: SUCCESSFUL_TRACE,
      task: TASK,
      at: AT,
      metadata: { runId: "run_xyz", orgId: "org_1" }
    });
    expect(result?.metadata?.runId).toBe("run_xyz");
    expect(result?.metadata?.orgId).toBe("org_1");
  });

  it("metadata is absent when not provided", () => {
    const result = distillFromPeerTrace({ trace: SUCCESSFUL_TRACE, task: TASK, at: AT });
    expect(result?.metadata).toBeUndefined();
  });
});
