import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimTerminalBenchOfficialHarborRuntimeCapability,
  createTerminalBenchOfficialHarborRuntimeCapability,
  createTerminalBenchOfficialVerifierIsolation,
  terminalBenchOfficialVerifierIsolationKwargs,
  type TerminalBenchOfficialHarborRuntimeReference
} from "@omega/bench";
import {
  createDelegatedWorkSession,
  createOmegaWorkerPatchCaptureFromGit,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type RunOutput,
  type TraceEvent
} from "@omega/core";
import {
  createOmegaTerminalWorkerProfile,
  type OmegaTerminalWorkerProfile
} from "@omega/code-worker-adapter";
import {
  alphaParityExecutionAttestationToJson,
  alphaParityOfficialGraderHandoffToJson,
  alphaParityReceiptToJson,
  createAlphaParityOfficialGraderHandoffRecorder,
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseRecorder,
  createAlphaParityRuntimeComposition,
  type AlphaParityExecutionAttestation,
  type AlphaParityOfficialGraderHandoff,
  type AlphaParityReceipt
} from "@omega/agent-harness/agent";
import type { CodeWorkerMailboxBridgeResult } from "./code-worker-mailbox-bridge.js";
import type { CodeWorkerPatchCaptureFromRunResult } from "./code-worker-patch-capture-persistence.js";
import {
  TuiReleaseRuntimeObservationLedger,
  type TuiConfiguredProviderRoute,
  type TuiReleaseRuntimeObservation
} from "./chat/tui/release-runtime-observation.js";
import {
  codeWorkerChatJsonResponse,
  codeWorkerChatTextResponse,
  createCodeWorkerChatRunReceipt
} from "./code-worker-chat-run-receipt.js";

const { observedExecutionAcceptances } = vi.hoisted(() => ({
  observedExecutionAcceptances: new WeakMap<object, unknown>()
}));
const temporaryHarborRoots: string[] = [];

vi.mock("@omega/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/core")>()),
  getObservedExecutedSpecAcceptance: (output: object) => observedExecutionAcceptances.get(output)
}));

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temporaryHarborRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("code-worker chat run receipts", () => {
  it("creates compact run receipts for persisted code-worker chat evidence", () => {
    const receipt = createCodeWorkerChatRunReceipt({
      now: "2026-06-05T00:00:00.000Z",
      baseTask: "Original task before resume.",
      task: "Compacted resume context plus current task.",
      sandboxRoot: "/tmp/omega-workspace",
      providerId: "provider-1",
      output: runOutput(),
      traceEvents: traceEvents(),
      runtimeLimits: {
        unboundedTurns: true,
        releaseGate: true,
        providerOperationDeadline: "none",
        terminalToolTimeoutMs: 0,
        progressWatchdog: "none",
        continuationCap: "none"
      },
      patchCapture: patchCapture(),
      mailboxBridge: mailboxBridge(),
      interactiveResume: interactiveResume(),
      profile: profile()
    });

    expect(receipt).toMatchObject({
      protocol: "omega-code-worker-chat-run/v0",
      action: "code-worker.chat",
      status: "succeeded",
      createdAt: "2026-06-05T00:00:00.000Z",
      runId: "run-1",
      traceId: "trace-1",
      sessionId: "runtime-session-1",
      agentId: "omega-code-worker",
      providerId: "provider-1",
      sandboxRoot: "/tmp/omega-workspace",
      originalTaskPreview: "Original task before resume.",
      taskPreview: "Compacted resume context plus current task.",
      content: "done",
      learningItems: 1,
      memoriesWritten: 1,
      traceEvents: 2,
      runtimeLimits: {
        unboundedTurns: true,
        releaseGate: true,
        providerOperationDeadline: "none",
        terminalToolTimeoutMs: 0,
        progressWatchdog: "none",
        continuationCap: "none"
      },
      patchCapture: expect.objectContaining({
        protocol: "omega-worker-patch-capture/v0",
        captureId: "patch-capture-1",
        recordId: "patch-record",
        recordRef: "omega://delegated-work-artifact-records/patch-record",
        patchOut: "patch.json"
      }),
      mailbox: {
        storePath: "agent-mailboxes.json",
        sessionId: "mailbox-session",
        taskDeliveryId: "task-delivery",
        resultDeliveryId: "result-delivery",
        deliveryRefs: [
          "omega://agent-mailbox-deliveries/task-delivery",
          "omega://agent-mailbox-deliveries/result-delivery"
        ],
        supervisorTurns: 1,
        unresolvedSupervisorTurns: 1
      },
      resumedInteractiveSession: {
        storePath: "delegated-work.json",
        recordId: "resume-record",
        receiptId: "resume-receipt",
        sessionId: "interactive-session",
        turns: 1,
        status: "active"
      },
      terminalWorkerProfile: expect.objectContaining({
        profileId: "profile-1"
      }),
      runtimeContract: expect.objectContaining({
        runtimeId: "runtime-1"
      }),
      adapterManifest: expect.objectContaining({
        adapterId: "adapter-1"
      }),
      metadata: {
        source: "omega-cli",
        surface: "code-worker-chat",
        noUiPrototype: true
      }
    });
    expect(receipt.toolResults).toEqual([
      expect.objectContaining({
        name: "terminal.write_file",
        ok: true
      })
    ]);
  });

  it("creates final JSON responses with rich patch, mailbox, and record payloads", () => {
    const artifact = createCodeWorkerChatRunReceipt({
      now: "2026-06-05T00:00:00.000Z",
      baseTask: "Task.",
      task: "Task.",
      sandboxRoot: "/tmp/omega-workspace",
      providerId: "provider-1",
      output: runOutput(),
      traceEvents: traceEvents()
    });
    const response = codeWorkerChatJsonResponse({
      artifact,
      output: runOutput(),
      sandboxRoot: "/tmp/omega-workspace",
      outPath: "run.json",
      traceOut: "trace.json",
      patchCapture: patchCapture(),
      mailboxBridge: mailboxBridge(),
      delegatedWorkRecord: delegatedSessionRecord(),
      interactiveSessionRecord: interactiveSessionRecord()
    });

    expect(response).toMatchObject({
      protocol: "omega-code-worker-chat-run/v0",
      out: "run.json",
      traceOut: "trace.json",
      patchOut: "patch.json",
      patchCapture: expect.objectContaining({
        protocol: "omega-worker-patch-capture/v0",
        captureId: "patch-capture-1"
      }),
      patchCaptureRecord: expect.objectContaining({
        id: "patch-record",
        kind: "worker_patch_capture"
      }),
      mailbox: expect.objectContaining({
        transport: "file",
        session: expect.objectContaining({ id: "mailbox-session" }),
        supervisorTurns: [
          expect.objectContaining({
            unresolved: true
          })
        ]
      }),
      delegatedWorkRecord: expect.objectContaining({
        id: "delegated-record",
        kind: "delegated_work_session"
      }),
      interactiveSessionRecord: expect.objectContaining({
        id: "interactive-record",
        kind: "interactive_worker_session"
      })
    });
  });

  it("creates text responses for human terminal output", () => {
    const text = codeWorkerChatTextResponse({
      artifact: {},
      output: runOutput({ content: [{ type: "text", text: "structured answer" }] as never }),
      sandboxRoot: "/tmp/omega-workspace",
      patchCapture: patchCapture(),
      mailboxBridge: mailboxBridge(),
      delegatedWorkRecord: delegatedSessionRecord(),
      interactiveSessionRecord: interactiveSessionRecord()
    });

    expect(text).toContain("Omega code-worker chat: run-1\n");
    expect(text).toContain("Sandbox: /tmp/omega-workspace\n");
    expect(text).toContain("Tools: 1\n");
    expect(text).toContain("Trace: trace-1\n");
    expect(text).toContain("Patch capture: patch-capture-1");
    expect(text).toContain("Patch capture record: patch-record\n");
    expect(text).toContain("Mailbox session: mailbox-session\n");
    expect(text).toContain("Delegated work record: delegated-record\n");
    expect(text).toContain("Interactive session record: interactive-record\n");
    expect(text).toContain("\"structured answer\"");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("rejects a static alpha composition at the runtime receipt archive boundary", () => {
    expect(() => createCodeWorkerChatRunReceipt({
      now: "2026-06-05T00:00:00.000Z",
      baseTask: "Task.",
      task: "Task.",
      sandboxRoot: "/tmp/omega-workspace",
      providerId: "provider-1",
      output: runOutput(),
      traceEvents: traceEvents(),
      agentTaskResult: {
        status: "completed",
        alphaParityReceipt: createAlphaParityRuntimeComposition().reference as never,
      },
    })).toThrow(/exact receipt issued by a completed harness run/i);
  });

  it("serializes a live official-grader handoff only under agentOfficialGraderHandoff and retains its runtime observation", () => {
    const { handoff, observation, output } = liveOfficialGraderHandoff();
    const artifact = receiptWithAgentResult({
      output,
      agentTaskResult: {
        status: "completed",
        alphaParityOfficialGraderHandoff: handoff
      },
      runtimeObservation: observation
    });

    expect(artifact.agentOfficialGraderHandoff).toEqual(
      JSON.parse(alphaParityOfficialGraderHandoffToJson(handoff))
    );
    expect(artifact).not.toHaveProperty("agentParity");
    expect(artifact).not.toHaveProperty("agentExecutionAttestation");
    expect(artifact.runtimeObservation).toBe(observation);
  });

  it("keeps a live verified receipt under the established agentParity root", () => {
    const { output, receipt } = liveReceipt();
    const artifact = receiptWithAgentResult({
      output,
      agentTaskResult: {
        status: "completed",
        alphaParityReceipt: receipt
      }
    });

    expect(artifact.agentParity).toEqual(JSON.parse(alphaParityReceiptToJson(receipt)));
    expect(artifact).not.toHaveProperty("agentExecutionAttestation");
    expect(artifact).not.toHaveProperty("agentOfficialGraderHandoff");
  });

  it("keeps a live execution attestation under its separate root", () => {
    const { attestation, output } = liveExecutionAttestation();
    const artifact = receiptWithAgentResult({
      output,
      agentTaskResult: {
        status: "completed",
        alphaParityExecutionAttestation: attestation
      }
    });

    expect(artifact.agentExecutionAttestation).toEqual(
      JSON.parse(alphaParityExecutionAttestationToJson(attestation))
    );
    expect(artifact).not.toHaveProperty("agentParity");
    expect(artifact).not.toHaveProperty("agentOfficialGraderHandoff");
  });

  it("rejects provided AgentTaskResult values with no evidence or multiple evidence objects", () => {
    const verified = liveReceipt();
    const unverified = liveExecutionAttestation();

    expect(() => receiptWithAgentResult({
      output: runOutput(),
      agentTaskResult: { status: "completed" }
    })).toThrow(/exactly one runtime-issued evidence object/i);

    expect(() => receiptWithAgentResult({
      output: verified.output,
      agentTaskResult: {
        status: "completed",
        alphaParityReceipt: verified.receipt,
        alphaParityExecutionAttestation: unverified.attestation
      }
    })).toThrow(/exactly one runtime-issued evidence object/i);
  });
});

function receiptWithAgentResult(input: {
  readonly output: RunOutput;
  readonly agentTaskResult: NonNullable<
    Parameters<typeof createCodeWorkerChatRunReceipt>[0]["agentTaskResult"]
  >;
  readonly runtimeObservation?: TuiReleaseRuntimeObservation;
}) {
  return createCodeWorkerChatRunReceipt({
    now: "2026-06-05T00:00:00.000Z",
    baseTask: "Task.",
    task: "Task.",
    sandboxRoot: "/tmp/omega-workspace",
    providerId: "provider-1",
    output: input.output,
    traceEvents: traceEvents(),
    agentTaskResult: input.agentTaskResult,
    ...(input.runtimeObservation === undefined
      ? {}
      : { runtimeObservation: input.runtimeObservation })
  });
}

let liveProofSequence = 0;

function liveReceipt(): {
  readonly output: RunOutput;
  readonly receipt: AlphaParityReceipt;
} {
  const completion = liveExecutedProof("verified");
  if (completion.kind !== "verified") {
    throw new Error(`expected live receipt, received ${completion.kind}`);
  }
  return {
    output: completion.output,
    receipt: completion.receipt
  };
}

function liveExecutionAttestation(): {
  readonly output: RunOutput;
  readonly attestation: AlphaParityExecutionAttestation;
} {
  const completion = liveExecutedProof("unverified");
  if (completion.kind !== "executed-unverified") {
    throw new Error(`expected live execution attestation, received ${completion.kind}`);
  }
  return {
    output: completion.output,
    attestation: completion.attestation
  };
}

function liveExecutedProof(status: "verified" | "unverified"):
  | {
      readonly kind: "verified";
      readonly output: RunOutput;
      readonly receipt: AlphaParityReceipt;
    }
  | {
      readonly kind: "executed-unverified";
      readonly output: RunOutput;
      readonly attestation: AlphaParityExecutionAttestation;
    } {
  liveProofSequence += 1;
  const sequence = liveProofSequence;
  const releaseAttempt = createAlphaParityReleaseAttempt("smoke");
  const composition = createAlphaParityRuntimeComposition().reference;
  const recorder = createAlphaParityReleaseRecorder({ releaseAttempt, composition });
  const output = runOutput({
    id: `run-live-proof-${sequence}`,
    traceId: `trace-live-proof-${sequence}`
  });
  const attemptNonce = `attempt-live-proof-${sequence}`;
  const containerNonce = `container-live-proof-${sequence}`;
  const containerId = createHash("sha256")
    .update(`container:${sequence}`)
    .digest("hex");

  observedExecutionAcceptances.set(output, Object.freeze({
    runId: output.id,
    traceId: output.traceId,
    runStartedAtMs: 10,
    acceptedAtMs: 40,
    runCompletedAtMs: 50,
    requirementEvidence: Object.freeze([Object.freeze({
      requirement: "The completed run satisfies the bound smoke requirement.",
      status
    })]),
    attempt: Object.freeze({
      startedAtMs: 20,
      operations: Object.freeze({ count: 1, commandCount: 1, failedCount: 0 }),
      docker: Object.freeze({
        implementationId: composition.executedVerification.verifierImplementationId,
        attemptNonce,
        completedAtMs: 30,
        containers: Object.freeze([Object.freeze({
          containerId,
          imageId: `sha256:${"a".repeat(64)}`,
          attemptNonce,
          containerNonce,
          labels: Object.freeze({
            "com.futureagi.omega.executed-verifier": "true",
            "com.futureagi.omega.executed-verifier-attempt": attemptNonce,
            "com.futureagi.omega.executed-verifier-container": containerNonce
          }),
          workspaceBindHash: "e".repeat(64),
          cleanupIdentity: containerId,
          cleanupCompletedAtMs: 30
        })])
      })
    })
  }));

  const completion = recorder.recordCompletedRunCompletion(output);
  if (completion.kind === "verified") {
    return { kind: completion.kind, output, receipt: completion.receipt };
  }
  if (completion.kind === "executed-unverified") {
    return { kind: completion.kind, output, attestation: completion.attestation };
  }
  throw new Error(`live proof was withheld: ${completion.failureCode}`);
}

function liveOfficialGraderHandoff(): {
  readonly output: RunOutput;
  readonly handoff: AlphaParityOfficialGraderHandoff;
  readonly observation: TuiReleaseRuntimeObservation;
} {
  liveProofSequence += 1;
  const sequence = liveProofSequence;
  const taskId = `terminal-bench-run-receipt-${sequence}`;
  const taskBindingSha256 = createHash("sha256").update(taskId).digest("hex");
  vi.stubEnv("TUI_SIM_RELEASE_TASK_ID", taskId);
  vi.stubEnv("TUI_SIM_RELEASE_TASK_BINDING_SHA256", taskBindingSha256);

  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const observationLedger = new TuiReleaseRuntimeObservationLedger({
    route: releaseRoute,
    mainAgentId: "omega-code-worker",
    testOnly: false,
    releaseAttempt
  });
  observationLedger.beginBenchmarkTrial();
  return withLiveOfficialHarborRuntime({
    sequence,
    taskId,
    taskBindingSha256
  }, (officialHarborRuntime) => {
    const recorder = createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt,
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime
    });
    const output = runOutput({
      id: `official-harbor-run-${sequence}`,
      traceId: `official-harbor-trace-${sequence}`,
      metadata: {
        adversarialVerification: {
          status: "deferred_to_official_grader",
          authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
          executedVerificationStatus: "not-run",
          capability: "isolated_source_dependencies"
        }
      }
    } as Partial<RunOutput>);
    const handoff = recorder.recordCompletedRun(output);
    if (handoff === undefined) {
      throw new Error(
        `live official-grader handoff was withheld: ${recorder.getLastFailureCode() ?? "unknown"}`
      );
    }
    observationLedger.bindCompletedOfficialGraderHandoff(handoff);
    return {
      output,
      handoff,
      observation: observationLedger.snapshot()
    };
  });
}

function releaseRoute(): TuiConfiguredProviderRoute {
  return {
    backend: "openai",
    provider: "openai",
    providerId: "gpt-5.6-terra",
    model: "gpt-5.6-terra",
    reasoningEffort: "xhigh",
    authMode: "oauth",
    oauthAccountBinding: `sha256:${"f".repeat(64)}`
  };
}

function withLiveOfficialHarborRuntime<T>(input: {
  readonly sequence: number;
  readonly taskId: string;
  readonly taskBindingSha256: string;
}, run: (reference: TerminalBenchOfficialHarborRuntimeReference) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-chat-harbor-capability-")));
  temporaryHarborRoots.push(root);
  const trialName = `official-alpha-trial-${input.sequence}`;
  const composeProject = trialName.toLowerCase();
  const containerId = createHash("sha256")
    .update(`harbor-container:${input.sequence}`)
    .digest("hex");
  const imageId = `sha256:${createHash("sha256")
    .update(`harbor-image:${input.sequence}`)
    .digest("hex")}`;
  const imageTag = `omega.test/${input.taskId}:fixture`;
  const dockerContext = `omega-chat-test-${input.sequence}`;
  const dockerEndpoint = `unix://${join(root, "docker.sock")}`;
  const taskRoot = join(root, "tasks", input.taskId);
  const trialRoot = join(root, "jobs", trialName);
  const dockerPath = join(root, "docker");
  const statePath = join(root, "docker-state.json");

  for (const directory of [
    join(taskRoot, "environment"),
    join(trialRoot, "agent"),
    join(trialRoot, "verifier"),
    join(trialRoot, "artifacts", "logs", "artifacts")
  ]) {
    mkdirSync(directory, { recursive: true });
  }

  const verifierIsolation = createTerminalBenchOfficialVerifierIsolation();
  const verifierKwargs = Object.fromEntries(
    terminalBenchOfficialVerifierIsolationKwargs(verifierIsolation).map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    })
  );
  writeFileSync(join(root, "jobs", "config.json"), JSON.stringify({
    verifier: {
      disable: false,
      import_path: verifierIsolation.verifierImportPath,
      kwargs: verifierKwargs
    },
    plugins: [{
      import_path: verifierIsolation.preflightPluginImportPath,
      kwargs: verifierKwargs
    }],
    environment: {
      type: "docker",
      import_path: null
    }
  }), "utf8");
  writeFileSync(join(taskRoot, "task.toml"), [
    "[task]",
    `name = ${JSON.stringify(`terminal-bench/${input.taskId}`)}`,
    "",
    "[[task.authors]]",
    "name = \"Omega Test\"",
    "",
    "[verifier]",
    "",
    "[environment]",
    `docker_image = ${JSON.stringify(imageTag)}`,
    "allow_internet = true",
    ""
  ].join("\n"), "utf8");

  const fakeDockerSource = `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.OMEGA_TEST_HARBOR_STATE, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "context" && args[1] === "show") process.stdout.write(state.context.Name + "\\n");
else if (args[0] === "context" && args[1] === "inspect") process.stdout.write(JSON.stringify(state.context));
else if (args[0] === "info") process.stdout.write(JSON.stringify(state.daemon));
else if (args[0] === "container" && args[1] === "inspect") process.stdout.write(JSON.stringify(state.container));
else if (args[0] === "image" && args[1] === "inspect") process.stdout.write(JSON.stringify(state.image));
else if (args[0] !== "exec") process.exit(64);
`;
  writeFileSync(dockerPath, fakeDockerSource, "utf8");
  chmodSync(dockerPath, 0o700);
  writeFileSync(statePath, JSON.stringify({
    container: {
      Id: containerId,
      Image: imageId,
      Name: `/${composeProject}-main-1`,
      AppArmorProfile: "docker-default",
      Config: {
        Image: imageTag,
        WorkingDir: "/app",
        Labels: {
          "com.docker.compose.container-number": "1",
          "com.docker.compose.oneoff": "False",
          "com.docker.compose.project": composeProject,
          "com.docker.compose.project.working_dir": join(taskRoot, "environment"),
          "com.docker.compose.service": "main"
        }
      },
      HostConfig: {
        NetworkMode: `${composeProject}_default`,
        Privileged: false,
        ReadonlyRootfs: false,
        PidMode: "",
        IpcMode: "private",
        UTSMode: "",
        UsernsMode: "",
        CgroupnsMode: "private",
        CapAdd: null,
        Devices: null,
        DeviceRequests: null,
        SecurityOpt: null,
        Sysctls: null,
        Links: null,
        VolumesFrom: null
      },
      State: { Running: true },
      Mounts: [
        harborBindMount(join(trialRoot, "verifier"), "/logs/verifier"),
        harborBindMount(join(trialRoot, "agent"), "/logs/agent"),
        harborBindMount(
          join(trialRoot, "artifacts", "logs", "artifacts"),
          "/logs/artifacts"
        )
      ]
    },
    image: {
      Id: imageId,
      Architecture: "amd64",
      Os: "linux",
      RepoDigests: [`omega.test/${input.taskId}@sha256:${"8".repeat(64)}`],
      RootFS: { Layers: [`sha256:${"7".repeat(64)}`] }
    },
    context: {
      Name: dockerContext,
      Endpoints: {
        docker: {
          Host: dockerEndpoint,
          SkipTLSVerify: false
        }
      }
    },
    daemon: {
      ID: `omega-chat-daemon-${input.sequence}`,
      Name: "omega-chat-test-engine",
      ServerVersion: "29.2.1",
      OSType: "linux",
      Architecture: "aarch64"
    }
  }), "utf8");

  for (const [key, value] of Object.entries({
    DOCKER_CERT_PATH: "",
    DOCKER_CONTEXT: dockerContext,
    DOCKER_HOST: "",
    DOCKER_TLS_VERIFY: "",
    OMEGA_TB_AGENT_PARITY: "1",
    OMEGA_TB_CONTAINER: containerId,
    OMEGA_TB_HARBOR_DOCKER_BIN: dockerPath,
    OMEGA_TB_HARBOR_DOCKER_BIN_SHA256: createHash("sha256")
      .update(fakeDockerSource, "utf8")
      .digest("hex"),
    OMEGA_TB_HARBOR_TRIAL_NAME: trialName,
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_OFFICIAL_RUN: "1",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    OMEGA_TEST_HARBOR_STATE: statePath,
    TUI_SIM_RELEASE_TASK_BINDING_SHA256: input.taskBindingSha256,
    TUI_SIM_RELEASE_TASK_ID: input.taskId,
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1"
  })) {
    vi.stubEnv(key, value);
  }

  const capability = createTerminalBenchOfficialHarborRuntimeCapability();
  const lease = claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
    taskId: input.taskId,
    taskBindingSha256: input.taskBindingSha256
  });
  return run(lease.reference);
}

function harborBindMount(source: string, destination: string) {
  return {
    Type: "bind",
    Source: source,
    Destination: destination,
    RW: true,
    Propagation: "rprivate"
  };
}

function runOutput(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-1",
    agentId: "omega-code-worker",
    sessionId: "runtime-session-1",
    content: "done",
    messages: [],
    toolResults: [
      {
        id: "tool-1",
        name: "terminal.write_file",
        ok: true,
        content: "wrote file"
      } as never
    ],
    learningItems: [{} as never],
    memoriesWritten: [{} as never],
    traceId: "trace-1",
    ...overrides
  };
}

function traceEvents(): TraceEvent[] {
  return [
    { id: "trace-event-1", traceId: "trace-1", runId: "run-1", kind: "run.started", timestamp: "2026-06-05T00:00:00.000Z", data: {} },
    { id: "trace-event-2", traceId: "trace-1", runId: "run-1", kind: "run.completed", timestamp: "2026-06-05T00:00:01.000Z", data: {} }
  ] as unknown as TraceEvent[];
}

function patchCapture(): CodeWorkerPatchCaptureFromRunResult {
  const capture = createOmegaWorkerPatchCaptureFromGit({
    captureId: "patch-capture-1",
    createdAt: "2026-06-05T00:00:00.000Z",
    method: "git-working-tree",
    workspaceRef: "file:/tmp/omega-workspace",
    baseRef: "base",
    headRef: "head",
    sessionId: "delegated-code-worker-run-1",
    statusPorcelain: " M omega-answer.txt\n",
    numstat: "1\t0\tomega-answer.txt\n",
    diffText: [
      "diff --git a/omega-answer.txt b/omega-answer.txt",
      "--- a/omega-answer.txt",
      "+++ b/omega-answer.txt",
      "@@ -0,0 +1 @@",
      "+answer"
    ].join("\n")
  });
  return {
    capture,
    patchOut: "patch.json",
    record: patchRecord(capture),
    recordRef: "omega://delegated-work-artifact-records/patch-record"
  };
}

function mailboxBridge(): CodeWorkerMailboxBridgeResult {
  const session = {
    protocol: "omega-agent-mailbox-session/v0",
    id: "mailbox-session",
    fingerprint: "mailbox-session-fingerprint",
    status: "open",
    objective: "Coordinate code-worker chat.",
    createdAt: "2026-06-05T00:00:00.000Z",
    updatedAt: "2026-06-05T00:00:00.000Z",
    participants: [],
    evidenceRefs: []
  } as unknown as AgentMailboxSession;
  const taskDelivery = delivery("task-delivery", "delegation");
  const resultDelivery = delivery("result-delivery", "response");
  return {
    transport: "file",
    storePath: "agent-mailboxes.json",
    session,
    taskDelivery,
    resultDelivery,
    deliveryRefs: [
      "omega://agent-mailbox-deliveries/task-delivery",
      "omega://agent-mailbox-deliveries/result-delivery"
    ],
    supervisorTurns: [
      {
        questionDelivery: delivery("question-delivery", "request"),
        unresolved: true
      }
    ]
  };
}

function delivery(id: string, intent: string): AgentMailboxDelivery {
  return {
    protocol: "omega-agent-mailbox-delivery/v0",
    id,
    fingerprint: `${id}-fingerprint`,
    sessionId: "mailbox-session",
    sequence: 1,
    status: "acknowledged",
    message: {
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
      intent,
      content: `${intent} content`,
      timestamp: "2026-06-05T00:00:00.000Z"
    },
    createdAt: "2026-06-05T00:00:00.000Z",
    updatedAt: "2026-06-05T00:00:00.000Z",
    attempts: 0,
    requiresAck: true,
    evidenceRefs: []
  } as unknown as AgentMailboxDelivery;
}

function interactiveResume() {
  return {
    storePath: "delegated-work.json",
    record: { id: "resume-record" },
    session: {
      receiptId: "resume-receipt",
      sessionId: "interactive-session",
      turns: [{}],
      status: "active"
    },
    contextPrompt: "Compacted context."
  } as never;
}

function profile(): OmegaTerminalWorkerProfile {
  return createOmegaTerminalWorkerProfile({
    profileId: "profile-1",
    name: "Profile One",
    runtimeId: "runtime-1",
    adapterId: "adapter-1",
    command: "omega-code-worker",
    args: ["chat"]
  });
}

function delegatedSessionRecord(): OmegaDelegatedWorkArtifactRecord {
  const artifact = createDelegatedWorkSession({
    sessionId: "delegated-code-worker-run-1",
    createdAt: "2026-06-05T00:00:00.000Z",
    updatedAt: "2026-06-05T00:00:00.000Z",
    status: "succeeded",
    objective: "Complete task.",
    worker: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
    integrator: { id: "agent:main", kind: "agent", agentId: "main" }
  });
  return delegatedRecord({
    id: "delegated-record",
    protocol: artifact.protocol,
    kind: "delegated_work_session",
    status: "succeeded",
    artifact
  });
}

function interactiveSessionRecord(): OmegaDelegatedWorkArtifactRecord {
  const artifact = {
    protocol: "omega-interactive-worker-session/v0",
    receiptId: "interactive-receipt",
    sessionId: "interactive-session",
    status: "ready",
    turns: [],
    metrics: {}
  } as unknown as OmegaInteractiveWorkerSession;
  return delegatedRecord({
    id: "interactive-record",
    protocol: "omega-interactive-worker-session/v0",
    kind: "interactive_worker_session",
    status: "ready",
    artifact
  });
}

function patchRecord(artifact: unknown): OmegaDelegatedWorkArtifactRecord {
  return delegatedRecord({
    id: "patch-record",
    protocol: "omega-worker-patch-capture/v0",
    kind: "worker_patch_capture",
    status: "captured",
    artifact
  });
}

function delegatedRecord(input: {
  readonly id: string;
  readonly protocol: string;
  readonly kind: string;
  readonly status: string;
  readonly artifact: unknown;
}): OmegaDelegatedWorkArtifactRecord {
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: input.protocol,
    kind: input.kind,
    status: input.status,
    createdAt: "2026-06-05T00:00:00.000Z",
    artifactCreatedAt: "2026-06-05T00:00:00.000Z",
    fingerprint: `${input.id}-fingerprint`,
    source: "test:code-worker-chat",
    tags: [],
    summary: {},
    artifact: input.artifact
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}
