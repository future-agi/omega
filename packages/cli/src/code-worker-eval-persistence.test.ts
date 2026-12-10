import { describe, expect, it } from "vitest";
import {
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import {
  codeWorkerEvalRecordInput,
  maybeSaveCodeWorkerEvalRecord
} from "./code-worker-eval-persistence.js";

describe("code-worker eval persistence", () => {
  it("builds eval record inputs with ids, source, tags, and session metadata", () => {
    const input = codeWorkerEvalRecordInput({
      args: [
        "--eval-record-id",
        "eval-record",
        "--source",
        "omega-cli:test-eval",
        "--tag",
        "custom",
        "--tag",
        "custom"
      ],
      record: sessionRecord(),
      session: interactiveSession(),
      evaluation: evaluation()
    });

    expect(input).toMatchObject({
      id: "eval-record",
      artifact: evaluation(),
      source: "omega-cli:test-eval",
      tags: ["code-worker", "interactive-worker-session-eval", "worker-session-eval", "session-1", "custom"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-eval",
        interactiveSessionRecordId: "session-record",
        interactiveSessionReceiptId: "receipt-1"
      }
    });
  });

  it("ignores flags whose next token is another flag", () => {
    const input = codeWorkerEvalRecordInput({
      args: ["--eval-record-id", "--source", "--tag", "--json"],
      record: sessionRecord(),
      session: interactiveSession(),
      evaluation: evaluation()
    });

    expect(input).not.toHaveProperty("id");
    expect(input.source).toBe("omega-cli:code-worker-eval");
    expect(input.tags).toEqual(["code-worker", "interactive-worker-session-eval", "worker-session-eval", "session-1"]);
  });

  it("treats empty CLI values as missing", () => {
    const input = codeWorkerEvalRecordInput({
      args: ["--eval-record-id", "", "--source", "", "--tag", ""],
      record: sessionRecord(),
      session: interactiveSession(),
      evaluation: evaluation()
    });

    expect(input).not.toHaveProperty("id");
    expect(input.source).toBe("omega-cli:code-worker-eval");
    expect(input.tags).toEqual(["code-worker", "interactive-worker-session-eval", "worker-session-eval", "session-1"]);
  });

  it("skips saving when saveEvalRecord is false", async () => {
    await expect(maybeSaveCodeWorkerEvalRecord({
      saveEvalRecord: false,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      args: [],
      record: sessionRecord(),
      session: interactiveSession(),
      evaluation: evaluation()
    })).resolves.toBeUndefined();
  });

  it("saves eval records through the injected saver", async () => {
    let savedInput: unknown;
    const record = await maybeSaveCodeWorkerEvalRecord({
      saveEvalRecord: true,
      saveRecord: async (input) => {
        savedInput = input;
        return delegatedRecord({
          id: input.id ?? "saved-eval-record",
          kind: "interactive_worker_session_eval",
          status: "passed",
          artifact: input.artifact,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
        });
      },
      args: ["--evaluation-record-id", "saved-eval-record", "--tag", "saved"],
      record: sessionRecord(),
      session: interactiveSession(),
      evaluation: evaluation()
    });

    expect(savedInput).toMatchObject({
      id: "saved-eval-record",
      tags: expect.arrayContaining(["saved"]),
      metadata: expect.objectContaining({ interactiveSessionRecordId: "session-record" })
    });
    expect(record).toMatchObject({
      id: "saved-eval-record",
      kind: "interactive_worker_session_eval"
    });
  });
});

function sessionRecord(): OmegaDelegatedWorkArtifactRecord {
  return delegatedRecord({
    id: "session-record",
    kind: "interactive_worker_session",
    status: "ready",
    artifact: interactiveSession()
  });
}

function delegatedRecord(input: {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly artifact: unknown;
  readonly source?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly metadata?: unknown;
}): OmegaDelegatedWorkArtifactRecord {
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: "omega-test-artifact/v0",
    kind: input.kind,
    status: input.status,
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

function interactiveSession(): OmegaInteractiveWorkerSession {
  return {
    protocol: "omega-interactive-worker-session/v0",
    receiptId: "receipt-1",
    sessionId: "session-1"
  } as unknown as OmegaInteractiveWorkerSession;
}

function evaluation(): OmegaInteractiveWorkerSessionEval {
  return {
    protocol: "omega-interactive-worker-session-eval/v0",
    evalId: "eval-1",
    status: "passed",
    score: 1,
    sessionId: "session-1"
  } as unknown as OmegaInteractiveWorkerSessionEval;
}
