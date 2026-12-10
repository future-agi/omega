import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type OmegaDelegatedWorkArtifactRecord,
  type RunOutput
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import type { CodeWorkerMailboxBridgeResult } from "./code-worker-mailbox-bridge.js";
import {
  codeWorkerDelegatedSessionRecordInput,
  codeWorkerDelegatedWorkSession,
  maybeSaveCodeWorkerDelegatedSessionFromRun,
  type SaveCodeWorkerDelegatedSessionFromRunInput
} from "./code-worker-delegated-session-persistence.js";

describe("code-worker delegated-session persistence", () => {
  it("builds delegated-work session artifacts from code-worker run evidence", () => {
    const run = runInput();
    const session = codeWorkerDelegatedWorkSession([
      "--delegated-session-id",
      "delegated-session",
      "--plan-id",
      "plan-1",
      "--work-item-id",
      "work-item-1",
      "--worker",
      "agent:custom-worker",
      "--worker-name",
      "Custom Worker",
      "--integrator",
      "agent:custom-main",
      "--inherit-env",
      "--evidence-ref",
      "omega://evidence/manual",
      "--evidence-ref",
      " omega://evidence/manual "
    ], run);

    expect(session).toMatchObject({
      protocol: "omega-delegated-work-session/v0",
      sessionId: "delegated-session",
      status: "succeeded",
      planId: "plan-1",
      workItemId: "work-item-1",
      worker: expect.objectContaining({
        id: "agent:custom-worker",
        name: "Custom Worker"
      }),
      integrator: expect.objectContaining({
        id: "agent:custom-main"
      }),
      runtime: expect.objectContaining({
        kind: "code_worker",
        profileId: "profile-1",
        adapterId: "adapter-1",
        metadata: expect.objectContaining({
          runId: "run-1",
          traceId: "trace-1",
          providerId: "provider-1"
        })
      }),
      sandbox: {
        mode: "local",
        root: "/tmp/omega-workspace",
        network: "egress"
      },
      allowedTools: expect.arrayContaining([
        "terminal.exec",
        "terminal.read_file",
        "terminal.write_file",
        "terminal.list_files",
        "code_worker.ask_supervisor"
      ]),
      expectedEvidence: expect.arrayContaining([
        "agent mailbox transcript",
        "worker patch capture"
      ]),
      transcriptRefs: expect.arrayContaining([
        "omega://runtime-sessions/runtime-session-1",
        "omega://agent-mailbox-sessions/mailbox-session",
        `file:${path.resolve("trace.json")}`
      ]),
      evidenceRefs: expect.arrayContaining([
        "omega://traces/trace-1",
        "omega://code-worker-runs/run-1",
        "omega://delegated-work-artifact-records/patch-record",
        "omega://agent-mailbox-sessions/mailbox-session",
        "omega://agent-mailbox-deliveries/task-delivery",
        "omega://agent-mailbox-deliveries/result-delivery",
        `file:${path.resolve("out.json")}`,
        `file:${path.resolve("trace.json")}`,
        `file:${path.resolve("patch.diff")}`,
        "omega://evidence/manual"
      ]),
      patchRefs: ["omega://delegated-work-artifact-records/patch-record"],
      metadata: expect.objectContaining({
        noUiPrototype: true,
        runId: "run-1",
        traceId: "trace-1",
        providerId: "provider-1",
        sandboxRoot: "/tmp/omega-workspace",
        patchOut: path.resolve("patch.diff"),
        mailboxSessionId: "mailbox-session",
        mailboxDeliveryIds: [
          "omega://agent-mailbox-deliveries/task-delivery",
          "omega://agent-mailbox-deliveries/result-delivery"
        ]
      })
    });
  });

  it("builds delegated-work record inputs with ids, source, tags, and metadata", () => {
    const recordInput = codeWorkerDelegatedSessionRecordInput([
      "--delegated-record-id",
      "delegated-record",
      "--source",
      "omega-cli:test-chat",
      "--tag",
      "handoff",
      "--tag",
      " handoff "
    ], runInput());

    expect(recordInput).toMatchObject({
      id: "delegated-record",
      source: "omega-cli:test-chat",
      tags: ["code-worker", "terminal-worker", "no-ui-prototype", "handoff"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-chat",
        runId: "run-1",
        traceId: "trace-1"
      },
      artifact: expect.objectContaining({
        protocol: "omega-delegated-work-session/v0"
      })
    });
  });

  it("uses no-save defaults without optional patch, mailbox, or profile evidence", () => {
    const run = minimalRunInput();
    const session = codeWorkerDelegatedWorkSession([], run);
    const recordInput = codeWorkerDelegatedSessionRecordInput([], run);

    expect(session).toMatchObject({
      protocol: "omega-delegated-work-session/v0",
      sessionId: "delegated-code-worker-run-1",
      status: "succeeded",
      worker: expect.objectContaining({
        id: "omega-code-worker",
        agentId: "omega-code-worker",
        name: "Omega Code Worker"
      }),
      integrator: expect.objectContaining({
        id: "agent:main",
        agentId: "main",
        name: "Main Agent"
      }),
      runtime: expect.objectContaining({
        kind: "code_worker",
        metadata: expect.objectContaining({
          surface: "omega-code-worker-chat",
          runId: "run-1",
          traceId: "trace-1",
          providerId: "provider-1"
        })
      }),
      sandbox: {
        mode: "local",
        root: "/tmp/omega-workspace",
        network: "none"
      },
      artifactRefs: ["omega://code-worker-runs/run-1"],
      transcriptRefs: ["omega://runtime-sessions/runtime-session-1"],
      evidenceRefs: [
        "omega://traces/trace-1",
        "omega://code-worker-runs/run-1"
      ],
      metadata: expect.objectContaining({
        noUiPrototype: true,
        runId: "run-1",
        traceId: "trace-1",
        providerId: "provider-1"
      })
    });
    expect(session.allowedTools).not.toContain("code_worker.ask_supervisor");
    expect(session.expectedEvidence).not.toContain("agent mailbox transcript");
    expect(session.expectedEvidence).not.toContain("worker patch capture");
    expect(session.patchRefs).toEqual([]);
    expect(session.metadata).not.toHaveProperty("mailboxSessionId");
    expect(session.metadata).not.toHaveProperty("patchOut");
    expect(recordInput).toMatchObject({
      source: "omega-cli:code-worker-chat",
      tags: ["code-worker", "terminal-worker", "no-ui-prototype"]
    });
    expect(recordInput.id).toBeUndefined();
  });

  it("skips delegated-work saves when disabled", async () => {
    await expect(maybeSaveCodeWorkerDelegatedSessionFromRun({
      saveDelegatedSession: false,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      args: [],
      run: runInput()
    })).resolves.toBeUndefined();
  });

  it("saves delegated-work records through the injected saver", async () => {
    let savedInput: unknown;
    const record = await maybeSaveCodeWorkerDelegatedSessionFromRun({
      saveDelegatedSession: true,
      saveRecord: async (input) => {
        savedInput = input;
        return delegatedRecord({
          id: input.id ?? "delegated-record",
          artifact: input.artifact,
          source: input.source,
          tags: input.tags,
          metadata: input.metadata
        });
      },
      args: ["--record-id", "delegated-record", "--tag", "saved"],
      run: runInput()
    });

    expect(savedInput).toMatchObject({
      id: "delegated-record",
      tags: expect.arrayContaining(["saved"]),
      artifact: expect.objectContaining({
        sessionId: "delegated-code-worker-run-1"
      })
    });
    expect(record).toMatchObject({
      id: "delegated-record",
      kind: "delegated_work_session",
      source: "omega-cli:code-worker-chat"
    });
  });
});

function runInput(): SaveCodeWorkerDelegatedSessionFromRunInput {
  return {
    now: "2026-06-05T00:00:00.000Z",
    task: "Implement the delegated-work session persistence split.",
    sandboxRoot: "/tmp/omega-workspace",
    providerId: "provider-1",
    output: runOutput(),
    profile: profile(),
    outPath: "out.json",
    traceOut: "trace.json",
    patchRefs: ["omega://delegated-work-artifact-records/patch-record"],
    patchOut: "patch.diff",
    mailboxBridge: mailboxBridge()
  };
}

function minimalRunInput(): SaveCodeWorkerDelegatedSessionFromRunInput {
  return {
    now: "2026-06-05T00:00:00.000Z",
    task: "Implement the delegated-work session persistence split.",
    sandboxRoot: "/tmp/omega-workspace",
    providerId: "provider-1",
    output: runOutput()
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
    learningItems: [{} as never],
    memoriesWritten: [{} as never],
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

function mailboxBridge(): CodeWorkerMailboxBridgeResult {
  return {
    transport: "file",
    storePath: "agent-mailboxes.json",
    session: { id: "mailbox-session" },
    taskDelivery: { id: "task-delivery" },
    resultDelivery: { id: "result-delivery" },
    deliveryRefs: [
      "omega://agent-mailbox-deliveries/task-delivery",
      "omega://agent-mailbox-deliveries/result-delivery"
    ],
    supervisorTurns: []
  } as unknown as CodeWorkerMailboxBridgeResult;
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
    protocol: "omega-delegated-work-session/v0",
    kind: "delegated_work_session",
    status: "succeeded",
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
