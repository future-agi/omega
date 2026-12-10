import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createOmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import {
  FileAgentMailboxStore,
  FileOmegaDelegatedWorkArtifactStore,
  InMemoryOmegaWorkerRecoverySessionStore,
  SqliteOmegaDelegatedWorkArtifactStore,
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  agentMailboxSnapshotToJson,
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  applyOmegaWorkerRecoveryPlan,
  createDelegatedWorkSession,
  createOmegaCodeReviewReceipt,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  createOmegaWorkerPatchCaptureFromGit,
  createOmegaWorkerRecoveryPlanFromSessions,
  enqueueCodeWorkerPatchMerge,
  enqueueCodeWorkerPatchReview,
  evaluateOmegaInteractiveWorkerSession,
  evaluateOmegaWorkerPatchPolicy,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  SandboxExecutedVerificationInconclusiveError,
  omegaDelegatedWorkArtifactRecordToJson,
  openCodeWorkerPatchReleaseGate,
  recordCodeWorkerPatchConsolidation,
  recordCodeWorkerPatchMerge,
  recordCodeWorkerPatchReviewOutcome,
  recoveryRedeliveryId
} from "@omega/core";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  OmegaDelegatedWorkArtifactKind,
  Sandbox,
  SandboxCommandResult,
  SandboxRunCommand
} from "@omega/core";
import { codeWorkerCommand, type CodeWorkerCommandIo } from "./code-worker-command.js";
import { prototypeCommand } from "./prototype-command.js";
import { runtimeSessionCommand } from "./runtime-session-command.js";
import { speechProviderCommand } from "./speech-provider-command.js";
import { workersRecoveryCommand } from "./workers-recovery-command.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

/**
 * An env whose Omega home (inside `dir`) records `dir` trusted: these cases run commands in the worker's directory, and
 * a directory with no trust decision is reduced, so the run would stop at its first command.
 */
async function trustedEnvFor(dir: string): Promise<NodeJS.ProcessEnv> {
  const env = { OMEGA_HOME: path.join(dir, ".omega-home") };
  recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "fixture-trusted", env });
  return env;
}

function isHarnessSkepticRequest(request: Pick<ModelRequest, "messages">): boolean {
  return request.messages.some((message) =>
    typeof message.content === "string" && message.content.includes("You are an ADVERSARIAL VERIFIER.")
  );
}

function isExecutedSpecExtractionRequest(request: Pick<ModelRequest, "messages">): boolean {
  return request.messages.some((message) =>
    typeof message.content === "string" && message.content.includes("verification-contract extractor")
  );
}

function deterministicProviderContent(request: Pick<ModelRequest, "messages">, taskContent: string): string {
  return isHarnessSkepticRequest(request) ? "VERDICT: CORRECT" : taskContent;
}

function isHarnessSkepticChatCompletionRequest(request: unknown): boolean {
  if (typeof request !== "object" || request === null || !("messages" in request)) return false;
  const messages = (request as { messages?: unknown }).messages;
  return Array.isArray(messages) && messages.some((message) =>
    typeof message === "object" &&
    message !== null &&
    typeof (message as { content?: unknown }).content === "string" &&
    (message as { content: string }).content.includes("You are an ADVERSARIAL VERIFIER.")
  );
}

class CodeWorkerToolProvider implements ModelProvider {
  readonly id = "code-worker-test-model";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isExecutedSpecExtractionRequest(request)) {
      return {
        content: JSON.stringify({
          deliverables: [],
          statedCheck: null,
          properties: [],
          requiredMechanisms: [],
          mechanismGroundings: [],
          sizeLimits: []
        })
      };
    }
    if (isHarnessSkepticRequest(request)) {
      return { content: "VERDICT: CORRECT" };
    }
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Inspecting and writing the requested artifact.",
        toolCalls: [
          {
            id: "tool-write-answer",
            name: "terminal.write_file",
            arguments: {
              path: "omega-answer.txt",
              content: `task:${request.messages.at(-1)?.content}`
            }
          }
        ]
      };
    }
    return { content: "Created omega-answer.txt and verified the write through the tool result." };
  }
}

class CodeWorkerExecProvider implements ModelProvider {
  readonly id = "code-worker-exec-test-model";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isHarnessSkepticRequest(request)) {
      return { content: "VERDICT: CORRECT" };
    }
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Running concrete verification.",
        toolCalls: [
          {
            id: "tool-exec-verify",
            name: "terminal.exec",
            arguments: {
              cmd: "printf omega # api_key=secret-exec-key"
            }
          }
        ]
      };
    }
    return { content: "Verified with terminal.exec." };
  }
}

class CodeWorkerAskSupervisorProvider implements ModelProvider {
  readonly id = "code-worker-ask-supervisor-test-model";
  readonly supports = ["text", "file", "event"] as const;
  capturedToolNames: string[] = [];
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isHarnessSkepticRequest(request)) {
      return { content: "VERDICT: CORRECT" };
    }
    this.capturedToolNames = request.tools.map((tool) => tool.name);
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Need supervisor routing input.",
        toolCalls: [
          {
            id: "tool-ask-supervisor",
            name: "code_worker.ask_supervisor",
            arguments: {
              question: "Which package owns the supervisor handoff?",
              reason: "Need to place the implementation in the right module.",
              evidenceRefs: ["proof:ownership-question"]
            }
          }
        ]
      };
    }
    return { content: "Supervisor answered; continuing with the mailbox-native handoff." };
  }
}

class PromptEchoProvider implements ModelProvider {
  readonly id = "prompt-echo-test-model";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: deterministicProviderContent(request, `prompt:${request.messages.at(-1)?.content}`) };
  }
}

class FailingProvider implements ModelProvider {
  readonly id = "failing-test-model";
  readonly supports = ["text"] as const;

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    throw new Error("model unavailable for test");
  }
}

class NestedFetchFailureProvider implements ModelProvider {
  readonly id = "nested-fetch-failure-test-model";
  readonly supports = ["text"] as const;
  requests = 0;

  async generate(): Promise<ModelResponse> {
    this.requests += 1;
    const socketError = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const error = new TypeError("fetch failed") as TypeError & { cause?: unknown; replaySafe?: boolean };
    error.cause = socketError;
    error.replaySafe = true;
    throw error;
  }
}

class OverloadedFailureProvider implements ModelProvider {
  readonly id = "overloaded-failure-test-model";
  readonly supports = ["text"] as const;
  requests = 0;

  async generate(): Promise<ModelResponse> {
    this.requests += 1;
    throw new Error("Our servers are currently overloaded. Please try again later.");
  }
}

class EmptyFinalProvider implements ModelProvider {
  readonly id = "empty-final-test-model";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: deterministicProviderContent(request, "") };
  }
}

class AbortWaitingProvider implements ModelProvider {
  readonly id = "abort-waiting-test-model";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return new Promise((_resolve, reject) => {
      if (request.signal?.aborted) {
        reject(request.signal.reason instanceof Error ? request.signal.reason : new Error("aborted"));
        return;
      }
      request.signal?.addEventListener("abort", () => {
        reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
      }, { once: true });
    });
  }
}

class AbortAfterToolProvider implements ModelProvider {
  readonly id = "abort-after-tool-test-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Run one command before waiting.",
        toolCalls: [
          {
            id: "tool-exec-before-abort",
            name: "terminal.exec",
            arguments: {
              cmd: "printf omega-abort-proof"
            }
          }
        ]
      };
    }
    return new Promise((_resolve, reject) => {
      if (request.signal?.aborted) {
        reject(request.signal.reason instanceof Error ? request.signal.reason : new Error("aborted"));
        return;
      }
      request.signal?.addEventListener("abort", () => {
        reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
      }, { once: true });
    });
  }
}

class MemorySandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly files = new Map<string, string>();
  readonly commands: SandboxRunCommand[] = [];

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    return { exitCode: 0, stdout: "memory sandbox", stderr: "", timedOut: false };
  }

  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? "";
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }
}

class InconclusiveContainerSandbox implements Sandbox {
  readonly mode = "docker" as const;
  readonly files = new Map<string, string>();

  async run(): Promise<SandboxCommandResult> {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? "";
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }

  async beginExecutedVerificationAttempt(): Promise<never> {
    throw new SandboxExecutedVerificationInconclusiveError("source-services-required");
  }
}

describe("code-worker CLI command", () => {
  it("runs a no-UI terminal code-worker chat loop and writes evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-chat-"));
    try {
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const storePath = path.join(tmp, "delegated-work.sqlite");
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "write the Omega prototype artifact",
        "--sandbox-root",
        tmp,
        "--session-id",
        "code-worker-chat-session",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--store",
        storePath,
        "--record-id",
        "code-worker-chat-record",
        "--plan-id",
        "prototype-plan",
        "--work-item-id",
        "prototype-work-item",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        action: "code-worker.chat",
        status: "succeeded",
        sessionId: "code-worker-chat-session",
        providerId: "code-worker-test-model",
        toolResults: [
          expect.objectContaining({
            name: "terminal.write_file",
            ok: true
          })
        ],
        out: outPath,
        traceOut: tracePath,
        delegatedWorkRecord: expect.objectContaining({
          id: "code-worker-chat-record",
          kind: "delegated_work_session",
          sessionId: expect.stringContaining("delegated-code-worker-"),
          artifact: expect.objectContaining({
            protocol: "omega-delegated-work-session/v0",
            status: "succeeded",
            planId: "prototype-plan",
            workItemId: "prototype-work-item",
            runtime: expect.objectContaining({
              kind: "code_worker",
              metadata: expect.objectContaining({
                surface: "omega-code-worker-chat"
              })
            }),
            evidenceRefs: expect.arrayContaining([
              expect.stringContaining("omega://traces/"),
              expect.stringContaining("omega://code-worker-runs/")
            ])
          })
        })
      });
      expect(response.delegatedWorkRecord.artifact.protocol).not.toBe("omega-code-worker-chat-run/v0");
      expect(await readFile(path.join(tmp, "omega-answer.txt"), "utf8")).toBe("task:write the Omega prototype artifact");
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        traceEvents: expect.any(Number)
      });
      expect(JSON.parse(await readFile(tracePath, "utf8")).length).toBeGreaterThan(0);
      await expect(listSqliteDelegatedWorkRecords(storePath, "delegated_work_session")).resolves.toEqual([
        expect.objectContaining({
          id: "code-worker-chat-record",
          kind: "delegated_work_session",
          source: "omega-cli:code-worker-chat",
          tags: expect.arrayContaining(["code-worker", "terminal-worker", "no-ui-prototype"])
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("can run the native code-worker against an injected sandbox", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-injected-sandbox-"));
    try {
      const sandbox = new MemorySandbox();
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "write through injected sandbox",
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        sandboxFactory: () => sandbox,
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        providerId: "code-worker-test-model",
        toolResults: [
          expect.objectContaining({
            name: "terminal.write_file",
            ok: true
          })
        ]
      });
      expect(sandbox.files.get("omega-answer.txt")).toBe("task:write through injected sandbox");
      await expect(readFile(path.join(tmp, "omega-answer.txt"), "utf8")).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("threads the official alpha grader authority through the CLI into the runtime", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-official-grader-"));
    try {
      const tracePath = path.join(tmp, "trace.json");
      const stdout: string[] = [];
      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "configure a system service in the task container",
        "--sandbox-root",
        tmp,
        "--trace-out",
        tracePath,
        "--alpha-parity",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {
          OMEGA_TB_OFFICIAL_RUN: "1",
          OMEGA_TB_HARBOR_TRIAL_NAME: "official-alpha-cli-trial"
        },
        sandboxFactory: () => new InconclusiveContainerSandbox(),
        sandboxKind: "container",
        officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        status: "succeeded"
      });
      const trace = JSON.parse(await readFile(tracePath, "utf8")) as Array<{ kind: string }>;
      expect(trace.map((event) => event.kind)).toContain(
        "model.adversarial_verify.deferred_to_official_grader"
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes failed chat artifacts with partial trace when a run is aborted", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-chat-abort-"));
    try {
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const stdout: string[] = [];
      const abortController = new AbortController();
      const run = codeWorkerCommand([
        "chat",
        "--task",
        "wait until the watchdog aborts",
        "--sandbox-root",
        tmp,
        "--session-id",
        "code-worker-abort-session",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--json"
      ], {
        provider: new AbortWaitingProvider(),
        cwd: tmp,
        env: {},
        signal: abortController.signal,
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      setTimeout(() => abortController.abort(new Error("test watchdog abort")), 10);

      const exitCode = await run;
      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        action: "code-worker.chat",
        status: "failed",
        sessionId: "code-worker-abort-session",
        providerId: "abort-waiting-test-model",
        error: "test watchdog abort",
        out: outPath,
        traceOut: tracePath
      });
      const artifact = JSON.parse(await readFile(outPath, "utf8")) as any;
      expect(artifact).toMatchObject({
        status: "failed",
        error: "test watchdog abort",
        traceEvents: expect.any(Number)
      });
      expect(artifact.traceEvents).toBeGreaterThan(0);
      const trace = JSON.parse(await readFile(tracePath, "utf8")) as any[];
      expect(trace.map((event) => event.kind)).toContain("model.requested");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes failed chat artifacts and bounded transport diagnostics for non-abort runtime failures", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-chat-provider-failure-"));
    try {
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const stdout: string[] = [];
      const provider = new NestedFetchFailureProvider();

      const run = codeWorkerCommand([
        "chat",
        "--task",
        "persist provider failure evidence",
        "--sandbox-root",
        tmp,
        "--session-id",
        "code-worker-provider-failure-session",
        "--minimal",
        "--model-retries",
        "1",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--json"
      ], {
        provider,
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      await expect(run).rejects.toThrow("fetch failed");
      expect(provider.requests).toBe(2);
      expect(stdout).toEqual([]);
      const artifact = JSON.parse(await readFile(outPath, "utf8")) as any;
      expect(artifact).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        action: "code-worker.chat",
        status: "failed",
        sessionId: "code-worker-provider-failure-session",
        providerId: provider.id,
        error: "fetch failed",
        failure: {
          protocol: "omega-code-worker-failure/v0",
          aborted: false,
          errorName: "TypeError",
          causeName: "Error",
          causeCode: "UND_ERR_SOCKET",
          causeMessage: "other side closed",
          modelRetryCount: 1,
          modelRetries: [expect.objectContaining({
            attempt: 1,
            delayMs: expect.any(Number),
            reason: "fetch failed",
            causeCode: "UND_ERR_SOCKET"
          })]
        }
      });
      expect(artifact.failure.modelRetries[0].delayMs).toBeGreaterThanOrEqual(1);
      expect(artifact.failure.modelRetries[0].delayMs).toBeLessThanOrEqual(500);
      const trace = JSON.parse(await readFile(tracePath, "utf8")) as any[];
      expect(trace.map((event) => event.kind)).toContain("model.retry");
      expect(trace.map((event) => event.kind)).toContain("run.failed");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a structured provider-overload code for campaign recovery", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-chat-provider-overload-"));
    try {
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const provider = new OverloadedFailureProvider();
      const run = codeWorkerCommand([
        "chat",
        "--task",
        "persist provider overload evidence",
        "--sandbox-root",
        tmp,
        "--session-id",
        "code-worker-provider-overload-session",
        "--minimal",
        "--model-retries",
        "1",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--json"
      ], {
        provider,
        cwd: tmp,
        env: {},
        stdout: { write: () => true }
      });

      await expect(run).rejects.toThrow("currently overloaded");
      expect(provider.requests).toBe(2);
      const artifact = JSON.parse(await readFile(outPath, "utf8")) as any;
      expect(artifact.failure).toMatchObject({
        protocol: "omega-code-worker-failure/v0",
        aborted: false,
        errorName: "Error",
        errorCode: "OMEGA_PROVIDER_OVERLOADED",
        modelRetryCount: 1,
        modelRetries: [expect.objectContaining({
          attempt: 1,
          reason: "Our servers are currently overloaded. Please try again later."
        })]
      });
      const trace = JSON.parse(await readFile(tracePath, "utf8")) as any[];
      expect(trace.map((event) => event.kind)).toContain("model.retry");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists failed chat artifacts when a required final response stays empty", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-chat-empty-final-"));
    try {
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const stdout: string[] = [];

      const run = codeWorkerCommand([
        "chat",
        "--task",
        "finish with an explicit summary",
        "--sandbox-root",
        tmp,
        "--session-id",
        "code-worker-empty-final-session",
        "--require-final-content",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--json"
      ], {
        provider: new EmptyFinalProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      await expect(run).rejects.toThrow("The model returned no user-visible content during turn 1.");
      expect(stdout).toEqual([]);
      const artifact = JSON.parse(await readFile(outPath, "utf8")) as any;
      expect(artifact).toMatchObject({
        status: "failed",
        content: "",
        error: "The model returned no user-visible content during turn 1."
      });
      const trace = JSON.parse(await readFile(tracePath, "utf8")) as any[];
      expect(trace.map((event) => event.kind)).toContain("run.failed");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps completed tool results in failed chat artifacts when a later turn is aborted", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-chat-abort-tools-"));
    try {
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const stdout: string[] = [];
      const sandbox = new MemorySandbox();
      const abortController = new AbortController();
      const run = codeWorkerCommand([
        "chat",
        "--task",
        "run one command before the watchdog aborts",
        "--sandbox-root",
        tmp,
        "--session-id",
        "code-worker-abort-tools-session",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--json"
      ], {
        provider: new AbortAfterToolProvider(),
        cwd: tmp,
        env: await trustedEnvFor(tmp),
        sandboxFactory: () => sandbox,
        signal: abortController.signal,
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      setTimeout(() => abortController.abort(new Error("test watchdog abort after tool")), 50);

      const exitCode = await run;
      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        status: "failed",
        error: "test watchdog abort after tool",
        toolResults: [
          expect.objectContaining({
            name: "terminal.exec",
            ok: true,
            terminalExec: expect.objectContaining({
              commandPreview: "printf omega-abort-proof",
              exitCode: 0,
              timedOut: false
            })
          })
        ]
      });
      const artifact = JSON.parse(await readFile(outPath, "utf8")) as any;
      expect(artifact.toolResults).toHaveLength(1);
      expect(artifact.toolResults[0]).toMatchObject({
        name: "terminal.exec",
        terminalExec: expect.objectContaining({
          commandPreview: "printf omega-abort-proof"
        })
      });
      const trace = JSON.parse(await readFile(tracePath, "utf8")) as any[];
      expect(trace.map((event) => event.kind)).toContain("tool.finished");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("summarizes terminal exec verification evidence without leaking raw command secrets", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-exec-evidence-"));
    try {
      const stdout: string[] = [];
      const sandbox = new MemorySandbox();
      const secret = "secret-exec-key";

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "run verification",
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        provider: new CodeWorkerExecProvider(),
        sandboxFactory: () => sandbox,
        cwd: tmp,
        env: await trustedEnvFor(tmp),
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(sandbox.commands[0]).toMatchObject({
        command: "bash",
        args: ["-lc", `printf omega # api_key=${secret}`]
      });
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.toolResults).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "terminal.exec",
          ok: true,
          terminalExec: expect.objectContaining({
            commandSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
            commandPreview: "printf omega # api_key=[redacted]",
            cwd: ".",
            exitCode: 0,
            timedOut: false
          })
        })
      ]));
      expect(JSON.stringify(response)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("loads OpenAI-compatible provider config from env-file without leaking credential values", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-env-file-chat-"));
    try {
      const envFile = path.join(tmp, ".env");
      const outPath = path.join(tmp, "code-worker-run.json");
      const tracePath = path.join(tmp, "trace.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const secret = "secret-code-worker-key";
      await writeFile(envFile, [
        "export OMEGA_CODE_WORKER_BASE_URL=https://models.test/v1 # provider endpoint",
        "OMEGA_CODE_WORKER_MODEL=code-worker-frontier",
        `TEST_CODE_WORKER_API_KEY="${secret}" # operator comment`
      ].join("\n"), "utf8");

      let requestUrl = "";
      let authHeader = "";
      let requestBody: any;
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "report implementation status",
        "--sandbox-root",
        tmp,
        "--env-file",
        envFile,
        "--api-key-env",
        "TEST_CODE_WORKER_API_KEY",
        "--out",
        outPath,
        "--trace-out",
        tracePath,
        "--store",
        delegatedStorePath,
        "--record-id",
        "code-worker-env-file-record",
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-env-file-session",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
        fetch: async (url, init) => {
          requestUrl = String(url);
          authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
          const body = JSON.parse(String(init?.body));
          const harnessSkeptic = isHarnessSkepticChatCompletionRequest(body);
          if (!harnessSkeptic) {
            requestBody = body;
          }
          const content = harnessSkeptic
            ? "VERDICT: CORRECT"
            : "Env-file provider path completed without exposing credentials.";
          if (body.stream === true) {
            return new Response([
              `data: ${JSON.stringify({
                id: "chatcmpl-code-worker-env-file",
                model: "code-worker-frontier",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content },
                    finish_reason: "stop"
                  }
                ]
              })}`,
              `data: ${JSON.stringify({
                id: "chatcmpl-code-worker-env-file",
                model: "code-worker-frontier",
                choices: [],
                usage: {
                  prompt_tokens: 12,
                  completion_tokens: 8,
                  total_tokens: 20
                }
              })}`,
              "data: [DONE]",
              ""
            ].join("\n\n"), {
              headers: { "content-type": "text/event-stream" }
            });
          }
          return Response.json({
            id: "chatcmpl-code-worker-env-file",
            model: "code-worker-frontier",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content
                },
                finish_reason: "stop"
              }
            ],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 8,
              total_tokens: 20
            }
          });
        }
      });

      expect(exitCode).toBe(0);
      expect(requestUrl).toBe("https://models.test/v1/chat/completions");
      expect(authHeader).toBe(`Bearer ${secret}`);
      expect(requestBody).toMatchObject({
        model: "code-worker-frontier",
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user", content: "report implementation status" })
        ]),
        tools: expect.arrayContaining([
          expect.objectContaining({
            function: expect.objectContaining({ name: "terminal_exec" })
          })
        ])
      });

      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        providerId: "omega-code-worker-model",
        mailbox: expect.objectContaining({
          storePath: mailboxStorePath,
          session: expect.objectContaining({ id: "code-worker-env-file-session" })
        }),
        delegatedWorkRecord: expect.objectContaining({
          id: "code-worker-env-file-record"
        })
      });

      const artifactText = [
        stdout.join(""),
        await readFile(outPath, "utf8"),
        await readFile(tracePath, "utf8"),
        await readFile(delegatedStorePath, "utf8"),
        await readFile(mailboxStorePath, "utf8")
      ].join("\n");
      expect(artifactText).not.toContain(secret);
      expect(artifactText).not.toContain(`Bearer ${secret}`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs hosted chat through the server-url alias with mailbox and interactive-session evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-server-url-chat-"));
    const server = createServer();
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(delegatedStorePath);
      const apiKeyEnv = "OMEGA_TEST_CODE_WORKER_SERVER_URL_KEY";
      const apiKey = "hosted-code-worker-server-url-key";
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore, {
        requiredAuthorization: `Bearer ${apiKey}`
      });
      const serverUrl = await listenTestServer(server);
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "write hosted server-url alias evidence",
        "--server-url",
        `${serverUrl}/`,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-server-url-session",
        "--sandbox-root",
        tmp,
        "--record-id",
        "hosted-code-worker-server-url-delegated-record",
        "--interactive-session-record-id",
        "hosted-code-worker-server-url-interactive-record",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        providerId: "prompt-echo-test-model",
        mailbox: expect.objectContaining({
          transport: "server",
          serverUrl,
          session: expect.objectContaining({
            id: "hosted-code-worker-server-url-session"
          }),
          deliveryRefs: expect.arrayContaining([
            expect.stringContaining("omega://agent-mailbox-deliveries/")
          ])
        }),
        delegatedWorkRecord: expect.objectContaining({
          id: "hosted-code-worker-server-url-delegated-record"
        }),
        interactiveSessionRecord: expect.objectContaining({
          id: "hosted-code-worker-server-url-interactive-record",
          artifact: expect.objectContaining({
            protocol: "omega-interactive-worker-session/v0",
            sessionId: "hosted-code-worker-server-url-session",
            mailboxSessionId: "hosted-code-worker-server-url-session"
          })
        })
      });
      const snapshot = await mailboxStore.snapshot("hosted-code-worker-server-url-session");
      expect(snapshot.deliveries.map((delivery) => delivery.status)).toEqual([
        "acknowledged",
        "acknowledged"
      ]);
      await expect(delegatedStore.get("hosted-code-worker-server-url-delegated-record")).resolves.toMatchObject({
        kind: "delegated_work_session"
      });
      await expect(delegatedStore.get("hosted-code-worker-server-url-interactive-record")).resolves.toMatchObject({
        kind: "interactive_worker_session"
      });
    } finally {
      server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("lowers a code-worker run into an acknowledged mailbox transcript", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-chat-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.sqlite");
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "write mailbox-backed evidence",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-mailbox-session",
        "--mailbox-task-delivery-id",
        "code-worker-task-delivery",
        "--mailbox-result-delivery-id",
        "code-worker-result-delivery",
        "--store",
        delegatedStorePath,
        "--record-id",
        "code-worker-mailbox-delegated-record",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.mailbox).toMatchObject({
        storePath: mailboxStorePath,
        session: {
          protocol: "omega-agent-mailbox-session/v0",
          id: "code-worker-mailbox-session",
          status: "open"
        },
        taskDelivery: {
          protocol: "omega-agent-mailbox-delivery/v0",
          id: "code-worker-task-delivery",
          status: "acknowledged",
          message: expect.objectContaining({
            intent: "delegation",
            content: "write mailbox-backed evidence"
          }),
          acknowledgement: expect.objectContaining({
            status: "handled"
          })
        },
        resultDelivery: {
          protocol: "omega-agent-mailbox-delivery/v0",
          id: "code-worker-result-delivery",
          status: "acknowledged",
          parentDeliveryId: "code-worker-task-delivery",
          message: expect.objectContaining({
            intent: "response"
          }),
          acknowledgement: expect.objectContaining({
            status: "received"
          })
        },
        deliveryRefs: [
          "omega://agent-mailbox-deliveries/code-worker-task-delivery",
          "omega://agent-mailbox-deliveries/code-worker-result-delivery"
        ]
      });
      expect(response.delegatedWorkRecord.artifact).toMatchObject({
        transcriptRefs: expect.arrayContaining([
          "omega://agent-mailbox-sessions/code-worker-mailbox-session"
        ]),
        evidenceRefs: expect.arrayContaining([
          "omega://agent-mailbox-sessions/code-worker-mailbox-session",
          "omega://agent-mailbox-deliveries/code-worker-task-delivery",
          "omega://agent-mailbox-deliveries/code-worker-result-delivery"
        ])
      });
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("code-worker-mailbox-session");
      expect(snapshot.deliveries.map((delivery) => delivery.id)).toEqual([
        "code-worker-task-delivery",
        "code-worker-result-delivery"
      ]);
      expect(snapshot.summary.acknowledgedCount).toBe(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("lets a native code-worker ask and receive a supervisor answer through the mailbox", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-supervisor-ask-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.sqlite");
      const stdout: string[] = [];
      const provider = new CodeWorkerAskSupervisorProvider();

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "implement native supervisor handoff",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-supervisor-session",
        "--store",
        delegatedStorePath,
        "--save-interactive-session",
        "--worker-control-answer",
        "Place it in packages/cli/src/code-worker-command.ts and keep the protocol mailbox-native.",
        "--json"
      ], {
        provider,
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(provider.capturedToolNames).toContain("code_worker.ask_supervisor");
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.toolResults).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "code_worker.ask_supervisor",
          ok: true,
          contentPreview: expect.stringContaining("\"status\":\"answered\"")
        })
      ]));
      expect(response.toolResults[0]?.contentPreview).toContain("Place it in packages/cli/src/code-worker-command.ts");
      expect(response.mailbox.supervisorTurns).toEqual([
        expect.objectContaining({
          answerSource: "static",
          unresolved: false,
          questionDelivery: expect.objectContaining({
            message: expect.objectContaining({
              intent: "request",
              metadata: expect.objectContaining({ workerTurnKind: "question" })
            })
          }),
          answerDelivery: expect.objectContaining({
            message: expect.objectContaining({
              intent: "response",
              metadata: expect.objectContaining({
                workerTurnKind: "answer",
                workerControlProtocol: "omega-worker-control-channel/v0",
                workerControlAnswerSource: "static"
              })
            })
          })
        })
      ]);
      expect(response.interactiveSessionRecord.artifact.metrics).toMatchObject({
        workerQuestions: 1,
        unresolvedWorkerAsks: 0,
        workerResults: 1
      });
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("code-worker-supervisor-session");
      expect(snapshot.deliveries.map((delivery) => delivery.message.intent)).toEqual([
        "delegation",
        "request",
        "response",
        "response"
      ]);
      expect(snapshot.summary.acknowledgedCount).toBe(4);
      expect(response.delegatedWorkRecord.artifact.evidenceRefs).toEqual(expect.arrayContaining([
        expect.stringContaining("omega://agent-mailbox-deliveries/"),
        `omega://agent-mailbox-sessions/code-worker-supervisor-session`
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("records unresolved native code-worker supervisor asks when no answer source is configured", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-supervisor-unanswered-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.sqlite");
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "implement native supervisor handoff without a configured responder",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-unanswered-supervisor-session",
        "--store",
        delegatedStorePath,
        "--save-interactive-session",
        "--json"
      ], {
        provider: new CodeWorkerAskSupervisorProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.toolResults).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "code_worker.ask_supervisor",
          ok: true,
          contentPreview: expect.stringContaining("\"status\":\"unanswered\"")
        })
      ]));
      expect(response.mailbox.supervisorTurns).toEqual([
        expect.objectContaining({
          unresolved: true,
          questionDelivery: expect.objectContaining({
            message: expect.objectContaining({
              intent: "request",
              metadata: expect.objectContaining({ workerTurnKind: "question" })
            })
          })
        })
      ]);
      expect(response.mailbox.supervisorTurns[0]).not.toHaveProperty("answerDelivery");
      expect(response.interactiveSessionRecord.artifact).toMatchObject({
        status: "active",
        metrics: expect.objectContaining({
          workerQuestions: 1,
          unresolvedWorkerAsks: 1,
          workerResults: 1
        })
      });
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("code-worker-unanswered-supervisor-session");
      expect(snapshot.deliveries.map((delivery) => delivery.message.intent)).toEqual([
        "delegation",
        "request",
        "response"
      ]);
      expect(snapshot.summary.acknowledgedCount).toBe(3);

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-unanswered-supervisor-session",
        "--store",
        delegatedStorePath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(1);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "attention_required",
          passed: false,
          readinessStatus: "needs_response",
          gates: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: false,
            noPendingMailboxDeliveries: true,
            noUnresolvedWorkerAsks: false
          }),
          blockers: expect.arrayContaining([
            "Latest interactive code-worker session has 1 unresolved worker supervisor ask."
          ]),
          latestSession: expect.objectContaining({
            status: "active",
            summary: expect.objectContaining({
              workerQuestions: 1,
              workerResults: 1,
              unresolvedWorkerAsks: 1
            })
          }),
          mailbox: expect.objectContaining({
            found: true,
            summary: expect.objectContaining({
              pendingCount: 0
            })
          }),
          next: expect.objectContaining({
            statusCheckCommand: expect.stringContaining("omega code-worker status"),
            answerUnresolvedWorkerAskCommand: expect.stringContaining("omega code-worker answer-supervisor-ask code-worker-unanswered-supervisor-session"),
            continueAfterSupervisorAnswerCommand: expect.stringContaining("omega code-worker continue"),
            unresolvedWorkerAskDeliveryId: response.mailbox.supervisorTurns[0].questionDelivery.id,
            unresolvedWorkerAskDeliveryRef: `omega://agent-mailbox-deliveries/${response.mailbox.supervisorTurns[0].questionDelivery.id}`,
            unresolvedWorkerAskCount: 1
          })
        }
      });
      expect(proofResponse.proof.next.answerUnresolvedWorkerAskCommand).toContain(`--mailbox-store ${mailboxStorePath}`);
      expect(proofResponse.proof.next.answerUnresolvedWorkerAskCommand).toContain(`--store ${delegatedStorePath}`);
      expect(proofResponse.proof.next.answerUnresolvedWorkerAskCommand).toContain(`--question-delivery-id ${response.mailbox.supervisorTurns[0].questionDelivery.id}`);
      expect(proofResponse.proof.next.answerUnresolvedWorkerAskCommand).toContain("--json");
      expect(proofResponse.proof.next.statusCheckCommand).toContain(`--mailbox-store ${mailboxStorePath}`);
      expect(proofResponse.proof.next.statusCheckCommand).toContain(`--store ${delegatedStorePath}`);
      expect(proofResponse.proof.next.statusCheckCommand).toContain("--check --json");
      expect(proofResponse.proof.next.continueAfterSupervisorAnswerCommand).toContain(`--store ${delegatedStorePath}`);
      expect(proofResponse.proof.next.continueAfterSupervisorAnswerCommand).toContain(`--mailbox-store ${mailboxStorePath}`);
      expect(proofResponse.proof.next.continueAfterSupervisorAnswerCommand).toContain("--mailbox-session-id code-worker-unanswered-supervisor-session");

      const statusStdout: string[] = [];
      const statusExit = await codeWorkerCommand([
        "status",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-unanswered-supervisor-session",
        "--store",
        delegatedStorePath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { statusStdout.push(chunk); return true; } }
      });

      expect(statusExit).toBe(1);
      const statusResponse = JSON.parse(statusStdout.join("")) as any;
      expect(statusResponse).toMatchObject({
        protocol: "omega-code-worker-continuity-status/v0",
        action: "code-worker.status",
        started: true,
        readinessStatus: "needs_response",
        readiness: expect.objectContaining({
          hasInteractiveSession: true,
          hasEval: false,
          mailboxFound: true,
          pendingDeliveries: 0,
          unresolvedWorkerAsks: 1
        }),
        blockers: expect.arrayContaining([
          "Latest interactive code-worker session has 1 unresolved worker supervisor ask."
        ]),
        next: expect.objectContaining({
          statusCheckCommand: expect.stringContaining("omega code-worker status"),
          answerUnresolvedWorkerAskCommand: expect.stringContaining("omega code-worker answer-supervisor-ask code-worker-unanswered-supervisor-session"),
          continueAfterSupervisorAnswerCommand: expect.stringContaining("omega code-worker continue")
        })
      });
      expect(statusResponse.next.answerUnresolvedWorkerAskCommand).toContain(`--store ${delegatedStorePath}`);
      expect(statusResponse.next.answerUnresolvedWorkerAskCommand).toContain(`--mailbox-store ${mailboxStorePath}`);
      expect(statusResponse.next.answerUnresolvedWorkerAskCommand).toContain(`--question-delivery-id ${response.mailbox.supervisorTurns[0].questionDelivery.id}`);
      expect(statusResponse.next.statusCheckCommand).toContain(`--mailbox-store ${mailboxStorePath}`);
      expect(statusResponse.next.statusCheckCommand).toContain(`--store ${delegatedStorePath}`);
      expect(statusResponse.next.statusCheckCommand).toContain("--check --json");

      const briefStdout: string[] = [];
      const briefExit = await codeWorkerCommand([
        "brief",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-unanswered-supervisor-session",
        "--store",
        delegatedStorePath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { briefStdout.push(chunk); return true; } }
      });

      expect(briefExit).toBe(1);
      const briefResponse = JSON.parse(briefStdout.join("")) as any;
      expect(briefResponse).toMatchObject({
        brief: {
          status: "needs_response",
          readiness: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: false,
            mailboxFound: true,
            pendingDeliveries: 0,
            unresolvedWorkerAsks: 1
          }),
          next: expect.objectContaining({
            statusCheckCommand: expect.stringContaining("omega code-worker status"),
            answerUnresolvedWorkerAskCommand: expect.stringContaining("omega code-worker answer-supervisor-ask code-worker-unanswered-supervisor-session"),
            continueAfterSupervisorAnswerCommand: expect.stringContaining("omega code-worker continue")
          })
        }
      });
      expect(briefResponse.caseFile.status).toBe("needs_response");
      expect(briefResponse.caseFile.blockers).toEqual(expect.arrayContaining([
        "Latest interactive code-worker session has 1 unresolved worker supervisor ask."
      ]));

      const answerStdout: string[] = [];
      const answerExit = await codeWorkerCommand([
        "answer-supervisor-ask",
        "code-worker-unanswered-supervisor-session",
        "--answer",
        "Use the code-worker mailbox bridge and keep the answer in the Omega worker-control channel.",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--store",
        delegatedStorePath,
        "--question-delivery-id",
        response.mailbox.supervisorTurns[0].questionDelivery.id,
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { answerStdout.push(chunk); return true; } }
      });

      expect(answerExit).toBe(0);
      const answerResponse = JSON.parse(answerStdout.join("")) as any;
      expect(answerResponse).toMatchObject({
        protocol: "omega-code-worker-supervisor-answer-repair/v0",
        action: "code-worker.answer-supervisor-ask",
        questionDeliveryId: response.mailbox.supervisorTurns[0].questionDelivery.id,
        before: expect.objectContaining({
          unresolvedWorkerAsks: 1
        }),
        after: expect.objectContaining({
          status: "ready",
          unresolvedWorkerAsks: 0
        }),
        answerDelivery: expect.objectContaining({
          status: "acknowledged",
          parentDeliveryId: response.mailbox.supervisorTurns[0].questionDelivery.id,
          message: expect.objectContaining({
            intent: "response",
            metadata: expect.objectContaining({
              workerTurnKind: "answer",
              stage: "manual_supervisor_answer",
              workerQuestionDeliveryId: response.mailbox.supervisorTurns[0].questionDelivery.id
            })
          }),
          acknowledgement: expect.objectContaining({
            status: "handled"
          })
        }),
        sessionRecord: expect.objectContaining({
          artifact: expect.objectContaining({
            status: "ready",
            metrics: expect.objectContaining({
              workerQuestions: 1,
              unresolvedWorkerAsks: 0
            })
          })
        }),
        evalRecord: expect.objectContaining({
          artifact: expect.objectContaining({
            status: "passed",
            metrics: expect.objectContaining({
              unresolvedWorkerAsks: 0
            })
          })
        })
      });
      const repairedSnapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("code-worker-unanswered-supervisor-session");
      expect(repairedSnapshot.deliveries.map((delivery) => delivery.message.intent)).toEqual([
        "delegation",
        "request",
        "response",
        "response"
      ]);
      expect(repairedSnapshot.summary.pendingCount).toBe(0);
      expect(repairedSnapshot.summary.acknowledgedCount).toBe(4);

      const repairedStatusStdout: string[] = [];
      const repairedStatusExit = await codeWorkerCommand([
        "status",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-unanswered-supervisor-session",
        "--store",
        delegatedStorePath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { repairedStatusStdout.push(chunk); return true; } }
      });
      expect(repairedStatusExit).toBe(0);
      const repairedStatusResponse = JSON.parse(repairedStatusStdout.join("")) as any;
      expect(repairedStatusResponse).toMatchObject({
        readinessStatus: "ready",
        readiness: expect.objectContaining({
          hasInteractiveSession: true,
          hasEval: true,
          mailboxFound: true,
          pendingDeliveries: 0,
          unresolvedWorkerAsks: 0
        }),
        next: expect.objectContaining({
          statusCheckCommand: expect.stringContaining("--check --json")
        })
      });
      expect(repairedStatusResponse.next).not.toHaveProperty("answerUnresolvedWorkerAskCommand");

      const repairedProofStdout: string[] = [];
      const repairedProofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-unanswered-supervisor-session",
        "--store",
        delegatedStorePath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { repairedProofStdout.push(chunk); return true; } }
      });
      expect(repairedProofExit).toBe(0);
      const repairedProofResponse = JSON.parse(repairedProofStdout.join("")) as any;
      expect(repairedProofResponse).toMatchObject({
        proof: {
          status: "passed",
          passed: true,
          readinessStatus: "ready",
          gates: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: true,
            noPendingMailboxDeliveries: true,
            noUnresolvedWorkerAsks: true
          }),
          latestSession: expect.objectContaining({
            status: "ready",
            summary: expect.objectContaining({
              workerQuestions: 1,
              unresolvedWorkerAsks: 0
            })
          })
        }
      });
      expect(repairedProofResponse.proof.next).not.toHaveProperty("answerUnresolvedWorkerAskCommand");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("saves and resumes a no-UI code-worker chat interactive session", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-interactive-chat-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.sqlite");
      const firstStdout: string[] = [];

      const firstExit = await codeWorkerCommand([
        "chat",
        "--task",
        "Remember the prior implementation decision: keep queue evidence durable.",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-interactive-mailbox",
        "--interactive-session-store",
        delegatedStorePath,
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { firstStdout.push(chunk); return true; } }
      });

      expect(firstExit).toBe(0);
      const firstResponse = JSON.parse(firstStdout.join("")) as any;
      expect(firstResponse.interactiveSessionRecord).toMatchObject({
        kind: "interactive_worker_session",
        artifact: expect.objectContaining({
          protocol: "omega-interactive-worker-session/v0",
          mailboxSessionId: "code-worker-interactive-mailbox",
          turns: expect.any(Array)
        })
      });
      const storedAfterFirst = await listSqliteDelegatedWorkRecords(delegatedStorePath, "interactive_worker_session");
      expect(storedAfterFirst).toHaveLength(1);

      const secondStdout: string[] = [];
      const secondExit = await codeWorkerCommand([
        "chat",
        "--task",
        "Continue now with the current implementation step.",
        "--sandbox-root",
        tmp,
        "--mailbox-store",
        mailboxStorePath,
        "--mailbox-session-id",
        "code-worker-interactive-mailbox",
        "--interactive-session-store",
        delegatedStorePath,
        "--resume-interactive-session",
        "latest",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { secondStdout.push(chunk); return true; } }
      });

      expect(secondExit).toBe(0);
      const secondResponse = JSON.parse(secondStdout.join("")) as any;
      expect(secondResponse.resumedInteractiveSession).toMatchObject({
        recordId: storedAfterFirst[0]!.id,
        receiptId: storedAfterFirst[0]!.artifactId,
        sessionId: "code-worker-interactive-mailbox"
      });
      expect(secondResponse.content).toContain("Previous interactive session receipt:");
      expect(secondResponse.content).toContain("Remember the prior implementation decision: keep queue evidence durable.");
      expect(secondResponse.content).toContain("Current task:");
      expect(secondResponse.content).toContain("Continue now with the current implementation step.");
      const storedAfterSecond = await listSqliteDelegatedWorkRecords(delegatedStorePath, "interactive_worker_session");
      expect(storedAfterSecond).toHaveLength(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("auto-resumes the latest hosted code-worker interactive session on continue", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-continue-resume-"));
    const server = createServer();
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(delegatedStorePath);
      const apiKeyEnv = "OMEGA_TEST_HOSTED_CONTINUE_KEY";
      const apiKey = "hosted-continue-key";
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore, {
        requiredAuthorization: `Bearer ${apiKey}`
      });
      const serverUrl = await listenTestServer(server);
      const chatStdout: string[] = [];

      const chatExit = await codeWorkerCommand([
        "chat",
        "--task",
        "Ask the supervisor which package owns the hosted continuation repair.",
        "--server-url",
        `${serverUrl}/`,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-continue-session",
        "--sandbox-root",
        tmp,
        "--created-at",
        "2026-06-04T01:00:00.000Z",
        "--interactive-session-record-id",
        "hosted-code-worker-continue-initial-session-record",
        "--json"
      ], {
        provider: new CodeWorkerAskSupervisorProvider(),
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { chatStdout.push(chunk); return true; } }
      });

      expect(chatExit).toBe(0);
      const chatResponse = JSON.parse(chatStdout.join("")) as any;
      const questionDeliveryId = chatResponse.mailbox.supervisorTurns[0].questionDelivery.id;
      expect(chatResponse.interactiveSessionRecord).toMatchObject({
        id: "hosted-code-worker-continue-initial-session-record",
        artifact: expect.objectContaining({
          sessionId: "hosted-code-worker-continue-session",
          metrics: expect.objectContaining({
            unresolvedWorkerAsks: 1
          })
        })
      });

      const manualAnswer = "Hosted supervisor answer: keep this in code-worker-interactive-session remote resume.";
      const answerStdout: string[] = [];
      const answerExit = await codeWorkerCommand([
        "answer-supervisor-ask",
        "hosted-code-worker-continue-session",
        "--answer",
        manualAnswer,
        "--question-delivery-id",
        questionDeliveryId,
        "--server-url",
        `${serverUrl}/`,
        "--server-api-key-env",
        apiKeyEnv,
        "--sandbox-root",
        tmp,
        "--now",
        "2026-06-04T01:00:05.000Z",
        "--interactive-session-record-id",
        "hosted-code-worker-continue-answer-session-record",
        "--eval-record-id",
        "hosted-code-worker-continue-answer-eval-record",
        "--json"
      ], {
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { answerStdout.push(chunk); return true; } }
      });

      expect(answerExit).toBe(0);
      const answerResponse = JSON.parse(answerStdout.join("")) as any;
      expect(answerResponse).toMatchObject({
        sessionRecord: expect.objectContaining({
          id: "hosted-code-worker-continue-answer-session-record",
          artifact: expect.objectContaining({
            status: "ready",
            metrics: expect.objectContaining({
              unresolvedWorkerAsks: 0
            })
          })
        }),
        evalRecord: expect.objectContaining({
          id: "hosted-code-worker-continue-answer-eval-record",
          artifact: expect.objectContaining({
            status: "passed"
          })
        })
      });

      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "continue",
        "--task",
        "Use the hosted supervisor answer in the next implementation step.",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-continue-session",
        "--sandbox-root",
        tmp,
        "--created-at",
        "2026-06-04T01:01:00.000Z",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        resumedInteractiveSession: {
          storePath: `${serverUrl}/delegated-work-artifacts`,
          recordId: "hosted-code-worker-continue-answer-session-record",
          receiptId: answerResponse.sessionRecord.artifact.receiptId,
          sessionId: "hosted-code-worker-continue-session",
          status: "ready"
        },
        mailbox: expect.objectContaining({
          transport: "server",
          serverUrl,
          session: expect.objectContaining({
            id: "hosted-code-worker-continue-session"
          })
        }),
        delegatedWorkRecord: expect.objectContaining({
          source: "omega-cli:code-worker-chat"
        }),
        interactiveSessionRecord: expect.objectContaining({
          source: "omega-cli:code-worker-chat-interactive-session",
          artifact: expect.objectContaining({
            sessionId: "hosted-code-worker-continue-session"
          })
        })
      });
      expect(response.content).toContain("Previous interactive session receipt:");
      expect(response.content).toContain(manualAnswer);
      expect(response.content).toContain("Current task:");
      expect(response.content).toContain("Use the hosted supervisor answer in the next implementation step.");
      const interactiveRecords = await delegatedStore.list({ kind: "interactive_worker_session" });
      expect(interactiveRecords).toHaveLength(3);
      expect(interactiveRecords.map((record) => record.id)).toEqual(expect.arrayContaining([
        "hosted-code-worker-continue-initial-session-record",
        "hosted-code-worker-continue-answer-session-record"
      ]));
      const continuedRecord = interactiveRecords.find((record) =>
        record.source === "omega-cli:code-worker-chat-interactive-session" &&
        record.id !== "hosted-code-worker-continue-initial-session-record" &&
        record.id !== "hosted-code-worker-continue-answer-session-record"
      );
      expect(continuedRecord).toMatchObject({
        source: "omega-cli:code-worker-chat-interactive-session",
        artifact: expect.objectContaining({
          sessionId: "hosted-code-worker-continue-session",
          metrics: expect.objectContaining({
            unresolvedWorkerAsks: 0
          })
        })
      });
    } finally {
      await closeTestServer(server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("continues a default no-UI code-worker session and auto-resumes prior context", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-continue-"));
    try {
      const defaultMailboxStorePath = path.join(tmp, ".omega", "agent-mailboxes.json");
      const defaultDelegatedStorePath = path.join(tmp, ".omega", "delegated-work.json");
      const briefPath = path.join(tmp, ".omega", "code-worker-brief.json");
      const proofPath = path.join(tmp, ".omega", "code-worker-proof.json");
      const proofReleaseEvidencePath = path.join(tmp, ".omega", "code-worker-proof-release-evidence.json");
      const prototypeReadinessPath = path.join(tmp, ".omega", "no-ui-prototype-readiness.json");
      const providerEnvPath = path.join(tmp, ".omega", "code-worker.env");
      const firstStdout: string[] = [];

      const firstExit = await codeWorkerCommand([
        "continue",
        "--task",
        "Remember this continuity decision: default worker sessions should resume automatically.",
        "--sandbox-root",
        tmp,
        "--created-at",
        "2026-06-04T00:00:00.000Z",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { firstStdout.push(chunk); return true; } }
      });

      expect(firstExit).toBe(0);
      const firstResponse = JSON.parse(firstStdout.join("")) as any;
      expect(firstResponse).toMatchObject({
        protocol: "omega-code-worker-chat-run/v0",
        mailbox: expect.objectContaining({
          storePath: defaultMailboxStorePath,
          session: expect.objectContaining({
            id: "omega-code-worker-continuity"
          })
        }),
        delegatedWorkRecord: expect.objectContaining({
          kind: "delegated_work_session"
        }),
        interactiveSessionRecord: expect.objectContaining({
          kind: "interactive_worker_session",
          artifact: expect.objectContaining({
            mailboxSessionId: "omega-code-worker-continuity"
          })
        })
      });
      expect(firstResponse).not.toHaveProperty("resumedInteractiveSession");
      expect(firstResponse.content).toContain("Remember this continuity decision");

      const storedAfterFirst = await new FileOmegaDelegatedWorkArtifactStore(defaultDelegatedStorePath).list({ kind: "interactive_worker_session" });
      expect(storedAfterFirst).toHaveLength(1);
      const firstMailbox = await new FileAgentMailboxStore(defaultMailboxStorePath).snapshot("omega-code-worker-continuity");
      expect(firstMailbox.summary.acknowledgedCount).toBe(2);

      const secondStdout: string[] = [];
      const secondExit = await codeWorkerCommand([
        "continue",
        "--task",
        "Use the remembered continuity decision in this next step.",
        "--sandbox-root",
        tmp,
        "--created-at",
        "2026-06-04T00:00:01.000Z",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { secondStdout.push(chunk); return true; } }
      });

      expect(secondExit).toBe(0);
      const secondResponse = JSON.parse(secondStdout.join("")) as any;
      expect(secondResponse).toMatchObject({
        resumedInteractiveSession: {
          recordId: storedAfterFirst[0]!.id,
          sessionId: "omega-code-worker-continuity"
        },
        mailbox: expect.objectContaining({
          storePath: defaultMailboxStorePath,
          session: expect.objectContaining({
            id: "omega-code-worker-continuity"
          })
        })
      });
      expect(secondResponse.content).toContain("Previous interactive session receipt:");
      expect(secondResponse.content).toContain("default worker sessions should resume automatically");
      expect(secondResponse.content).toContain("Use the remembered continuity decision in this next step.");

      const storedAfterSecond = await new FileOmegaDelegatedWorkArtifactStore(defaultDelegatedStorePath).list({ kind: "interactive_worker_session" });
      expect(storedAfterSecond).toHaveLength(2);
      const secondMailbox = await new FileAgentMailboxStore(defaultMailboxStorePath).snapshot("omega-code-worker-continuity");
      expect(secondMailbox.summary.acknowledgedCount).toBe(4);

      const statusStdout: string[] = [];
      const statusExit = await codeWorkerCommand([
        "status",
        "--sandbox-root",
        tmp,
        "--recent",
        "2",
        "--env-file",
        providerEnvPath,
        "--model",
        "omega-real-model",
        "--base-url",
        "https://models.test/v1",
        "--api-key-env",
        "OMEGA_CODE_WORKER_API_KEY",
        "--api-key",
        "secret-code-worker-key",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { statusStdout.push(chunk); return true; } }
      });

      expect(statusExit).toBe(0);
      const status = JSON.parse(statusStdout.join("")) as any;
      expect(status).toMatchObject({
        protocol: "omega-code-worker-continuity-status/v0",
        action: "code-worker.status",
        started: true,
        baseDir: tmp,
        storePath: defaultDelegatedStorePath,
        mailboxStorePath: defaultMailboxStorePath,
        sessionId: "omega-code-worker-continuity",
        interactiveSessions: {
          count: 2,
          latest: expect.objectContaining({
            recordId: storedAfterSecond[1]!.id,
            status: "ready",
            turns: 4
          })
        },
        mailbox: {
          found: true,
          summary: expect.objectContaining({
            deliveryCount: 4,
            acknowledgedCount: 4
          }),
          recentDeliveries: expect.any(Array)
        }
      });
      expect(status.mailbox.recentDeliveries).toHaveLength(2);
      expect(status.next.continueCommand).toContain("omega code-worker continue");
      expect(status.next.continueCommand).toContain(`--env-file ${providerEnvPath}`);
      expect(status.next.continueCommand).toContain("--model omega-real-model");
      expect(status.next.continueCommand).toContain("--base-url https://models.test/v1");
      expect(status.next.continueCommand).toContain("--api-key-env OMEGA_CODE_WORKER_API_KEY");
      expect(JSON.stringify(status.next)).not.toContain("secret-code-worker-key");

      const evalStdout: string[] = [];
      const evalExit = await codeWorkerCommand([
        "eval",
        "latest",
        "--sandbox-root",
        tmp,
        "--minimum-score",
        "0.5",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { evalStdout.push(chunk); return true; } }
      });

      expect(evalExit).toBe(0);
      const evaluation = JSON.parse(evalStdout.join("")) as any;
      expect(evaluation).toMatchObject({
        protocol: "omega-code-worker-continuity-eval/v0",
        action: "code-worker.eval",
        found: true,
        storePath: defaultDelegatedStorePath,
        sessionRecord: expect.objectContaining({
          id: storedAfterSecond[1]!.id,
          kind: "interactive_worker_session"
        }),
        evaluation: expect.objectContaining({
          protocol: "omega-interactive-worker-session-eval/v0",
          status: "passed",
          interactiveSessionRecordId: storedAfterSecond[1]!.id,
          sessionId: "omega-code-worker-continuity"
        }),
        evalRecord: expect.objectContaining({
          kind: "interactive_worker_session_eval"
        })
      });
      const evalRecords = await new FileOmegaDelegatedWorkArtifactStore(defaultDelegatedStorePath).list({ kind: "interactive_worker_session_eval" });
      expect(evalRecords).toHaveLength(1);
      expect(evalRecords[0]!.artifactId).toBe(evaluation.evaluation.evalId);

      const briefStdout: string[] = [];
      const briefExit = await codeWorkerCommand([
        "brief",
        "--sandbox-root",
        tmp,
        "--recent-turns",
        "2",
        "--recent-deliveries",
        "2",
        "--env-file",
        providerEnvPath,
        "--model",
        "omega-real-model",
        "--base-url",
        "https://models.test/v1",
        "--api-key-env",
        "OMEGA_CODE_WORKER_API_KEY",
        "--api-key",
        "secret-code-worker-key",
        "--out",
        briefPath,
        "--save-case-file",
        "--case-file-id",
        "omega-code-worker-continuity-case",
        "--case-file-record-id",
        "omega-code-worker-continuity-case-record",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { briefStdout.push(chunk); return true; } }
      });

      expect(briefExit).toBe(0);
      const briefResponse = JSON.parse(briefStdout.join("")) as any;
      expect(briefResponse).toMatchObject({
        out: briefPath,
        brief: {
          protocol: "omega-code-worker-continuity-brief/v0",
          action: "code-worker.brief",
          status: "ready",
          baseDir: tmp,
          storePath: defaultDelegatedStorePath,
          mailboxStorePath: defaultMailboxStorePath,
          sessionId: "omega-code-worker-continuity",
          readiness: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: true,
            evalStatus: "passed",
            mailboxFound: true,
            pendingDeliveries: 0
          }),
          latestSession: expect.objectContaining({
            recordId: storedAfterSecond[1]!.id,
            status: "ready",
            recentTurns: expect.any(Array)
          }),
          latestEval: expect.objectContaining({
            recordId: evalRecords[0]!.id,
            summary: expect.objectContaining({
              status: "passed",
              evalId: evaluation.evaluation.evalId
            })
          }),
          mailbox: expect.objectContaining({
            summary: expect.objectContaining({
              deliveryCount: 4,
              acknowledgedCount: 4
            }),
            recentDeliveries: expect.any(Array)
          }),
          next: expect.objectContaining({
            continueCommand: expect.stringContaining("omega code-worker continue"),
            evalCommand: expect.stringContaining("omega code-worker eval latest"),
            statusCheckCommand: expect.stringContaining("omega code-worker status"),
            daemonCommand: expect.stringContaining("omega code-worker daemon")
          })
        },
        caseFile: expect.objectContaining({
          protocol: "omega-code-agent-session/v0",
          caseFileId: "omega-code-worker-continuity-case",
          status: "ready",
          sessionId: "omega-code-worker-continuity",
          mailboxSessionId: "omega-code-worker-continuity",
          workspaceRoot: tmp,
          latestInteractiveSession: expect.objectContaining({
            id: storedAfterSecond[1]!.id,
            kind: "interactive_worker_session",
            status: "ready"
          }),
          latestEval: expect.objectContaining({
            id: evalRecords[0]!.id,
            kind: "interactive_worker_session_eval",
            status: "passed"
          }),
          readiness: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: true,
            pendingDeliveries: 0
          }),
          evidenceRefs: expect.arrayContaining([
            `omega://delegated-work-artifact-records/${storedAfterSecond[1]!.id}`,
            `omega://delegated-work-artifact-records/${evalRecords[0]!.id}`,
            "omega://agent-mailbox-sessions/omega-code-worker-continuity"
          ]),
          artifactRefs: expect.arrayContaining([`file:${path.resolve(briefPath)}`])
        }),
        caseFileRecord: expect.objectContaining({
          id: "omega-code-worker-continuity-case-record",
          kind: "code_agent_session",
          protocol: "omega-code-agent-session/v0",
          artifactId: "omega-code-worker-continuity-case",
          status: "ready",
          sessionId: "omega-code-worker-continuity"
        })
      });
      expect(briefResponse.brief.latestSession.recentTurns).toHaveLength(2);
      expect(briefResponse.brief.mailbox.recentDeliveries).toHaveLength(2);
      expect(briefResponse.brief.next.continueCommand).toContain(`--env-file ${providerEnvPath}`);
      expect(briefResponse.brief.next.explicitChatCommand).toContain("--model omega-real-model");
      expect(briefResponse.brief.next.explicitChatCommand).toContain("--api-key-env OMEGA_CODE_WORKER_API_KEY");
      expect(JSON.stringify(briefResponse.brief.next)).not.toContain("secret-code-worker-key");
      expect(briefResponse.brief.evidenceRefs).toEqual(expect.arrayContaining([
        `omega://delegated-work-artifact-records/${storedAfterSecond[1]!.id}`,
        `omega://delegated-work-artifact-records/${evalRecords[0]!.id}`,
        "omega://agent-mailbox-sessions/omega-code-worker-continuity"
      ]));
      expect(JSON.parse(await readFile(briefPath, "utf8"))).toMatchObject({
        protocol: "omega-code-worker-continuity-brief/v0",
        status: "ready",
        latestSession: expect.objectContaining({ recordId: storedAfterSecond[1]!.id })
      });
      await expect(new FileOmegaDelegatedWorkArtifactStore(defaultDelegatedStorePath).list({ kind: "code_agent_session" })).resolves.toEqual([
        expect.objectContaining({
          id: "omega-code-worker-continuity-case-record",
          artifactId: "omega-code-worker-continuity-case",
          status: "ready",
          tags: expect.arrayContaining(["code-agent-session", "code-worker", "continuity-brief", "omega-code-worker-continuity"])
        })
      ]);

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--out",
        proofPath,
        "--proof-release-evidence-out",
        proofReleaseEvidencePath,
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--release-server",
        "http://omega.release.test/",
        "--release-server-api-key-env",
        "OMEGA_RELEASE_TOKEN",
        "--save-proof-record",
        "--proof-record-id",
        "omega-code-worker-prototype-proof-record",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(0);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        out: proofPath,
        proofReleaseEvidenceOut: proofReleaseEvidencePath,
        prototypeReadinessOut: prototypeReadinessPath,
        proof: {
          protocol: "omega-code-worker-prototype-proof/v0",
          action: "code-worker.proof",
          status: "passed",
          passed: true,
          readinessStatus: "ready",
          baseDir: tmp,
          storePath: defaultDelegatedStorePath,
          mailboxStorePath: defaultMailboxStorePath,
          sessionId: "omega-code-worker-continuity",
          gates: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: true,
            evalPassed: true,
            noPendingMailboxDeliveries: true,
            noUnresolvedWorkerAsks: true
          }),
          blockers: [],
          latestSession: expect.objectContaining({
            id: storedAfterSecond[1]!.id,
            ref: `omega://delegated-work-artifact-records/${storedAfterSecond[1]!.id}`,
            status: "ready",
            summary: expect.objectContaining({
              artifactId: storedAfterSecond[1]!.artifactId
            })
          }),
          latestEval: expect.objectContaining({
            id: evalRecords[0]!.id,
            ref: `omega://delegated-work-artifact-records/${evalRecords[0]!.id}`,
            summary: expect.objectContaining({
              artifactId: evalRecords[0]!.artifactId,
              status: "passed",
              evalId: evaluation.evaluation.evalId
            })
          }),
          mailbox: expect.objectContaining({
            found: true,
            summary: expect.objectContaining({
              deliveryCount: 4,
              pendingCount: 0
            })
          }),
          evidenceRefs: expect.arrayContaining([
            `omega://delegated-work-artifact-records/${storedAfterSecond[1]!.id}`,
            `omega://delegated-work-artifact-records/${evalRecords[0]!.id}`,
            "omega://agent-mailbox-sessions/omega-code-worker-continuity"
          ]),
          artifactRefs: expect.arrayContaining([
            `file:${path.resolve(proofPath)}`,
            `file:${path.resolve(proofReleaseEvidencePath)}`
          ]),
          next: expect.objectContaining({
            continueCommand: expect.stringContaining("omega code-worker continue"),
            statusCheckCommand: expect.stringContaining("omega code-worker status"),
            briefCommand: expect.stringContaining("omega code-worker brief")
          })
        },
        proofRecord: expect.objectContaining({
          id: "omega-code-worker-prototype-proof-record",
          kind: "code_worker_prototype_proof",
          protocol: "omega-code-worker-prototype-proof/v0",
          status: "passed",
          sessionId: "omega-code-worker-continuity",
          tags: expect.arrayContaining([
            "code-worker-proof",
            "code-worker",
            "prototype-proof",
            "omega-code-worker-continuity"
          ])
        }),
        proofReleaseEvidence: expect.objectContaining({
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "omega-code-worker-prototype-proof-record",
            artifactKind: "code_worker_prototype_proof",
            status: "passed",
            readinessStatus: "ready"
          })
        }),
        proofReleaseGate: expect.objectContaining({
          recordId: "omega-code-worker-prototype-proof-record",
          passed: true,
          storePath: defaultDelegatedStorePath,
          command: expect.stringContaining("omega release create --spec omega.agent.json")
        }),
        prototypeReadiness: expect.objectContaining({
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "ready",
          ready: true,
          codeWorkerProof: expect.objectContaining({
            protocol: "omega-code-worker-prototype-proof/v0",
            proofId: expect.any(String)
          }),
          proofReleaseEvidence: expect.objectContaining({
            releaseEvidence: expect.objectContaining({
              kind: "delegated_work_artifact",
              passed: true
            })
          }),
          next: expect.objectContaining({
            prototypeReleaseGateCommand: expect.stringContaining(`--prototype-readiness ${prototypeReadinessPath}`),
            prototypeReadinessCommand: expect.stringContaining(`--out ${prototypeReadinessPath}`),
            codeWorkerProofCommand: expect.stringContaining(`--prototype-readiness-out ${prototypeReadinessPath}`)
          })
        }),
        prototypeReadinessSummary: expect.objectContaining({
          ready: true,
          status: "ready"
        }),
        prototypeReleaseGate: expect.objectContaining({
          passed: true,
          command: expect.stringContaining(`--prototype-readiness ${prototypeReadinessPath}`)
        })
      });
      expect(proofResponse.proofReleaseGate.command).not.toContain("--delegated-work-record-id");
      expect(proofResponse.proofReleaseGate.command).toContain("--release-server http://omega.release.test");
      expect(proofResponse.proofReleaseGate.command).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(proofResponse.proofReleaseGate.command).toContain("--require-delegated-work-ready");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--store ${defaultDelegatedStorePath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--mailbox-store ${defaultMailboxStorePath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--mailbox-session-id omega-code-worker-continuity");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--proof-record-id omega-code-worker-prototype-proof-record");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--release-server http://omega.release.test");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(proofResponse.prototypeReleaseGate.command).toContain("--release-server http://omega.release.test");
      expect(proofResponse.prototypeReleaseGate.command).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(proofResponse.prototypeReleaseGate.command).toContain("--require-prototype-ready");
      expect(JSON.parse(await readFile(proofPath, "utf8"))).toMatchObject({
        protocol: "omega-code-worker-prototype-proof/v0",
        status: "passed",
        passed: true,
        readinessStatus: "ready"
      });
      expect(JSON.parse(await readFile(proofReleaseEvidencePath, "utf8"))).toMatchObject({
        releaseEvidence: expect.objectContaining({
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "omega-code-worker-prototype-proof-record",
            artifactKind: "code_worker_prototype_proof"
          })
        }),
        proofRecord: expect.objectContaining({
          id: "omega-code-worker-prototype-proof-record"
        }),
        proofReleaseGate: expect.objectContaining({
          command: expect.stringContaining(`--delegated-work-release-evidence ${proofReleaseEvidencePath}`)
        })
      });
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        codeWorkerProof: expect.objectContaining({
          protocol: "omega-code-worker-prototype-proof/v0"
        }),
        proofReleaseEvidence: expect.objectContaining({
          releaseEvidence: expect.objectContaining({
            kind: "delegated_work_artifact",
            passed: true
          })
        })
      });
      await expect(new FileOmegaDelegatedWorkArtifactStore(defaultDelegatedStorePath).list({ kind: "code_worker_prototype_proof" })).resolves.toEqual([
        expect.objectContaining({
          id: "omega-code-worker-prototype-proof-record",
          artifactId: proofResponse.proof.proofId,
          status: "passed",
          summary: expect.objectContaining({
            readinessStatus: "ready",
            latestInteractiveSessionRecordId: storedAfterSecond[1]!.id,
            latestEvalRecordId: evalRecords[0]!.id
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a streaming no-UI code-worker repl with default continuity", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-repl-"));
    try {
      const stdin = new PassThrough();
      const replStdin = stdin as unknown as NonNullable<CodeWorkerCommandIo["stdin"]>;
      const stdout: string[] = [];
      const runPromise = codeWorkerCommand([
        "repl",
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdin: replStdin,
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      stdin.write("Remember this REPL continuity fact.\n");
      stdin.write("Use the REPL continuity fact now.\n");
      stdin.write("/exit\n");
      stdin.end();

      const exitCode = await runPromise;
      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-repl-session/v0",
        action: "code-worker.repl",
        status: "succeeded",
        baseDir: tmp,
        sessionId: "omega-code-worker-continuity",
        turnsProcessed: 2,
        failedTurns: 0,
        stoppedReason: "operator_exit"
      });
      expect(response.turns[0]).toMatchObject({
        turnIndex: 0,
        exitCode: 0,
        mailboxSessionId: "omega-code-worker-continuity"
      });
      expect(response.turns[0]).not.toHaveProperty("resumedInteractiveSession");
      expect(response.turns[1]).toMatchObject({
        turnIndex: 1,
        exitCode: 0,
        mailboxSessionId: "omega-code-worker-continuity",
        resumedInteractiveSession: expect.objectContaining({
          sessionId: "omega-code-worker-continuity"
        })
      });
      expect(response.turns[1].content).toContain("Previous interactive session receipt:");
      expect(response.turns[1].content).toContain("Remember this REPL continuity fact.");
      expect(response.turns[1].content).toContain("Use the REPL continuity fact now.");

      const storePath = path.join(tmp, ".omega", "delegated-work.json");
      const mailboxStorePath = path.join(tmp, ".omega", "agent-mailboxes.json");
      const records = await new FileOmegaDelegatedWorkArtifactStore(storePath).list({ kind: "interactive_worker_session" });
      expect(records).toHaveLength(2);
      const mailbox = await new FileAgentMailboxStore(mailboxStorePath).snapshot("omega-code-worker-continuity");
      expect(mailbox.summary.acknowledgedCount).toBe(4);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs REPL slash commands on the governed code-worker continuity path", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-repl-commands-"));
    try {
      const replOutPath = path.join(tmp, ".omega", "code-worker-repl-session.json");
      const storePath = path.join(tmp, ".omega", "delegated-work.sqlite");
      const stdin = new PassThrough();
      const replStdin = stdin as unknown as NonNullable<CodeWorkerCommandIo["stdin"]>;
      const stdout: string[] = [];
      const runPromise = codeWorkerCommand([
        "repl",
        "--sandbox-root",
        tmp,
        "--store",
        storePath,
        "--repl-out",
        replOutPath,
        "--save-repl-record",
        "--repl-record-id",
        "code-worker-repl-session-record",
        "--repl-record-tag",
        "terminal-continuity",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdin: replStdin,
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      stdin.write("Create REPL slash-command evidence.\n");
      stdin.write("/status\n");
      stdin.write("/eval\n");
      stdin.write("/brief\n");
      stdin.write("/proof\n");
      stdin.write("/fresh Start a fresh REPL branch.\n");
      stdin.write("/exit\n");
      stdin.end();

      const exitCode = await runPromise;
      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-repl-session/v0",
        action: "code-worker.repl",
        replSessionId: expect.any(String),
        fingerprint: expect.any(String),
        createdAt: expect.any(String),
        status: "succeeded",
        out: replOutPath,
        turnsProcessed: 6,
        failedTurns: 0,
        stoppedReason: "operator_exit",
        artifactRefs: [`file:${replOutPath}`],
        replRecord: expect.objectContaining({
          id: "code-worker-repl-session-record",
          kind: "code_worker_repl_session",
          status: "succeeded",
          sessionId: "omega-code-worker-continuity",
          tags: expect.arrayContaining(["delegated-work", "code_worker_repl_session", "terminal-continuity"])
        })
      });
      expect(response.turns[0]).toMatchObject({
        kind: "task",
        turnIndex: 0,
        exitCode: 0,
        mailboxSessionId: "omega-code-worker-continuity"
      });
      expect(response.turns[1]).toMatchObject({
        kind: "command",
        command: "status",
        exitCode: 0,
        result: expect.objectContaining({
          protocol: "omega-code-worker-continuity-status/v0",
          started: true
        })
      });
      expect(response.turns[1].content).toContain("Status: started");
      expect(response.turns[2]).toMatchObject({
        kind: "command",
        command: "eval",
        exitCode: 0,
        result: expect.objectContaining({
          protocol: "omega-code-worker-continuity-eval/v0",
          evaluation: expect.objectContaining({
            protocol: "omega-interactive-worker-session-eval/v0",
            status: "passed"
          })
        })
      });
      expect(response.turns[3]).toMatchObject({
        kind: "command",
        command: "brief",
        exitCode: 0,
        result: expect.objectContaining({
          brief: expect.objectContaining({
            protocol: "omega-code-worker-continuity-brief/v0",
            readiness: expect.objectContaining({
              hasInteractiveSession: true,
              hasEval: true
            })
          })
        })
      });
      expect(response.turns[4]).toMatchObject({
        kind: "command",
        command: "proof",
        exitCode: 0,
        result: expect.objectContaining({
          proof: expect.objectContaining({
            protocol: "omega-code-worker-prototype-proof/v0",
            status: "passed",
            readinessStatus: "ready"
          })
        })
      });
      expect(response.turns[5]).toMatchObject({
        kind: "command",
        command: "fresh",
        taskPreview: "Start a fresh REPL branch.",
        exitCode: 0,
        mailboxSessionId: "omega-code-worker-continuity"
      });
      expect(response.turns[5]).not.toHaveProperty("resumedInteractiveSession");
      expect(JSON.parse(await readFile(replOutPath, "utf8"))).toMatchObject({
        protocol: "omega-code-worker-repl-session/v0",
        action: "code-worker.repl",
        replSessionId: response.replSessionId,
        fingerprint: response.fingerprint,
        status: "succeeded",
        out: replOutPath,
        turnsProcessed: 6,
        artifactRefs: [`file:${replOutPath}`],
        turns: expect.arrayContaining([
          expect.objectContaining({ kind: "command", command: "proof", exitCode: 0 })
        ])
      });
      const replRecords = await listSqliteDelegatedWorkRecords(storePath, "code_worker_repl_session");
      expect(replRecords).toEqual([
        expect.objectContaining({
          id: "code-worker-repl-session-record",
          artifactId: response.replSessionId,
          status: "succeeded",
          summary: expect.objectContaining({
            turnsProcessed: 6,
            failedTurns: 0
          })
        })
      ]);

      const briefStdout: string[] = [];
      const briefExit = await codeWorkerCommand([
        "brief",
        "--sandbox-root",
        tmp,
        "--store",
        storePath,
        "--save-case-file",
        "--case-file-record-id",
        "code-worker-repl-case-record",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { briefStdout.push(chunk); return true; } }
      });
      expect(briefExit).toBe(0);
      const briefResponse = JSON.parse(briefStdout.join("")) as any;
      expect(briefResponse.brief).toMatchObject({
        protocol: "omega-code-worker-continuity-brief/v0",
        status: "ready",
        latestReplSession: expect.objectContaining({
          recordId: "code-worker-repl-session-record",
          artifactId: response.replSessionId,
          turnsProcessed: 6,
          failedTurns: 0,
          stoppedReason: "operator_exit",
          out: replOutPath
        }),
        evidenceRefs: expect.arrayContaining([
          "omega://delegated-work-artifact-records/code-worker-repl-session-record"
        ])
      });
      expect(briefResponse.caseFile).toMatchObject({
        protocol: "omega-code-agent-session/v0",
        replSessionRecords: [
          expect.objectContaining({
            id: "code-worker-repl-session-record",
            kind: "code_worker_repl_session",
            status: "succeeded"
          })
        ],
        evidenceRefs: expect.arrayContaining([
          "omega://delegated-work-artifact-records/code-worker-repl-session-record"
        ])
      });
      await expect(listSqliteDelegatedWorkRecords(storePath, "code_agent_session")).resolves.toEqual([
        expect.objectContaining({
          id: "code-worker-repl-case-record",
          summary: expect.objectContaining({
            replSessionRecords: 1
          })
        })
      ]);

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--store",
        storePath,
        "--save-proof-record",
        "--proof-record-id",
        "code-worker-repl-proof-record",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });
      expect(proofExit).toBe(0);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse.proof).toMatchObject({
        protocol: "omega-code-worker-prototype-proof/v0",
        status: "passed",
        latestReplSession: expect.objectContaining({
          id: "code-worker-repl-session-record",
          kind: "code_worker_repl_session",
          status: "succeeded"
        }),
        evidenceRefs: expect.arrayContaining([
          "omega://delegated-work-artifact-records/code-worker-repl-session-record"
        ])
      });
      await expect(listSqliteDelegatedWorkRecords(storePath, "code_worker_prototype_proof")).resolves.toEqual([
        expect.objectContaining({
          id: "code-worker-repl-proof-record",
          summary: expect.objectContaining({
            latestReplSessionRecordId: "code-worker-repl-session-record"
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails code-worker proof --check when aggregate prototype readiness requires a missing benchmark dashboard", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-benchmark-gate-"));
    try {
      const prototypeReadinessPath = path.join(tmp, ".omega", "no-ui-prototype-readiness.json");
      const continueStdout: string[] = [];

      const continueExit = await codeWorkerCommand([
        "continue",
        "--task",
        "Create ready code-worker evidence before benchmark proof.",
        "--sandbox-root",
        tmp,
        "--created-at",
        "2026-06-04T00:10:00.000Z",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { continueStdout.push(chunk); return true; } }
      });
      expect(continueExit).toBe(0);

      const evalStdout: string[] = [];
      const evalExit = await codeWorkerCommand([
        "eval",
        "latest",
        "--sandbox-root",
        tmp,
        "--minimum-score",
        "0.5",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { evalStdout.push(chunk); return true; } }
      });
      expect(evalExit).toBe(0);

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--require-benchmark-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(1);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "passed",
          passed: true,
          readinessStatus: "ready"
        },
        prototypeReadiness: {
          status: "blocked",
          ready: false,
          gates: expect.arrayContaining([
            expect.objectContaining({
              id: "benchmark_readiness",
              status: "missing",
              required: true
            }),
            expect.objectContaining({
              id: "benchmark_top5_priority_plan",
              status: "missing",
              required: true
            })
          ]),
          blockers: expect.arrayContaining([
            "benchmark_readiness: Missing benchmark readiness dashboard.",
            "benchmark_top5_priority_plan: Missing Terminal-Bench top-5 priority plan."
          ])
        },
        prototypeReadinessSummary: expect.objectContaining({
          ready: false,
          status: "blocked"
        }),
        prototypeReleaseGate: expect.objectContaining({
          passed: false,
          command: expect.stringContaining(`--prototype-readiness ${prototypeReadinessPath}`)
        })
      });
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "blocked",
        ready: false
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("expands code-worker proof --require-no-ui-prototype-ready into strict aggregate readiness gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-strict-no-ui-"));
    try {
      await createReadyCodeWorkerContinuityEvidence(
        tmp,
        "Create ready code-worker evidence before strict no-UI prototype proof.",
        "2026-06-04T00:18:00.000Z"
      );
      const prototypeReadinessPath = path.join(tmp, ".omega", "strict-no-ui-prototype-readiness.json");

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--require-no-ui-prototype-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(1);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "blocked",
          passed: false,
          metadata: expect.objectContaining({
            requireNoUiPrototypeReady: true,
            requirePatchLifecycle: true,
            requireBenchmarkReady: true,
            requireBenchmarkLeaderboardReady: true
          }),
          gates: expect.objectContaining({
            patchIntegrationRequired: true,
            patchLifecycleRequired: true,
            patchIntegrationStatus: "blocked",
            patchIntegrationPassed: false
          })
        },
        prototypeReadiness: {
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "blocked",
          ready: false,
          metadata: expect.objectContaining({
            requireNoUiPrototypeReady: true,
            requireCodeWorkerPatchIntegrationReady: true,
            requireCodeWorkerPatchLifecycleReady: true,
            requireCodeWorkerReplSessionReady: true,
            requireBenchmarkReady: true,
            requireBenchmarkLeaderboardReady: true,
            requireRealtimeSpeech: true,
            requireSpeechProviderConformanceReady: true,
            requireAgentOrchestrationReady: true,
            requireDispatchRunEvalReady: true,
            requireWorkerSupervisorPoolEvalReady: true,
            requireWorkerRecoveryExecutionReady: true
          }),
          gates: expect.arrayContaining([
            expect.objectContaining({ id: "code_worker_patch_integration", status: "failed", required: true }),
            expect.objectContaining({ id: "code_worker_repl_session", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_readiness", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_top5_priority_plan", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_top5_priority_run_next_receipt", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_score_ladder_run_chain_receipt", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_score_ladder_cycle_run_receipt", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_run_next_receipt", status: "missing", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_run_chain_receipt", status: "missing", required: true }),
            expect.objectContaining({ id: "realtime_speech_bootstrap", status: "missing", required: true }),
            expect.objectContaining({ id: "speech_provider_conformance", status: "missing", required: true }),
            expect.objectContaining({ id: "agent_orchestration_receipt", status: "missing", required: true }),
            expect.objectContaining({ id: "delegated_work_dispatch_run_eval", status: "missing", required: true }),
            expect.objectContaining({ id: "delegated_worker_supervisor_pool_eval", status: "missing", required: true }),
            expect.objectContaining({ id: "worker_recovery_execution", status: "missing", required: true })
          ]),
          blockers: expect.arrayContaining([
            expect.stringContaining("code_worker_patch_integration: Code-worker patch integration is present but not release-ready"),
            "code_worker_repl_session: Missing saved code-worker REPL session evidence.",
            "benchmark_readiness: Missing benchmark readiness dashboard.",
            "benchmark_top5_priority_plan: Missing Terminal-Bench top-5 priority plan.",
            "benchmark_top5_priority_run_next_receipt: Missing Terminal-Bench top-5 priority run-next receipt.",
            "benchmark_score_ladder_run_chain_receipt: Missing Terminal-Bench score-ladder run-chain receipt.",
            "benchmark_score_ladder_cycle_run_receipt: Missing Terminal-Bench score-ladder cycle-run receipt.",
            "benchmark_score_loop_run_next_receipt: Missing Terminal-Bench score-loop run-next receipt.",
            "benchmark_score_loop_run_chain_receipt: Missing Terminal-Bench score-loop run-chain receipt.",
            "realtime_speech_bootstrap: Missing redacted omega-serve-speech-provider/v0 bootstrap config.",
            "speech_provider_conformance: Missing redacted omega-serve-speech-provider-conformance/v0 report.",
            "agent_orchestration_receipt: Missing omega-agent-orchestration-receipt/v0 team closure receipt.",
            "delegated_work_dispatch_run_eval: Missing omega-delegated-work-dispatch-run-eval/v0 team execution eval.",
            "delegated_worker_supervisor_pool_eval: Missing omega-delegated-worker-supervisor-pool-eval/v0 supervisor pool eval.",
            "worker_recovery_execution: Missing omega-worker-recovery-execution/v0 crash-recovery execution receipt."
          ]),
          next: expect.objectContaining({
            codeWorkerProofCommand: expect.stringContaining("--require-no-ui-prototype-ready"),
            prototypeReadinessCommand: expect.stringContaining("--require-no-ui-prototype-ready"),
            prototypeReleaseGateCommand: expect.stringContaining("--require-no-ui-prototype-ready")
          })
        },
        prototypeReleaseGate: expect.objectContaining({
          passed: false,
          command: expect.stringContaining("--require-no-ui-prototype-ready")
        })
      });
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-patch-integration");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-patch-lifecycle");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-repl-session");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-benchmark-ready");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--benchmark-top5-priority-plan");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--benchmark-top5-priority-run-next-receipt");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--benchmark-score-ladder-run-chain-receipt");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--benchmark-score-ladder-cycle-run-receipt");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-run-next-receipt");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-run-chain-receipt");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-speech-provider-conformance-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-code-worker-repl-session-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-code-worker-patch-integration-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-code-worker-patch-lifecycle-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-benchmark-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--benchmark-top5-priority-plan");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--benchmark-top5-priority-run-next-receipt");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--benchmark-score-ladder-run-chain-receipt");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--benchmark-score-ladder-cycle-run-receipt");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-run-chain-receipt");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-speech-provider-conformance-ready");
      expect(proofResponse.prototypeReadiness.next.speechProviderConformanceCommand).toContain("omega speech-provider check");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPlanCommand).toContain("omega bench official-plan");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPlanCommand).toContain("--omega-agent");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPlanCommand).toContain("--preset leaderboard-top5");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPlanCommand).toContain("--out");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPreflightCommand).toContain("omega bench schedule-preflight");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPreflightCommand).toContain("--omega-agent");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPreflightCommand).toContain("--allow-not-due");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunPreviewCommand).toContain("omega bench official-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunPreviewCommand).toContain("--manifest");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunPreviewCommand).toContain("--dry-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunPreviewCommand).not.toContain("--receipt-out");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunCommand).toContain("omega bench official-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunCommand).toContain("--manifest");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunCommand).toContain("--receipt-out");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialImportCommand).toContain("omega bench official-import");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialImportCommand).toContain("--feedback-out");
      expect(proofResponse.prototypeReadiness.next.benchmarkAttemptFeedbackCommand).toContain("omega bench attempt-feedback");
      expect(proofResponse.prototypeReadiness.next.benchmarkAttemptFeedbackCommand).toContain("--official-feedback");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCommand).toContain("omega bench score-loop");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCommand).toContain("--official-evidence");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCommand).toContain("--attempt-feedback");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityPlanCommand).toContain("omega bench top5-priority-plan");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.score-loop.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.top5-priority-plan.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityRunNextCommand).toContain("omega bench top5-priority-run-next");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-plan.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-run-next.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkTop5PriorityRunNextCommand).toContain("--execute");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderPlanCommand).toContain("omega bench score-ladder-plan");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-loop.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-ladder.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderRunChainCommand).toContain("omega bench score-ladder-run-chain");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain("omega bench score-ladder-cycle-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.next-score-ladder.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-cycle-run.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopNextCommand).toContain("omega bench score-loop-next");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopNextCommand).toContain("--check");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunNextCommand).toContain("omega bench score-loop-run-next");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunNextCommand).toContain("--out");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunNextCommand).toContain("bench-dashboard.score-loop-run-next.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunChainCommand).toContain("omega bench score-loop-run-chain");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunChainCommand).toContain("--out");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunChainCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleCommand).toContain("omega bench score-loop-cycle");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-cycle.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleRunCommand).toContain("omega bench score-loop-cycle-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle-run.receipt.json");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-run-next-receipt");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopDispatchCommand).toContain("omega bench score-loop-dispatch");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueDispatchCommand).toContain("omega delegated-work dispatch-plan");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolCommand).toContain("omega delegated-work worker-pool");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolCommand).toContain("--parallel");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolCommand).toContain("--retry-failed");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("omega delegated-work worker-pool-optimize");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("omega delegated-work team-optimization-memory bench-dashboard-score-loop-worker-pool-team-optimization-record");
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--record-id bench-dashboard-score-loop-worker-pool-record-with-team-memory");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("omega delegated-work worker-pool-eval-compare");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--require-improvement");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--tag learned-worker-pool");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("--promotion-compare");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("omega bench official-plan");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("--omega-attempt-feedback");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("omega bench schedule-preflight");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--omega-agent");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--allow-not-due");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain("omega bench official-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain("--dry-run");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain("--receipt-out");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain("omega bench official-import");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("omega bench official-gate");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--require-bridge-executed-command");
      expect(proofResponse.prototypeReadiness.next.benchmarkDashboardWithAttemptFeedbackCommand).toContain("omega bench dashboard");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialGateCommand).toContain("omega bench official-gate");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialGateCommand).toContain("--preset leaderboard-top5");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialGateCommand).toContain("--require-bridge-verification");
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialGateCommand).toContain("--require-bridge-executed-command");
      expect(proofResponse.prototypeReadiness.next.benchmarkDashboardCommand).toContain("omega bench dashboard");
      expect(proofResponse.prototypeReadiness.next.benchmarkDashboardCommand).toContain("--official-evidence");
      expect(proofResponse.prototypeReadiness.next.benchmarkDashboardCommand).toContain("--gate-result");
      expect(proofResponse.prototypeReadiness.next.replSessionCommand).toContain("omega code-worker repl");
      expect(proofResponse.prototypeReadiness.next.prototypeReleaseGateCommand).not.toContain("--require-prototype-ready");
      expect(proofResponse.prototypeReadiness.next.artifactProducerPlan).toMatchObject({
        protocol: "omega-no-ui-artifact-producer-plan/v0",
        status: "blocked",
        ready: false,
        requiredCount: 35,
        optionalCount: 23,
        requiredOpenCount: 35,
        requiredAttentionCount: 0,
        requiredSatisfiedCount: 0,
        requiredCommandKeys: [
          "replSessionCommand",
          "patchIntegrationWorkerCommand",
          "patchPolicyEvalCommand",
          "codeReviewCommand",
          "mergeReconciliationCommand",
          "restCycleConsolidationCommand",
          "patchReleaseGateCommand",
          "benchmarkOfficialPlanCommand",
          "benchmarkOfficialPreflightCommand",
          "benchmarkOfficialRunPreviewCommand",
          "benchmarkOfficialRunCommand",
          "benchmarkOfficialImportCommand",
          "benchmarkAttemptFeedbackCommand",
          "benchmarkScoreLoopCommand",
          "benchmarkTop5PriorityPlanCommand",
          "benchmarkTop5PriorityRunNextCommand",
          "benchmarkScoreLadderPlanCommand",
          "benchmarkScoreLadderRunChainCommand",
          "benchmarkScoreLadderCycleRunCommand",
          "benchmarkScoreLoopNextCommand",
          "benchmarkScoreLoopRunNextCommand",
          "benchmarkScoreLoopRunChainCommand",
          "benchmarkScoreLoopCycleCommand",
          "benchmarkScoreLoopCycleRunCommand",
          "benchmarkRepairQueueRunChainCommand",
          "benchmarkRepairQueueRunCycleCommand",
          "benchmarkRepairQueueRunCompareCommand",
          "benchmarkOfficialGateCommand",
          "benchmarkDashboardCommand",
          "speechProviderConformanceCommand",
          "agentOrchestrationReceiptCommand",
          "dispatchRunEvalCommand",
          "workerSupervisorPoolEvalCommand",
          "workerRecoveryPlanCommand",
          "workerRecoveryExecutionCommand"
        ],
        requiredOpenCommandKeys: [
          "replSessionCommand",
          "patchIntegrationWorkerCommand",
          "patchPolicyEvalCommand",
          "codeReviewCommand",
          "mergeReconciliationCommand",
          "restCycleConsolidationCommand",
          "patchReleaseGateCommand",
          "benchmarkOfficialPlanCommand",
          "benchmarkOfficialPreflightCommand",
          "benchmarkOfficialRunPreviewCommand",
          "benchmarkOfficialRunCommand",
          "benchmarkOfficialImportCommand",
          "benchmarkAttemptFeedbackCommand",
          "benchmarkScoreLoopCommand",
          "benchmarkTop5PriorityPlanCommand",
          "benchmarkTop5PriorityRunNextCommand",
          "benchmarkScoreLadderPlanCommand",
          "benchmarkScoreLadderRunChainCommand",
          "benchmarkScoreLadderCycleRunCommand",
          "benchmarkScoreLoopNextCommand",
          "benchmarkScoreLoopRunNextCommand",
          "benchmarkScoreLoopRunChainCommand",
          "benchmarkScoreLoopCycleCommand",
          "benchmarkScoreLoopCycleRunCommand",
          "benchmarkRepairQueueRunChainCommand",
          "benchmarkRepairQueueRunCycleCommand",
          "benchmarkRepairQueueRunCompareCommand",
          "benchmarkOfficialGateCommand",
          "benchmarkDashboardCommand",
          "speechProviderConformanceCommand",
          "agentOrchestrationReceiptCommand",
          "dispatchRunEvalCommand",
          "workerSupervisorPoolEvalCommand",
          "workerRecoveryPlanCommand",
          "workerRecoveryExecutionCommand"
        ],
        required: expect.arrayContaining([
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "patchIntegrationWorkerCommand",
            command: expect.stringContaining("omega code-worker chat"),
            gateStatus: "failed",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "delegated_work_dispatch_run_eval",
            commandKey: "dispatchRunEvalCommand",
            command: expect.stringContaining("omega delegated-work dispatch-run-eval"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "speech_provider_conformance",
            commandKey: "speechProviderConformanceCommand",
            command: expect.stringContaining("omega speech-provider check"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_top5_priority_plan",
            commandKey: "benchmarkTop5PriorityPlanCommand",
            command: expect.stringContaining("omega bench top5-priority-plan"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_top5_priority_run_next_receipt",
            commandKey: "benchmarkTop5PriorityRunNextCommand",
            command: expect.stringContaining("omega bench top5-priority-run-next"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_ladder_run_chain_receipt",
            commandKey: "benchmarkScoreLadderRunChainCommand",
            command: expect.stringContaining("omega bench score-ladder-run-chain"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_ladder_cycle_run_receipt",
            commandKey: "benchmarkScoreLadderCycleRunCommand",
            command: expect.stringContaining("omega bench score-ladder-cycle-run"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_run_chain_receipt",
            commandKey: "benchmarkScoreLoopRunChainCommand",
            command: expect.stringContaining("omega bench score-loop-run-chain"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_repair_chain_receipt",
            commandKey: "benchmarkRepairQueueRunChainCommand",
            command: expect.stringContaining("omega bench score-loop-repair-chain"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_repair_cycle_run_receipt",
            commandKey: "benchmarkRepairQueueRunCycleCommand",
            command: expect.stringContaining("omega bench score-loop-repair-cycle-run"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_repair_cycle_compare_receipt",
            commandKey: "benchmarkRepairQueueRunCompareCommand",
            command: expect.stringContaining("omega bench score-loop-repair-cycle-compare"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_readiness",
            commandKey: "benchmarkScoreLoopCycleCommand",
            command: expect.stringContaining("omega bench score-loop-cycle"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_cycle_run_receipt",
            commandKey: "benchmarkScoreLoopCycleRunCommand",
            command: expect.stringContaining("omega bench score-loop-cycle-run"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          })
        ]),
        optional: expect.arrayContaining([
          expect.objectContaining({
            commandKey: "benchmarkScoreLoopDispatchCommand",
            branch: {
              type: "score-loop-decision",
              action: "repair",
              selectedBy: "omega bench score-loop-next"
            }
          }),
          expect.objectContaining({
            commandKey: "benchmarkOfficialPlanWithAttemptFeedbackCommand",
            branch: {
              type: "score-loop-decision",
              action: "rerun-feedback",
              selectedBy: "omega bench score-loop-next"
            }
          })
        ])
      });
      const strictRequiredKeys = proofResponse.prototypeReadiness.next.artifactProducerPlan.requiredCommandKeys as string[];
      expect(strictRequiredKeys.indexOf("benchmarkTop5PriorityPlanCommand")).toBeGreaterThan(strictRequiredKeys.indexOf("benchmarkScoreLoopCommand"));
      expect(strictRequiredKeys.indexOf("benchmarkTop5PriorityRunNextCommand")).toBeGreaterThan(strictRequiredKeys.indexOf("benchmarkTop5PriorityPlanCommand"));
      expect(strictRequiredKeys.indexOf("benchmarkScoreLadderPlanCommand")).toBeGreaterThan(strictRequiredKeys.indexOf("benchmarkTop5PriorityRunNextCommand"));
      expect(strictRequiredKeys.indexOf("benchmarkRepairQueueRunCycleCommand")).toBeGreaterThan(strictRequiredKeys.indexOf("benchmarkRepairQueueRunChainCommand"));
      expect(strictRequiredKeys.indexOf("benchmarkRepairQueueRunCompareCommand")).toBeGreaterThan(strictRequiredKeys.indexOf("benchmarkRepairQueueRunCycleCommand"));
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "blocked",
        ready: false,
        metadata: expect.objectContaining({
          requireNoUiPrototypeReady: true,
          requireBenchmarkLeaderboardReady: true
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches a full strict no-UI artifact packet from code-worker proof", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-strict-ready-"));
    try {
      await createReadyCodeWorkerContinuityEvidence(
        tmp,
        "Create ready code-worker evidence before strict no-UI prototype handoff.",
        "2026-06-04T00:19:00.000Z"
      );
      const storePath = path.join(tmp, ".omega", "delegated-work.json");
      const patchProof = await saveReadyCodeWorkerPatchIntegrationArtifacts(tmp, storePath);
      const replOutPath = path.join(tmp, ".omega", "strict-code-worker-repl-session.json");
      const replStdin = new PassThrough();
      const replStdout: string[] = [];
      const replRun = codeWorkerCommand([
        "repl",
        "--sandbox-root",
        tmp,
        "--store",
        storePath,
        "--repl-out",
        replOutPath,
        "--save-repl-record",
        "--repl-record-id",
        "strict-no-ui-repl-session",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdin: replStdin as unknown as NonNullable<CodeWorkerCommandIo["stdin"]>,
        stdout: { write: (chunk: string) => { replStdout.push(chunk); return true; } }
      });
      replStdin.write("/status\n");
      replStdin.write("/exit\n");
      replStdin.end();
      await expect(replRun).resolves.toBe(0);
      const benchmarkDashboardPath = path.join(tmp, "bench-dashboard.json");
      const benchmarkTop5PriorityPlanPath = path.join(tmp, "bench-dashboard.top5-priority-plan.json");
      const benchmarkTop5PriorityRunNextReceiptPath = path.join(tmp, "bench-dashboard.top5-priority-run-next.receipt.json");
      const agentOrchestrationReceiptPath = path.join(tmp, "agent-orchestration.receipt.json");
      const dispatchRunEvalPath = path.join(tmp, "dispatch-run.eval.json");
      const workerPoolEvalPath = path.join(tmp, "worker-pool.eval.json");
      const workerRecoveryExecutionPath = path.join(tmp, "worker-recovery-execution.json");
      const speechProviderConformancePath = path.join(tmp, "speech-provider-conformance.json");
      const prototypeReadinessPath = path.join(tmp, ".omega", "strict-no-ui-prototype-readiness.json");
      const benchmarkScoreLadderRunChainReceiptPath = path.join(tmp, "bench-dashboard.score-ladder-run-chain.receipt.json");
      const benchmarkScoreLadderCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-ladder-cycle-run.receipt.json");
      const benchmarkScoreLoopRunNextReceiptPath = path.join(tmp, "bench-dashboard.score-loop-run-next.receipt.json");
      const benchmarkScoreLoopRunChainReceiptPath = path.join(tmp, "bench-dashboard.score-loop-run-chain.receipt.json");
      const benchmarkScoreLoopRepairChainReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-chain.receipt.json");
      const benchmarkScoreLoopRepairCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-cycle-run.receipt.json");
      const benchmarkScoreLoopRepairCycleCompareReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
      const benchmarkScoreLoopCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-loop-cycle-run.receipt.json");
      await writeFile(benchmarkDashboardPath, `${JSON.stringify(readyBenchmarkDashboard("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkTop5PriorityPlanPath, `${JSON.stringify(readyBenchmarkTop5PriorityPlan("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkTop5PriorityRunNextReceiptPath, `${JSON.stringify(executedBenchmarkTop5PriorityRunNextReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLadderRunChainReceiptPath, `${JSON.stringify(executedScoreLadderRunChainReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLadderCycleRunReceiptPath, `${JSON.stringify(executedScoreLadderCycleRunReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRunNextReceiptPath, `${JSON.stringify(executedScoreLoopRunNextReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRunChainReceiptPath, `${JSON.stringify(executedScoreLoopRunChainReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRepairChainReceiptPath, `${JSON.stringify(executedScoreLoopRepairChainReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRepairCycleRunReceiptPath, `${JSON.stringify(executedScoreLoopRepairCycleRunReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRepairCycleCompareReceiptPath, `${JSON.stringify(executedScoreLoopRepairCycleCompareReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopCycleRunReceiptPath, `${JSON.stringify(executedScoreLoopCycleRunReceipt("code-worker-proof-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(agentOrchestrationReceiptPath, `${JSON.stringify(readyAgentOrchestrationReceipt("code-worker-proof-strict-orchestration"), null, 2)}\n`, "utf8");
      await writeFile(dispatchRunEvalPath, `${JSON.stringify(readyDispatchRunEval("code-worker-proof-strict-dispatch-eval"), null, 2)}\n`, "utf8");
      await writeFile(workerPoolEvalPath, `${JSON.stringify(readyWorkerSupervisorPoolEval("code-worker-proof-strict-worker-pool-eval"), null, 2)}\n`, "utf8");
      await writeFile(workerRecoveryExecutionPath, `${JSON.stringify(readyWorkerRecoveryExecution("code-worker-proof-strict-recovery-exec"), null, 2)}\n`, "utf8");
      await writeFile(speechProviderConformancePath, `${JSON.stringify(readySpeechProviderConformance("omega-speech"), null, 2)}\n`, "utf8");

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--require-no-ui-prototype-ready",
        "--bench-dashboard",
        benchmarkDashboardPath,
        "--benchmark-top5-priority-plan",
        benchmarkTop5PriorityPlanPath,
        "--benchmark-top5-priority-run-next-receipt",
        benchmarkTop5PriorityRunNextReceiptPath,
        "--benchmark-score-ladder-run-chain-receipt",
        benchmarkScoreLadderRunChainReceiptPath,
        "--benchmark-score-ladder-cycle-run-receipt",
        benchmarkScoreLadderCycleRunReceiptPath,
        "--benchmark-score-loop-run-next-receipt",
        benchmarkScoreLoopRunNextReceiptPath,
        "--benchmark-score-loop-run-chain-receipt",
        benchmarkScoreLoopRunChainReceiptPath,
        "--benchmark-score-loop-repair-chain-receipt",
        benchmarkScoreLoopRepairChainReceiptPath,
        "--benchmark-score-loop-repair-cycle-run-receipt",
        benchmarkScoreLoopRepairCycleRunReceiptPath,
        "--benchmark-score-loop-repair-cycle-compare-receipt",
        benchmarkScoreLoopRepairCycleCompareReceiptPath,
        "--benchmark-score-loop-cycle-run-receipt",
        benchmarkScoreLoopCycleRunReceiptPath,
        "--agent-orchestration-receipt",
        agentOrchestrationReceiptPath,
        "--dispatch-run-eval",
        dispatchRunEvalPath,
        "--worker-pool-eval",
        workerPoolEvalPath,
        "--worker-recovery-execution",
        workerRecoveryExecutionPath,
        "--speech-provider",
        "audio-compatible",
        "--speech-base-url",
        "http://127.0.0.1:9088",
        "--speech-api-key-env",
        "OMEGA_TEST_SPEECH_API_KEY",
        "--speech-provider-conformance",
        speechProviderConformancePath,
        "--require-speech-provider-conformance-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: { OMEGA_TEST_SPEECH_API_KEY: "test-key" },
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(0);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "passed",
          passed: true,
          gates: expect.objectContaining({
            patchIntegrationRequired: true,
            patchLifecycleRequired: true,
            replSessionRequired: true,
            latestReplSessionRecordId: "strict-no-ui-repl-session",
            patchIntegrationStatus: "passed",
            patchIntegrationPassed: true,
            restCycleReady: true,
            patchReleaseGateConsolidated: true
          })
        },
        prototypeReadiness: {
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "ready",
          ready: true,
          gates: expect.arrayContaining([
            expect.objectContaining({ id: "code_worker_patch_integration", status: "passed", required: true }),
            expect.objectContaining({ id: "code_worker_repl_session", status: "passed", required: true }),
            expect.objectContaining({
              id: "benchmark_readiness",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                bridgeVerificationRetryPolicyTrials: 0,
                bridgeVerificationRetryPolicyPlanCount: 0,
                bridgeVerificationRetryPolicyRetriesUsed: 0,
                bridgeVerificationRetryPolicyExhausted: 0,
                bridgeVerificationRetryPolicyIntegrityBlocked: 0,
                bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
                bridgeVerificationAssetGroundingExpectedTrials: 10,
                bridgeVerificationAssetGroundingMatchedTrials: 10,
                bridgeVerificationAssetGroundingMissingTrials: 0,
                bridgeVerificationAssetGroundingExpectedTokens: 10,
                bridgeVerificationAssetGroundingMatchedTokens: 10,
                bridgeVerificationAssetGroundingMissingTokens: 0,
                bridgeProgressTrials: 10,
                bridgeProgressProcessRetries: 2,
                bridgeProgressAttemptTimeouts: 1,
                bridgeProgressBridgeRetries: 1,
                bridgeProgressDone: 10,
                bridgeProgressFailed: 0
              })
            }),
            expect.objectContaining({
              id: "benchmark_top5_priority_plan",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                planId: "code-worker-proof-strict-benchmark-top5-priority-plan",
                targetPresetId: "leaderboard-top5",
                selectedModule: "repair-lane-throughput",
                uiDeferred: true
              })
            }),
            expect.objectContaining({
              id: "benchmark_top5_priority_run_next_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-strict-benchmark-top5-priority-run-next-receipt",
                selectedModule: "repair-lane-throughput",
                commandRecommended: true,
                executionMode: "execute",
                executionStatus: "passed",
                exitCode: 0,
                rawOutputStored: false,
                requireExecuted: true
              })
            }),
            expect.objectContaining({ id: "benchmark_score_ladder_run_chain_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "benchmark_score_ladder_cycle_run_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_run_next_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_run_chain_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_repair_chain_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_repair_cycle_run_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "benchmark_score_loop_repair_cycle_compare_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "realtime_speech_bootstrap", status: "passed", required: true }),
            expect.objectContaining({ id: "speech_provider_conformance", status: "passed", required: true }),
            expect.objectContaining({ id: "agent_orchestration_receipt", status: "passed", required: true }),
            expect.objectContaining({ id: "delegated_work_dispatch_run_eval", status: "passed", required: true }),
            expect.objectContaining({ id: "delegated_worker_supervisor_pool_eval", status: "passed", required: true }),
            expect.objectContaining({ id: "worker_recovery_execution", status: "passed", required: true })
          ])
        },
        prototypeReadinessSummary: expect.objectContaining({
          ready: true,
          status: "ready",
          benchmark: expect.objectContaining({
            bridgeVerification: expect.objectContaining({
              retryPolicy: expect.objectContaining({
                trials: 0,
                planCount: 0,
                retriesUsed: 0,
                exhausted: 0,
                integrityBlocked: 0,
                zeroBudgetBlocked: 0,
                failClosed: 0
              }),
              assetGrounding: expect.objectContaining({
                expectedTrials: 10,
                matchedTrials: 10,
                missingTrials: 0,
                expectedTokens: 10,
                matchedTokens: 10,
                missingTokens: 0,
                complete: true
              })
            }),
            bridgeProgress: expect.objectContaining({
              trials: 10,
              processRetries: 2,
              attemptTimeouts: 1,
              bridgeRetries: 1,
              done: 10,
              failed: 0
            })
          })
        }),
        prototypeReleaseGate: expect.objectContaining({
          passed: true,
          command: expect.stringContaining("--require-no-ui-prototype-ready")
        })
      });
      const next = proofResponse.prototypeReadiness.next;
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-run-next-receipt ${benchmarkTop5PriorityRunNextReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-ladder-run-chain-receipt ${benchmarkScoreLadderRunChainReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-ladder-cycle-run-receipt ${benchmarkScoreLadderCycleRunReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-run-next-receipt ${benchmarkScoreLoopRunNextReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-run-chain-receipt ${benchmarkScoreLoopRunChainReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${benchmarkScoreLoopRepairChainReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${benchmarkScoreLoopRepairCycleRunReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${benchmarkScoreLoopRepairCycleCompareReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--agent-orchestration-receipt ${agentOrchestrationReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--dispatch-run-eval ${dispatchRunEvalPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--worker-pool-eval ${workerPoolEvalPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--worker-recovery-execution ${workerRecoveryExecutionPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--speech-provider-conformance ${speechProviderConformancePath}`);
      expect(next.codeWorkerProofCommand).toContain("--require-speech-provider-conformance-ready");
      expect(next.codeWorkerProofCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(next.codeWorkerProofCommand).toContain("--speech-provider audio-compatible");
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-run-next-receipt ${benchmarkTop5PriorityRunNextReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--agent-orchestration-receipt ${agentOrchestrationReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-ladder-run-chain-receipt ${benchmarkScoreLadderRunChainReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-ladder-cycle-run-receipt ${benchmarkScoreLadderCycleRunReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-run-chain-receipt ${benchmarkScoreLoopRunChainReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${benchmarkScoreLoopRepairChainReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${benchmarkScoreLoopRepairCycleRunReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${benchmarkScoreLoopRepairCycleCompareReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--dispatch-run-eval ${dispatchRunEvalPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--worker-pool-eval ${workerPoolEvalPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--worker-recovery-execution ${workerRecoveryExecutionPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--speech-provider-conformance ${speechProviderConformancePath}`);
      expect(next.prototypeReadinessCommand).toContain("--require-speech-provider-conformance-ready");
      expect(next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(next).toMatchObject({
        patchIntegrationWorkerCommand: expect.stringContaining("omega code-worker chat"),
        patchPolicyEvalCommand: expect.stringContaining("omega delegated-work patch-policy-eval"),
        codeReviewCommand: expect.stringContaining("omega delegated-work review"),
        mergeReconciliationCommand: expect.stringContaining("omega delegated-work merge"),
        restCycleConsolidationCommand: expect.stringContaining("omega delegated-work rest"),
        patchReleaseGateCommand: expect.stringContaining("omega delegated-work patch-release-gate"),
        benchmarkOfficialPlanCommand: expect.stringContaining("omega bench official-plan"),
        benchmarkOfficialPreflightCommand: expect.stringContaining("omega bench schedule-preflight"),
        benchmarkOfficialRunPreviewCommand: expect.stringContaining("omega bench official-run"),
        benchmarkOfficialRunCommand: expect.stringContaining("omega bench official-run"),
        benchmarkOfficialImportCommand: expect.stringContaining("omega bench official-import"),
        benchmarkOfficialGateCommand: expect.stringContaining("omega bench official-gate"),
        benchmarkDashboardCommand: expect.stringContaining("omega bench dashboard"),
        agentOrchestrationReceiptCommand: expect.stringContaining("omega runtime-session orchestration-receipt"),
        dispatchRunEvalCommand: expect.stringContaining("omega delegated-work dispatch-run-eval"),
        workerSupervisorPoolEvalCommand: expect.stringContaining("omega delegated-work worker-pool-eval"),
        workerRecoveryPlanCommand: expect.stringContaining("omega workers recovery-plan"),
        workerRecoveryExecutionCommand: expect.stringContaining("omega workers apply-recovery"),
        speechProviderConformanceCommand: expect.stringContaining("omega speech-provider check")
      });
      expect(next.patchIntegrationWorkerCommand).toContain("--capture-patch");
      expect(next.patchIntegrationWorkerCommand).toContain(`--store ${path.join(tmp, ".omega", "delegated-work.json")}`);
      expect(next.patchIntegrationWorkerCommand).toContain(`--mailbox-store ${path.join(tmp, ".omega", "agent-mailboxes.json")}`);
      expect(next.patchIntegrationWorkerCommand).toContain("--delegated-session-id omega-code-worker-continuity");
      expect(next.patchPolicyEvalCommand).toContain("code-worker-strict-patch-record");
      expect(next.patchPolicyEvalCommand).toContain("--record-id code-worker-strict-patch-policy-record");
      expect(next.codeReviewCommand).toContain("code-worker-patch-session");
      expect(next.codeReviewCommand).toContain("--review-record-id code-worker-strict-review-record");
      expect(next.mergeReconciliationCommand).toContain("--accepted-patch-ref " + patchProof.patchRef);
      expect(next.mergeReconciliationCommand).toContain("--merge-record-id code-worker-strict-merge-record");
      expect(next.restCycleConsolidationCommand).toContain("omega delegated-work rest code-worker-strict-merge-record");
      expect(next.restCycleConsolidationCommand).toContain("--rest-record-id code-worker-strict-rest-record");
      expect(next.patchReleaseGateCommand).toContain("omega delegated-work patch-release-gate code-worker-strict-patch-record");
      expect(next.patchReleaseGateCommand).toContain("--rest-record-id code-worker-strict-rest-record");
      expect(next.patchReleaseGateCommand).toContain("--record-id code-worker-strict-patch-release-gate-record");
      expect(next.benchmarkOfficialPlanCommand).toContain("--omega-agent");
      expect(next.benchmarkOfficialPlanCommand).toContain("--model futureagi/omega-terminal");
      expect(next.benchmarkOfficialPlanCommand).toContain("--omega-api-key-env OMEGA_MODEL_API_KEY");
      expect(next.benchmarkOfficialPlanCommand).not.toContain("<model>");
      expect(next.benchmarkOfficialPlanCommand).toContain("--preset leaderboard-top5");
      expect(next.benchmarkOfficialPlanCommand).toContain("bench-dashboard.official-manifest.json");
      expect(next.benchmarkOfficialPlanCommand).toContain("bench-dashboard.official-run");
      expect(next.benchmarkOfficialPreflightCommand).toContain("omega bench schedule-preflight");
      expect(next.benchmarkOfficialPreflightCommand).toContain("--omega-agent");
      expect(next.benchmarkOfficialPreflightCommand).toContain("bench-dashboard.official-preflight.json");
      expect(next.benchmarkOfficialPreflightCommand).toContain("bench-dashboard.official-run");
      expect(next.benchmarkOfficialPreflightCommand).toContain("--allow-not-due");
      expect(next.benchmarkOfficialRunPreviewCommand).toContain("bench-dashboard.official-manifest.json");
      expect(next.benchmarkOfficialRunPreviewCommand).toContain("bench-dashboard.official-run");
      expect(next.benchmarkOfficialRunPreviewCommand).toContain("--dry-run");
      expect(next.benchmarkOfficialRunPreviewCommand).not.toContain("bench-dashboard.official-run-receipt.json");
      expect(next.benchmarkOfficialRunCommand).toContain("bench-dashboard.official-manifest.json");
      expect(next.benchmarkOfficialRunCommand).toContain("bench-dashboard.official-run");
      expect(next.benchmarkOfficialRunCommand).toContain("bench-dashboard.official-run-receipt.json");
      expect(next.benchmarkOfficialImportCommand).toContain("bench-dashboard.official-evidence.json");
      expect(next.benchmarkOfficialImportCommand).toContain("bench-dashboard.official-manifest.json");
      expect(next.benchmarkOfficialImportCommand).toContain("bench-dashboard.official-run");
      expect(next.benchmarkOfficialImportCommand).toContain("bench-dashboard.official-failure-feedback.json");
      expect(next.benchmarkAttemptFeedbackCommand).toContain("omega bench attempt-feedback");
      expect(next.benchmarkAttemptFeedbackCommand).toContain("bench-dashboard.official-failure-feedback.json");
      expect(next.benchmarkAttemptFeedbackCommand).toContain("bench-dashboard.attempt-feedback.json");
      expect(next.benchmarkScoreLoopCommand).toContain("omega bench score-loop");
      expect(next.benchmarkScoreLoopCommand).toContain("bench-dashboard.official-evidence.json");
      expect(next.benchmarkScoreLoopCommand).toContain("bench-dashboard.official-failure-feedback.json");
      expect(next.benchmarkScoreLoopCommand).toContain("bench-dashboard.attempt-feedback.json");
      expect(next.benchmarkScoreLoopCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkTop5PriorityPlanCommand).toContain("omega bench top5-priority-plan");
      expect(next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.top5-priority-plan.json");
      expect(next.benchmarkTop5PriorityRunNextCommand).toContain("omega bench top5-priority-run-next");
      expect(next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-plan.json");
      expect(next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-run-next.receipt.json");
      expect(next.benchmarkTop5PriorityRunNextCommand).toContain("--execute");
      expect(next.benchmarkScoreLadderPlanCommand).toContain("omega bench score-ladder-plan");
      expect(next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-ladder.json");
      expect(next.benchmarkScoreLadderRunChainCommand).toContain("omega bench score-ladder-run-chain");
      expect(next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder.json");
      expect(next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
      expect(next.benchmarkScoreLadderCycleRunCommand).toContain("omega bench score-ladder-cycle-run");
      expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder.json");
      expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
      expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.next-score-ladder.json");
      expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-cycle-run.receipt.json");
      expect(next.benchmarkScoreLoopNextCommand).toContain("omega bench score-loop-next");
      expect(next.benchmarkScoreLoopNextCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLoopNextCommand).toContain("--check");
      expect(next.benchmarkScoreLoopRunNextCommand).toContain("omega bench score-loop-run-next");
      expect(next.benchmarkScoreLoopRunNextCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLoopRunNextCommand).toContain("bench-dashboard.score-loop-run-next.receipt.json");
      expect(next.benchmarkScoreLoopRunChainCommand).toContain("omega bench score-loop-run-chain");
      expect(next.benchmarkScoreLoopRunChainCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLoopRunChainCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(next.benchmarkScoreLoopCycleCommand).toContain("omega bench score-loop-cycle");
      expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-cycle.json");
      expect(next.benchmarkScoreLoopCycleRunCommand).toContain("omega bench score-loop-cycle-run");
      expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle.json");
      expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle-run.receipt.json");
      expect(next.benchmarkScoreLoopDispatchCommand).toContain("omega bench score-loop-dispatch");
      expect(next.benchmarkScoreLoopDispatchCommand).toContain("bench-dashboard.score-loop.json");
      expect(next.benchmarkScoreLoopDispatchCommand).toContain("bench-dashboard.score-loop-dispatch.json");
      expect(next.benchmarkScoreLoopDispatchCommand).toContain("--plan-id bench-dashboard-score-loop-dispatch");
      expect(next.benchmarkScoreLoopDispatchCommand).toContain("--session-id bench-dashboard-score-loop-repair-queue");
      expect(next.benchmarkRepairQueueDispatchCommand).toContain("omega delegated-work dispatch-plan");
      expect(next.benchmarkRepairQueueDispatchCommand).toContain("bench-dashboard.score-loop-dispatch.json");
      expect(next.benchmarkRepairQueueDispatchCommand).toContain("agent-mailboxes.json");
      expect(next.benchmarkRepairQueueDispatchCommand).toContain("delegated-work.json");
      expect(next.benchmarkRepairQueueDispatchCommand).toContain("--record-id bench-dashboard-score-loop-dispatch-plan-record");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("omega delegated-work worker-pool bench-dashboard-score-loop-repair-queue");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--plan-id bench-dashboard-score-loop-dispatch");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--pool-id bench-dashboard-score-loop-worker-pool");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--receipt-id bench-dashboard-score-loop-worker-pool-receipt");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--record-id bench-dashboard-score-loop-worker-pool-record");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--native-code-worker");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--parallel");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--include-mailbox-context");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--capture-patch");
      expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--retry-failed");
      expect(next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("omega delegated-work worker-pool-optimize");
      expect(next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
      expect(next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--profile-record-id bench-dashboard-score-loop-worker-pool-team-optimization-record");
      expect(next.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("omega delegated-work team-optimization-memory bench-dashboard-score-loop-worker-pool-team-optimization-record");
      expect(next.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("--tag dispatch-policy");
      expect(next.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
      expect(next.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
      expect(next.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
      expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
      expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--record-id bench-dashboard-score-loop-worker-pool-record-with-team-memory");
      expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
      expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("omega delegated-work worker-pool-eval-compare");
      expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--require-improvement");
      expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--tag learned-worker-pool");
      expect(next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
      expect(next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("--promotion-compare");
      expect(next.benchmarkRepairQueueRunCycleCommand).toContain("omega bench score-loop-repair-cycle-run");
      expect(next.benchmarkRepairQueueRunCycleCommand).toContain("bench-dashboard.score-loop-repair-chain.receipt.json");
      expect(next.benchmarkRepairQueueRunCycleCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(next.benchmarkRepairQueueRunCycleCommand).toContain("bench-dashboard.score-loop-repair-cycle-run.receipt.json");
      expect(next.benchmarkRepairQueueRunCompareCommand).toContain("omega bench score-loop-repair-cycle-compare");
      expect(next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
      expect(next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("omega bench official-plan");
      expect(next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("--omega-attempt-feedback");
      expect(next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("bench-dashboard.attempt-feedback.json");
      expect(next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("bench-dashboard.feedback-manifest.json");
      expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("omega bench schedule-preflight");
      expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--omega-agent");
      expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("bench-dashboard.feedback-official-preflight.json");
      expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("bench-dashboard.feedback-run");
      expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--allow-not-due");
      expect(next.benchmarkOfficialGateCommand).toContain("bench-dashboard.official-evidence.json");
      expect(next.benchmarkOfficialGateCommand).toContain("bench-dashboard.official-gate.json");
      expect(next.benchmarkOfficialGateCommand).toContain("--preset leaderboard-top5");
      expect(next.benchmarkOfficialGateCommand).toContain("--require-bridge-verification");
      expect(next.benchmarkOfficialGateCommand).toContain("--require-bridge-executed-command");
      expect(next.benchmarkDashboardCommand).toContain(`--out ${benchmarkDashboardPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(next.benchmarkDashboardCommand).toContain("bench-dashboard.official-evidence.json");
      expect(next.benchmarkDashboardCommand).toContain("bench-dashboard.official-gate.json");
      expect(next.agentOrchestrationReceiptCommand).toContain(`--receipt-out ${agentOrchestrationReceiptPath}`);
      expect(next.dispatchRunEvalCommand).toContain("--out");
      expect(next.dispatchRunEvalCommand).toContain(dispatchRunEvalPath);
      expect(next.workerSupervisorPoolEvalCommand).toContain("--out");
      expect(next.workerSupervisorPoolEvalCommand).toContain(workerPoolEvalPath);
      expect(next.workerSupervisorPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
      expect(next.workerSupervisorPoolEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
      expect(next.workerSupervisorPoolEvalCommand).toContain(`--store ${path.join(path.dirname(benchmarkDashboardPath), "delegated-work.json")}`);
      expect(next.workerSupervisorPoolEvalCommand).not.toContain("<workerPoolRecordId>");
      expect(next.workerRecoveryExecutionCommand).toContain(`--out ${workerRecoveryExecutionPath}`);
      expect(next.speechProviderConformanceCommand).toContain(`--out ${speechProviderConformancePath}`);
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        serveSpeechProvider: expect.objectContaining({
          protocol: "omega-serve-speech-provider/v0",
          kind: "audio-compatible",
          credentialAvailable: true
        }),
        serveSpeechProviderConformance: expect.objectContaining({
          protocol: "omega-serve-speech-provider-conformance/v0",
          providerId: "omega-speech",
          ready: true
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("carries benchmark bridge proof counts in code-worker proof prototype readiness output", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-benchmark-ready-"));
    try {
      const benchmarkDashboardPath = path.join(tmp, "bench-dashboard.json");
      const benchmarkTop5PriorityPlanPath = path.join(tmp, "bench-dashboard.top5-priority-plan.json");
      const benchmarkTop5PriorityRunNextReceiptPath = path.join(tmp, "bench-dashboard.top5-priority-run-next.receipt.json");
      const benchmarkEnvFilePath = path.join(tmp, "terminal-bench.env");
      const benchmarkOmegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
      const benchmarkScoreLadderRunChainReceiptPath = path.join(tmp, "bench-dashboard.score-ladder-run-chain.receipt.json");
      const benchmarkScoreLadderCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-ladder-cycle-run.receipt.json");
      const benchmarkScoreLoopRunNextReceiptPath = path.join(tmp, "bench-dashboard.score-loop-run-next.receipt.json");
      const benchmarkScoreLoopRunChainReceiptPath = path.join(tmp, "bench-dashboard.score-loop-run-chain.receipt.json");
      const benchmarkScoreLoopRepairChainReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-chain.receipt.json");
      const benchmarkScoreLoopRepairCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-cycle-run.receipt.json");
      const benchmarkScoreLoopRepairCycleCompareReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
      const benchmarkScoreLoopCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-loop-cycle-run.receipt.json");
      const prototypeReadinessPath = path.join(tmp, ".omega", "no-ui-prototype-readiness.json");
      await writeFile(
        benchmarkDashboardPath,
        `${JSON.stringify(readyBenchmarkDashboard("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkTop5PriorityPlanPath,
        `${JSON.stringify(readyBenchmarkTop5PriorityPlan("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkTop5PriorityRunNextReceiptPath,
        `${JSON.stringify(readyBenchmarkTop5PriorityRunNextReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(benchmarkEnvFilePath, "OMEGA_MODEL_API_KEY=omega-secret-env-file-value\n", "utf8");
      await writeFile(
        benchmarkScoreLadderRunChainReceiptPath,
        `${JSON.stringify(readyScoreLadderRunChainReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLadderCycleRunReceiptPath,
        `${JSON.stringify(readyScoreLadderCycleRunReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLoopRunNextReceiptPath,
        `${JSON.stringify(readyScoreLoopRunNextReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLoopRunChainReceiptPath,
        `${JSON.stringify(readyScoreLoopRunChainReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLoopRepairChainReceiptPath,
        `${JSON.stringify(readyScoreLoopRepairChainReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLoopRepairCycleRunReceiptPath,
        `${JSON.stringify(readyScoreLoopRepairCycleRunReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLoopRepairCycleCompareReceiptPath,
        `${JSON.stringify(readyScoreLoopRepairCycleCompareReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkScoreLoopCycleRunReceiptPath,
        `${JSON.stringify(readyScoreLoopCycleRunReceipt("code-worker-proof-benchmark-dashboard"), null, 2)}\n`,
        "utf8"
      );

      const continueStdout: string[] = [];
      const continueExit = await codeWorkerCommand([
        "continue",
        "--task",
        "Create ready code-worker evidence before benchmark bridge proof.",
        "--sandbox-root",
        tmp,
        "--created-at",
        "2026-06-04T00:20:00.000Z",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { continueStdout.push(chunk); return true; } }
      });
      expect(continueExit).toBe(0);

      const evalStdout: string[] = [];
      const evalExit = await codeWorkerCommand([
        "eval",
        "latest",
        "--sandbox-root",
        tmp,
        "--minimum-score",
        "0.5",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { evalStdout.push(chunk); return true; } }
      });
      expect(evalExit).toBe(0);

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--bench-dashboard",
        benchmarkDashboardPath,
        "--benchmark-top5-priority-plan",
        benchmarkTop5PriorityPlanPath,
        "--benchmark-top5-priority-run-next-receipt",
        benchmarkTop5PriorityRunNextReceiptPath,
        "--benchmark-env-file",
        benchmarkEnvFilePath,
        "--benchmark-omega-cli",
        benchmarkOmegaCliPath,
        "--benchmark-score-ladder-run-chain-receipt",
        benchmarkScoreLadderRunChainReceiptPath,
        "--benchmark-score-ladder-cycle-run-receipt",
        benchmarkScoreLadderCycleRunReceiptPath,
        "--benchmark-score-loop-run-next-receipt",
        benchmarkScoreLoopRunNextReceiptPath,
        "--benchmark-score-loop-run-chain-receipt",
        benchmarkScoreLoopRunChainReceiptPath,
        "--benchmark-score-loop-repair-chain-receipt",
        benchmarkScoreLoopRepairChainReceiptPath,
        "--benchmark-score-loop-repair-cycle-run-receipt",
        benchmarkScoreLoopRepairCycleRunReceiptPath,
        "--benchmark-score-loop-repair-cycle-compare-receipt",
        benchmarkScoreLoopRepairCycleCompareReceiptPath,
        "--benchmark-score-loop-cycle-run-receipt",
        benchmarkScoreLoopCycleRunReceiptPath,
        "--require-benchmark-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(0);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "passed",
          passed: true,
          readinessStatus: "ready"
        },
        prototypeReadiness: {
          status: "ready",
          ready: true,
          gates: expect.arrayContaining([
            expect.objectContaining({
              id: "benchmark_readiness",
              status: "passed",
              required: true,
              summary: "Benchmark dashboard is a ready Omega Terminal-Bench dashboard with official evidence, passed gates, and bridge verification 10 passed, 0 failed, 0 missing.",
              metadata: expect.objectContaining({
                dashboardId: "code-worker-proof-benchmark-dashboard",
                bridgeVerificationPassed: 10,
                bridgeVerificationFailed: 0,
                bridgeVerificationMissing: 0,
                bridgeVerificationTotal: 10,
                scoringStatus: "ready",
                scoringTargetPresetId: "leaderboard-top5",
                scoringMetric: "pass@5",
                scoringBestScore: 1,
                scoringRequiredScore: 0.8,
                scoringGapToRequired: 0,
                bridgeVerificationRetryPolicyTrials: 0,
                bridgeVerificationRetryPolicyPlanCount: 0,
                bridgeVerificationRetryPolicyRetriesUsed: 0,
                bridgeVerificationRetryPolicyExhausted: 0,
                bridgeVerificationRetryPolicyIntegrityBlocked: 0,
                bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
                bridgeVerificationAssetGroundingExpectedTrials: 10,
                bridgeVerificationAssetGroundingMatchedTrials: 10,
                bridgeVerificationAssetGroundingMissingTrials: 0,
                bridgeVerificationAssetGroundingExpectedTokens: 10,
                bridgeVerificationAssetGroundingMatchedTokens: 10,
                bridgeVerificationAssetGroundingMissingTokens: 0,
                bridgeProgressTrials: 10,
                bridgeProgressProcessRetries: 2,
                bridgeProgressAttemptTimeouts: 1,
                bridgeProgressBridgeRetries: 1,
                bridgeProgressDone: 10,
                bridgeProgressFailed: 0
              })
            }),
            expect.objectContaining({
              id: "benchmark_top5_priority_plan",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                planId: "code-worker-proof-benchmark-dashboard-top5-priority-plan",
                targetPresetId: "leaderboard-top5",
                selectedModule: "repair-lane-throughput",
                uiDeferred: true
              })
            }),
            expect.objectContaining({
              id: "benchmark_top5_priority_run_next_receipt",
              status: "passed",
              required: false,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-top5-priority-run-next-receipt",
                selectedModule: "repair-lane-throughput",
                commandRecommended: true,
                executionMode: "dry-run",
                executionStatus: "ready",
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_ladder_run_chain_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-ladder-run-chain-receipt",
                ladderAction: "run-ladder-rung",
                selectedRungId: "public-5",
                chainStatus: "ready",
                stepCount: 7,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_ladder_cycle_run_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-ladder-cycle-run-receipt",
                ladderPlanId: "code-worker-proof-benchmark-dashboard-score-ladder",
                ladderAction: "run-ladder-rung",
                selectedRungId: "public-5",
                chainStatus: "ready",
                chainStepCount: 7,
                reentryAvailable: true,
                nextLadderOut: "/workspace/omega/.omega/code-worker-proof-benchmark-dashboard.next-score-ladder.json",
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_run_next_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-run-next-receipt",
                scoreLoopPlanId: "code-worker-proof-benchmark-dashboard-score-loop",
                decisionAction: "repair",
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_run_chain_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-run-chain-receipt",
                scoreLoopPlanId: "code-worker-proof-benchmark-dashboard-score-loop",
                decisionAction: "repair",
                chainStatus: "ready",
                stepCount: 1,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_repair_chain_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-repair-chain-receipt",
                scoreLoopPlanId: "code-worker-proof-benchmark-dashboard-score-loop",
                decisionAction: "repair",
                chainStatus: "ready",
                stepCount: 3,
                repairStepCount: 3,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_repair_cycle_run_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-repair-cycle-run-receipt",
                scoreLoopPlanId: "code-worker-proof-benchmark-dashboard-score-loop",
                decisionAction: "repair",
                requiredAction: "repair",
                requiredActionPassed: true,
                cycleStatus: "ready",
                repairChainReceiptId: "code-worker-proof-benchmark-dashboard-repair-chain-receipt",
                repairChainStatus: "ready",
                reentryAvailable: true,
                chainStatus: "ready",
                stepCount: 8,
                stepReady: 8,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_repair_cycle_compare_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "code-worker-proof-benchmark-dashboard-repair-cycle-compare-receipt",
                repairCycleRunReceiptId: "code-worker-proof-benchmark-dashboard-repair-cycle-run-receipt",
                comparisonStatus: "improved",
                metric: "pass@5",
                rawOutputStored: false
              })
            })
          ])
        },
        prototypeReadinessSummary: expect.objectContaining({
          ready: true,
          status: "ready",
          benchmark: expect.objectContaining({
            gateStatus: "passed",
            required: true,
            scoreLadderRunChain: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-ladder-run-chain-receipt",
              ladderAction: "run-ladder-rung",
              selectedRungId: "public-5",
              chainStatus: "ready",
              stepCount: 7,
              feedbackHandoffPresent: true,
              attemptFeedbackBeforeOfficialPlan: true,
              handoffOfficialPlanConsumesAttemptFeedback: true,
              handoffAttemptFeedbackPathsMatch: true,
              complete: true
            }),
            scoreLadderCycleRun: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-ladder-cycle-run-receipt",
              ladderPlanId: "code-worker-proof-benchmark-dashboard-score-ladder",
              ladderAction: "run-ladder-rung",
              selectedRungId: "public-5",
              cycleStatus: "ready",
              chainReceiptId: "code-worker-proof-benchmark-dashboard-ladder-run-chain-receipt",
              chainStatus: "ready",
              chainStepCount: 7,
              feedbackHandoffPresent: true,
              handoffBeforeOfficialPlan: true,
              handoffOfficialPlanConsumesAttemptFeedback: true,
              handoffAttemptFeedbackPathsMatch: true,
              reentryAvailable: true,
              nextLadderOut: "/workspace/omega/.omega/code-worker-proof-benchmark-dashboard.next-score-ladder.json",
              complete: true
            }),
            scoreLoopRunNext: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-run-next-receipt",
              decisionAction: "repair",
              commandAvailable: true,
              rawOutputStored: false
            }),
            scoreLoopRunChain: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-run-chain-receipt",
              decisionAction: "repair",
              chainStatus: "ready",
              stepCount: 1,
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRepairChain: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-repair-chain-receipt",
              decisionAction: "repair",
              chainStatus: "ready",
              stepCount: 3,
              repairStepCount: 3,
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRepairCycleRun: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-repair-cycle-run-receipt",
              decisionAction: "repair",
              requiredAction: "repair",
              requiredActionPassed: true,
              cycleStatus: "ready",
              repairChainReceiptId: "code-worker-proof-benchmark-dashboard-repair-chain-receipt",
              repairChainStatus: "ready",
              reentryAvailable: true,
              chainStatus: "ready",
              stepCount: 8,
              stepReady: 8,
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRepairCycleCompare: expect.objectContaining({
              receiptId: "code-worker-proof-benchmark-dashboard-repair-cycle-compare-receipt",
              comparisonStatus: "improved",
              repairCycleRunReceiptId: "code-worker-proof-benchmark-dashboard-repair-cycle-run-receipt",
              scoreDelta: 0.25,
              bestScoreDelta: 0.25,
              rawOutputStored: false,
              complete: true
            }),
            bridgeVerification: expect.objectContaining({
              passed: 10,
              failed: 0,
              missing: 0,
              total: 10,
              complete: true,
              executedCommand: expect.objectContaining({
                matched: 10,
                failed: 0,
                missing: 0,
                total: 10,
                complete: true
              }),
              retryPolicy: expect.objectContaining({
                trials: 0,
                planCount: 0,
                retriesUsed: 0,
                exhausted: 0,
                integrityBlocked: 0,
                zeroBudgetBlocked: 0,
                failClosed: 0
              }),
              assetGrounding: expect.objectContaining({
                expectedTrials: 10,
                matchedTrials: 10,
                missingTrials: 0,
                expectedTokens: 10,
                matchedTokens: 10,
                missingTokens: 0,
                complete: true
              })
            }),
            bridgeProgress: expect.objectContaining({
              trials: 10,
              processRetries: 2,
              attemptTimeouts: 1,
              bridgeRetries: 1,
              done: 10,
              failed: 0
            }),
            scoring: expect.objectContaining({
              status: "ready",
              targetPresetId: "leaderboard-top5",
              metric: "pass@5",
              bestScore: 1,
              requiredScore: 0.8,
              gapToRequired: 0,
              gateAttached: true,
              gatePassed: true,
              bridgeVerificationComplete: true,
              bridgeExecutedCommandComplete: true,
              blockers: [],
              nextAction: "Attach this dashboard, official evidence, and benchmark gate to release proof."
            })
          })
        }),
        prototypeReleaseGate: expect.objectContaining({
          passed: true,
          command: expect.stringContaining(`--prototype-readiness ${prototypeReadinessPath}`)
        })
      });
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--bench-dashboard ${benchmarkDashboardPath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-run-next-receipt ${benchmarkTop5PriorityRunNextReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${benchmarkScoreLoopRepairChainReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${benchmarkScoreLoopRepairCycleRunReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${benchmarkScoreLoopRepairCycleCompareReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-run-next-receipt ${benchmarkTop5PriorityRunNextReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${benchmarkScoreLoopRepairChainReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${benchmarkScoreLoopRepairCycleRunReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${benchmarkScoreLoopRepairCycleCompareReceiptPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkOfficialRunCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderRunChainCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderRunChainCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLadderCycleRunCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunChainCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopRunChainCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkScoreLoopDispatchCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueRunChainCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueRunCycleCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueRunCycleCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueRunCompareCommand).toContain("omega bench score-loop-repair-cycle-compare");
      expect(proofResponse.prototypeReadiness.next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
      expect(JSON.stringify(proofResponse.prototypeReadiness.next)).not.toContain("omega-secret-env-file-value");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-benchmark-ready");
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        summary: expect.stringContaining("0 blockers"),
        benchmarkDashboard: expect.objectContaining({
          id: "code-worker-proof-benchmark-dashboard",
          official: expect.objectContaining({
            bridgeVerification: expect.objectContaining({
              passed: 10,
              failed: 0,
              missing: 0,
              executedCommandMatched: 10,
              executedCommandFailed: 0,
              executedCommandMissing: 0,
              retryPolicyTrials: 0,
              retryPolicyPlanCount: 0,
              retryPolicyRetriesUsed: 0,
              retryPolicyExhausted: 0,
              retryPolicyIntegrityBlocked: 0,
              retryPolicyZeroBudgetBlocked: 0,
              assetGroundingExpectedTrials: 10,
              assetGroundingMatchedTrials: 10,
              assetGroundingMissingTrials: 0,
              assetGroundingExpectedTokens: 10,
              assetGroundingMatchedTokens: 10,
              assetGroundingMissingTokens: 0,
              progressTrials: 10,
              progressProcessRetries: 2,
              progressAttemptTimeouts: 1,
              progressBridgeRetries: 1,
              progressDone: 10,
              progressFailed: 0
            })
          })
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("blocks code-worker proof --check when leaderboard benchmark readiness requires a leaderboard dashboard", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-public-subset-benchmark-"));
    try {
      const benchmarkDashboardPath = path.join(tmp, "bench-dashboard.json");
      const benchmarkTop5PriorityPlanPath = path.join(tmp, "bench-dashboard.top5-priority-plan.json");
      const prototypeReadinessPath = path.join(tmp, ".omega", "no-ui-prototype-readiness.json");
      await writeFile(
        benchmarkDashboardPath,
        `${JSON.stringify(publicSubsetBenchmarkDashboard(readyBenchmarkDashboard("code-worker-proof-public-subset-dashboard")), null, 2)}\n`,
        "utf8"
      );
      await writeFile(
        benchmarkTop5PriorityPlanPath,
        `${JSON.stringify(readyBenchmarkTop5PriorityPlan("code-worker-proof-public-subset-dashboard"), null, 2)}\n`,
        "utf8"
      );
      await createReadyCodeWorkerContinuityEvidence(
        tmp,
        "Create ready code-worker evidence before public-subset leaderboard proof.",
        "2026-06-04T00:21:00.000Z"
      );

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--bench-dashboard",
        benchmarkDashboardPath,
        "--benchmark-top5-priority-plan",
        benchmarkTop5PriorityPlanPath,
        "--require-benchmark-leaderboard-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(1);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "passed",
          passed: true,
          metadata: expect.objectContaining({
            requireBenchmarkReady: true,
            requireBenchmarkLeaderboardReady: true
          })
        },
        proofRecord: expect.objectContaining({
          metadata: expect.objectContaining({
            requireBenchmarkReady: true,
            requireBenchmarkLeaderboardReady: true
          })
        }),
        prototypeReadiness: {
          status: "blocked",
          ready: false,
          metadata: expect.objectContaining({
            requireBenchmarkReady: true,
            requireBenchmarkLeaderboardReady: true
          }),
          gates: expect.arrayContaining([
            expect.objectContaining({
              id: "benchmark_readiness",
              status: "failed",
              required: true,
              metadata: expect.objectContaining({
                requireLeaderboardTarget: true,
                scoringTargetPresetId: "public-subset",
                scoringTargetScope: "public-subset",
                scoringLeaderboardTargetReady: false
              })
            })
          ]),
          blockers: expect.arrayContaining([
            expect.stringContaining("benchmark scoring target public-subset (public-subset) is not leaderboard-top5 or leaderboard-strict")
          ])
        },
        prototypeReadinessSummary: expect.objectContaining({
          benchmark: expect.objectContaining({
            scoring: expect.objectContaining({
              targetPresetId: "public-subset",
              targetScope: "public-subset",
              leaderboardTargetReady: false
            })
          })
        })
      });
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-benchmark-ready");
      expect(proofResponse.prototypeReadiness.next.codeWorkerProofCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-benchmark-ready");
      expect(proofResponse.prototypeReadiness.next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "blocked",
        ready: false,
        metadata: expect.objectContaining({
          requireBenchmarkLeaderboardReady: true
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("blocks code-worker proof --check when reviewed patch integration is required but missing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-patch-missing-"));
    try {
      await createReadyCodeWorkerContinuityEvidence(
        tmp,
        "Create ready code-worker evidence before strict patch proof.",
        "2026-06-04T00:30:00.000Z"
      );
      const learningStorePath = path.join(tmp, ".omega", "learning.json");
      const learningOut = path.join(tmp, ".omega", "code-worker-learning.json");
      const learningArtifactPlanOut = path.join(tmp, ".omega", "code-worker-learning-artifacts.json");
      const prototypeReadinessPath = path.join(tmp, ".omega", "strict-patch-readiness.json");

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--require-patch-integration",
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--learning-store",
        learningStorePath,
        "--learning-out",
        learningOut,
        "--learning-artifact-plan-out",
        learningArtifactPlanOut,
        "--owner-id",
        "prototype-owner",
        "--release-id",
        "release-prototype",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(1);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "blocked",
          passed: false,
          readinessStatus: "ready",
          gates: expect.objectContaining({
            patchIntegrationRequired: true,
            patchIntegrationStatus: "blocked",
            patchIntegrationPassed: false,
            patchCaptures: 0,
            patchPolicyPassed: false,
            codeReviewApproved: false,
            mergeAcceptedPatch: false,
            patchIntegration: expect.objectContaining({
              required: true,
              status: "blocked",
              patchCaptures: 0,
              blockers: expect.arrayContaining([
                "No captured worker patch record found for the latest code-worker evidence."
              ])
            })
          }),
          blockers: expect.arrayContaining([
            "No captured worker patch record found for the latest code-worker evidence."
          ]),
          next: expect.objectContaining({
            patchIntegrationWorkerCommand: expect.stringContaining("--capture-patch"),
            patchPolicyEvalCommand: expect.stringContaining("omega delegated-work patch-policy-eval code-worker-patch-capture"),
            codeReviewCommand: expect.stringContaining("omega delegated-work review code-worker-patch-session"),
            mergeReconciliationCommand: expect.stringContaining("--merge-record-id code-worker-merge-reconciliation"),
            restCycleConsolidationCommand: expect.stringContaining("--rest-record-id code-worker-rest-consolidation"),
            patchReleaseGateCommand: expect.stringContaining("--record-id code-worker-patch-release-gate")
          })
        },
        prototypeReadiness: expect.objectContaining({
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "blocked",
          ready: false,
          gates: expect.arrayContaining([
            expect.objectContaining({
              id: "code_worker_patch_integration",
              status: "failed",
              required: true,
              metadata: expect.objectContaining({
                patchIntegrationStatus: "blocked",
                patchCaptures: 0,
                patchPolicyPassed: false,
                codeReviewApproved: false,
                mergeAcceptedPatch: false
              })
            })
          ]),
          blockers: expect.arrayContaining([
            expect.stringContaining("code_worker_patch_integration: Code-worker patch integration is present but not release-ready")
          ])
        }),
        prototypeReadinessSummary: expect.objectContaining({
          ready: false,
          status: "blocked",
          codeWorker: {
            patchIntegration: {
              gateStatus: "failed",
              required: true,
              proof: expect.objectContaining({
                status: "blocked",
                patchCaptures: 0,
                complete: false
              })
            }
          }
        }),
        learningFeedback: expect.objectContaining({
          protocol: "omega-code-worker-proof-learning-feedback/v0",
          status: "captured",
          sourceKind: "code_worker_proof",
          sessionId: "omega-code-worker-continuity",
          learningStore: learningStorePath,
          learningOut,
          artifactPlanOut: learningArtifactPlanOut,
          summary: expect.objectContaining({
            experiences: 1,
            items: 1,
            artifactPlans: 1,
            reviewRequired: true,
            artifactKinds: expect.arrayContaining(["regression_pack_seed", "runbook_entry", "release_checklist_item"])
          }),
          items: [
            expect.objectContaining({
              status: "candidate",
              tags: expect.arrayContaining(["code-worker-proof", "prototype-readiness", "eval-feedback", "failed", "procedure"]),
              metadata: expect.objectContaining({
                sourceKind: "code_worker_proof",
                sourceProofId: expect.any(String),
                sessionId: "omega-code-worker-continuity",
                reviewRequired: true,
                releaseId: "release-prototype",
                ownerId: "prototype-owner"
              })
            })
          ],
          artifactPlans: [
            expect.objectContaining({
              risk: "high",
              gates: expect.arrayContaining(["evidence_linked", "human_or_peer_review"]),
              items: expect.arrayContaining([
                expect.objectContaining({ kind: "regression_pack_seed" }),
                expect.objectContaining({ kind: "runbook_entry" }),
                expect.objectContaining({ kind: "release_checklist_item" })
              ])
            })
          ]
        })
      });
      expect(JSON.parse(await readFile(learningOut, "utf8"))).toMatchObject({
        protocol: "omega-code-worker-proof-learning-feedback/v0",
        status: "captured",
        summary: expect.objectContaining({ items: 1, artifactPlans: 1 })
      });
      expect(JSON.parse(await readFile(learningArtifactPlanOut, "utf8"))).toMatchObject({
        artifactPlans: [
          expect.objectContaining({
            learningItemId: expect.any(String),
            risk: "high"
          })
        ]
      });
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "blocked",
        ready: false,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "code_worker_patch_integration", status: "failed", required: true })
        ])
      });
      expect(JSON.parse(await readFile(learningStorePath, "utf8"))).toEqual([
        expect.objectContaining({
          status: "candidate",
          content: expect.stringContaining("No captured worker patch record found"),
          metadata: expect.objectContaining({
            sourceKind: "code_worker_proof",
            reviewRequired: true
          })
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("passes code-worker proof --check when strict patch integration is reviewed and merged", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-patch-ready-"));
    try {
      await createReadyCodeWorkerContinuityEvidence(
        tmp,
        "Create ready code-worker evidence before reviewed patch proof.",
        "2026-06-04T00:40:00.000Z"
      );
      const storePath = path.join(tmp, ".omega", "delegated-work.json");
      const patchProof = await saveReadyCodeWorkerPatchIntegrationArtifacts(tmp, storePath);
      const prototypeReadinessPath = path.join(tmp, ".omega", "strict-patch-readiness.json");

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--require-patch-integration",
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(0);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse).toMatchObject({
        proof: {
          status: "passed",
          passed: true,
          readinessStatus: "ready",
          gates: expect.objectContaining({
            patchIntegrationRequired: true,
            patchIntegrationStatus: "passed",
            patchIntegrationPassed: true,
            patchCaptures: 1,
            patchPolicyPassed: true,
            codeReviewApproved: true,
            mergeAcceptedPatch: true,
            restCycleReady: true,
            patchReleaseGateConsolidated: true,
            patchIntegration: expect.objectContaining({
              required: true,
              status: "passed",
              patchCaptures: 1,
              patchPolicyEvals: 1,
              codeReviewReceipts: 1,
              mergeReceipts: 1,
              restCycleConsolidations: 1,
              patchReleaseGates: 1,
              restCycleReady: true,
              patchReleaseGateConsolidated: true,
              capturedPatchRecordRefs: [patchProof.patchRef],
              patchPolicyRecordRefs: [patchProof.policyRef],
              codeReviewRecordRefs: [patchProof.reviewRef],
              mergeRecordRefs: [patchProof.mergeRef],
              restCycleRecordRefs: [patchProof.restRef],
              patchReleaseGateRecordRefs: [patchProof.patchReleaseGateRef],
              blockers: []
            })
          }),
          blockers: [],
          evidenceRefs: expect.arrayContaining([
            patchProof.patchRef,
            patchProof.policyRef,
            patchProof.reviewRef,
            patchProof.mergeRef,
            patchProof.restRef,
            patchProof.patchReleaseGateRef
          ])
        },
        prototypeReadiness: expect.objectContaining({
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "ready",
          ready: true,
          gates: expect.arrayContaining([
            expect.objectContaining({
              id: "code_worker_patch_integration",
              status: "passed",
              required: true,
              evidenceRefs: expect.arrayContaining([
                patchProof.patchRef,
                patchProof.policyRef,
                patchProof.reviewRef,
                patchProof.mergeRef,
                patchProof.restRef,
                patchProof.patchReleaseGateRef
              ]),
              metadata: expect.objectContaining({
                patchIntegrationStatus: "passed",
                patchCaptures: 1,
                patchPolicyPassed: true,
                codeReviewApproved: true,
                mergeAcceptedPatch: true,
                restCycleReady: true,
                patchReleaseGateConsolidated: true
              })
            })
          ]),
          next: expect.objectContaining({
            codeWorkerProofCommand: expect.stringContaining("--require-patch-integration"),
            prototypeReadinessCommand: expect.stringContaining("--require-code-worker-patch-integration-ready"),
            patchIntegrationWorkerCommand: expect.stringContaining("--capture-patch"),
            patchPolicyEvalCommand: expect.stringContaining("code-worker-strict-patch-record"),
            codeReviewCommand: expect.stringContaining("--review-record-id code-worker-strict-review-record"),
            mergeReconciliationCommand: expect.stringContaining("--merge-record-id code-worker-strict-merge-record"),
            restCycleConsolidationCommand: expect.stringContaining("omega delegated-work rest code-worker-strict-merge-record"),
            patchReleaseGateCommand: expect.stringContaining("omega delegated-work patch-release-gate code-worker-strict-patch-record")
          })
        }),
        prototypeReadinessSummary: expect.objectContaining({
          ready: true,
          status: "ready",
          codeWorker: {
            patchIntegration: {
              gateStatus: "passed",
              required: true,
              proof: expect.objectContaining({
                status: "passed",
                patchCaptures: 1,
                complete: true
              })
            }
          }
        })
      });
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "code_worker_patch_integration", status: "passed", required: true })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reports an empty code-worker continuity status for a fresh workspace", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-status-empty-"));
    try {
      const stdout: string[] = [];
      const exitCode = await codeWorkerCommand([
        "status",
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-continuity-status/v0",
        started: false,
        baseDir: tmp,
        storePath: path.join(tmp, ".omega", "delegated-work.json"),
        mailboxStorePath: path.join(tmp, ".omega", "agent-mailboxes.json"),
        interactiveSessions: {
          count: 0
        },
        mailbox: {
          found: false
        }
      });

      const evalStdout: string[] = [];
      await expect(codeWorkerCommand([
        "eval",
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { evalStdout.push(chunk); return true; } }
      })).resolves.toBe(1);
      expect(JSON.parse(evalStdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-continuity-eval/v0",
        action: "code-worker.eval",
        found: false,
        storePath: path.join(tmp, ".omega", "delegated-work.json"),
        recordId: "latest"
      });

      const proofStdout: string[] = [];
      await expect(codeWorkerCommand([
        "proof",
        "--sandbox-root",
        tmp,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      })).resolves.toBe(1);
      expect(JSON.parse(proofStdout.join(""))).toMatchObject({
        proof: {
          protocol: "omega-code-worker-prototype-proof/v0",
          status: "blocked",
          passed: false,
          readinessStatus: "not_started",
          blockers: ["No interactive code-worker session exists yet."]
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("starts a fresh code-worker continuity turn when requested", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-continue-fresh-"));
    try {
      const firstStdout: string[] = [];
      await expect(codeWorkerCommand([
        "continue",
        "--task",
        "Remember a prior continuity turn.",
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { firstStdout.push(chunk); return true; } }
      })).resolves.toBe(0);

      const freshStdout: string[] = [];
      await expect(codeWorkerCommand([
        "continue",
        "--task",
        "Start without prior continuity context.",
        "--sandbox-root",
        tmp,
        "--fresh",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { freshStdout.push(chunk); return true; } }
      })).resolves.toBe(0);

      const freshResponse = JSON.parse(freshStdout.join("")) as any;
      expect(freshResponse).not.toHaveProperty("resumedInteractiveSession");
      expect(freshResponse.content).not.toContain("Previous interactive session receipt:");
      expect(freshResponse.content).toContain("Start without prior continuity context.");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("claims a pending mailbox delivery and runs the native code-worker on it", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-run-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-session",
        objective: "Assign work to the native code worker.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-delivery",
        sessionId: "native-code-worker-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "write mailbox-run evidence",
          timestamp: "2026-06-03T00:00:00.000Z"
        }
      });
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        tmp,
        "--provider",
        "echo",
        "--store",
        delegatedStorePath,
        "--record-id",
        "native-code-worker-delegated-record",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action: "code-worker.mailbox-run",
        claimed: true,
        claimedDelivery: expect.objectContaining({
          id: "native-code-worker-delivery",
          status: "claimed"
        }),
        acknowledgedDelivery: expect.objectContaining({
          id: "native-code-worker-delivery",
          status: "acknowledged",
          acknowledgement: expect.objectContaining({
            status: "handled"
          })
        }),
        run: expect.objectContaining({
          protocol: "omega-code-worker-chat-run/v0",
          delegatedWorkRecord: expect.objectContaining({
            id: "native-code-worker-delegated-record"
          })
        })
      });
      expect(response.acknowledgedDelivery.acknowledgement.evidenceRefs).toContain("omega://delegated-work-artifact-records/native-code-worker-delegated-record");
      expect(await readFile(path.join(tmp, "omega-answer.txt"), "utf8")).toBe("task:write mailbox-run evidence");
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("native-code-worker-session");
      expect(snapshot.deliveries.map((delivery) => [delivery.id, delivery.status])).toEqual([
        ["native-code-worker-delivery", "acknowledged"],
        [expect.stringContaining("ambd-"), "acknowledged"],
        [expect.stringContaining("ambd-"), "acknowledged"]
      ]);
      expect(snapshot.summary.acknowledgedCount).toBe(3);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("forwards worker-control answers into mailbox-run child code-worker chats", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-run-supervisor-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-supervisor-session",
        objective: "Assign work that may need supervisor clarification.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-supervisor-delivery",
        sessionId: "native-code-worker-supervisor-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "ask supervisor before implementing mailbox-run evidence",
          timestamp: "2026-06-03T00:00:00.000Z"
        }
      });
      const stdout: string[] = [];
      const provider = new CodeWorkerAskSupervisorProvider();

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-supervisor-session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        tmp,
        "--store",
        delegatedStorePath,
        "--save-interactive-session",
        "--worker-control-answer",
        "Use the mailbox-run child chat bridge and keep the transcript evidence attached.",
        "--json"
      ], {
        provider,
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(provider.capturedToolNames).toContain("code_worker.ask_supervisor");
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        claimed: true,
        run: expect.objectContaining({
          protocol: "omega-code-worker-chat-run/v0",
          mailbox: expect.objectContaining({
            supervisorTurns: [
              expect.objectContaining({
                answerSource: "static",
                unresolved: false
              })
            ]
          }),
          interactiveSessionRecord: expect.objectContaining({
            artifact: expect.objectContaining({
              metrics: expect.objectContaining({
                workerQuestions: 1,
                unresolvedWorkerAsks: 0,
                workerResults: 1
              })
            })
          })
        })
      });
      expect(response.acknowledgedDelivery.acknowledgement.evidenceRefs).toEqual(expect.arrayContaining([
        expect.stringContaining("omega://agent-mailbox-deliveries/"),
        expect.stringContaining("omega://delegated-work-artifact-records/")
      ]));
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("native-code-worker-supervisor-session");
      expect(snapshot.deliveries.map((delivery) => delivery.message.intent)).toEqual([
        "delegation",
        "delegation",
        "request",
        "response",
        "response"
      ]);
      expect(snapshot.summary.acknowledgedCount).toBe(5);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("claims a hosted mailbox delivery and persists native code-worker evidence through server routes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-mailbox-run-"));
    const server = createServer();
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(delegatedStorePath);
      const apiKeyEnv = "OMEGA_TEST_CODE_WORKER_SERVER_API_KEY";
      const apiKey = "hosted-code-worker-test-key";
      await mailboxStore.saveSession({
        id: "hosted-code-worker-session",
        objective: "Assign hosted work to the native code worker.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-code-worker-delivery",
        sessionId: "hosted-code-worker-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "write hosted mailbox-run evidence",
          timestamp: "2026-06-03T00:00:00.000Z"
        }
      });
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore, {
        requiredAuthorization: `Bearer ${apiKey}`
      });
      const serverUrl = await listenTestServer(server);
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "hosted-code-worker-session",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--sandbox-root",
        tmp,
        "--record-id",
        "hosted-code-worker-delegated-record",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action: "code-worker.mailbox-run",
        claimed: true,
        serverUrl,
        claimedDelivery: expect.objectContaining({
          id: "hosted-code-worker-delivery",
          status: "claimed"
        }),
        acknowledgedDelivery: expect.objectContaining({
          id: "hosted-code-worker-delivery",
          status: "acknowledged",
          acknowledgement: expect.objectContaining({
            status: "handled"
          })
        }),
        run: expect.objectContaining({
          protocol: "omega-code-worker-chat-run/v0",
          delegatedWorkRecord: expect.objectContaining({
            id: "hosted-code-worker-delegated-record"
          }),
          interactiveSessionRecord: expect.objectContaining({
            source: "omega-cli:code-worker-chat-interactive-session",
            artifact: expect.objectContaining({
              protocol: "omega-interactive-worker-session/v0",
              sessionId: "hosted-code-worker-session"
            })
          }),
          mailbox: expect.objectContaining({
            transport: "server",
            serverUrl,
            deliveryRefs: expect.arrayContaining([
              expect.stringContaining("omega://agent-mailbox-deliveries/")
            ])
          })
        })
      });
      expect(response).not.toHaveProperty("mailboxStorePath");
      expect(response.acknowledgedDelivery.acknowledgement.evidenceRefs).toContain("omega://delegated-work-artifact-records/hosted-code-worker-delegated-record");
      expect(await readFile(path.join(tmp, "omega-answer.txt"), "utf8")).toBe("task:write hosted mailbox-run evidence");
      const snapshot = await mailboxStore.snapshot("hosted-code-worker-session");
      expect(snapshot.deliveries.map((delivery) => [delivery.id, delivery.status])).toEqual([
        ["hosted-code-worker-delivery", "acknowledged"],
        [expect.stringContaining("ambd-"), "acknowledged"],
        [expect.stringContaining("ambd-"), "acknowledged"]
      ]);
      const delegatedRecords = await delegatedStore.list({ kind: "delegated_work_session" });
      expect(delegatedRecords).toEqual([
        expect.objectContaining({
          id: "hosted-code-worker-delegated-record",
          source: "omega-cli:code-worker-chat",
          tags: expect.arrayContaining(["code-worker", "terminal-worker", "no-ui-prototype"])
        })
      ]);
      const interactiveRecords = await delegatedStore.list({ kind: "interactive_worker_session" });
      expect(interactiveRecords).toEqual([
        expect.objectContaining({
          source: "omega-cli:code-worker-chat-interactive-session",
          tags: expect.arrayContaining(["code-worker", "interactive-worker-session", "no-ui-prototype", "hosted-code-worker-session"]),
          artifact: expect.objectContaining({
            protocol: "omega-interactive-worker-session/v0",
            sessionId: "hosted-code-worker-session",
            mailboxSessionId: "hosted-code-worker-session"
          })
        })
      ]);

      const statusStdout: string[] = [];
      const statusExitCode = await codeWorkerCommand([
        "status",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-session",
        "--json"
      ], {
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { statusStdout.push(chunk); return true; } }
      });
      expect(statusExitCode).toBe(0);
      expect(JSON.parse(statusStdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-continuity-status/v0",
        action: "code-worker.status",
        started: true,
        transport: "server",
        serverUrl,
        serverApiKeyEnv: apiKeyEnv,
        storePath: `${serverUrl}/delegated-work-artifacts`,
        mailboxStorePath: `${serverUrl}/agent-mailboxes`,
        sessionId: "hosted-code-worker-session",
        interactiveSessions: {
          count: 1,
          latest: expect.objectContaining({
            sessionId: "hosted-code-worker-session",
            mailboxSessionId: "hosted-code-worker-session"
          })
        },
        mailbox: expect.objectContaining({
          found: true,
          summary: expect.objectContaining({
            deliveryCount: 3,
            acknowledgedCount: 3
          })
        }),
        next: expect.objectContaining({
          continueCommand: expect.stringContaining(`--server ${serverUrl}`),
          freshCommand: expect.stringContaining(`--server-api-key-env ${apiKeyEnv}`)
        })
      });

      const evalStdout: string[] = [];
      const evalExitCode = await codeWorkerCommand([
        "eval",
        "latest",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-session",
        "--eval-record-id",
        "hosted-code-worker-eval-record",
        "--json"
      ], {
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { evalStdout.push(chunk); return true; } }
      });
      expect(evalExitCode).toBe(0);
      expect(JSON.parse(evalStdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-continuity-eval/v0",
        action: "code-worker.eval",
        found: true,
        transport: "server",
        serverUrl,
        storePath: `${serverUrl}/delegated-work-artifacts`,
        sessionId: "hosted-code-worker-session",
        sessionRecord: expect.objectContaining({
          kind: "interactive_worker_session"
        }),
        evaluation: expect.objectContaining({
          protocol: "omega-interactive-worker-session-eval/v0",
          sessionId: "hosted-code-worker-session"
        }),
        evalRecord: expect.objectContaining({
          id: "hosted-code-worker-eval-record",
          kind: "interactive_worker_session_eval",
          source: "omega-cli:code-worker-eval"
        })
      });
      await expect(delegatedStore.list({ kind: "interactive_worker_session_eval" })).resolves.toEqual([
        expect.objectContaining({
          id: "hosted-code-worker-eval-record",
          artifact: expect.objectContaining({
            protocol: "omega-interactive-worker-session-eval/v0",
            sessionId: "hosted-code-worker-session"
          })
        })
      ]);

      const briefStdout: string[] = [];
      const briefExitCode = await codeWorkerCommand([
        "brief",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-session",
        "--case-file-record-id",
        "hosted-code-worker-case-record",
        "--json"
      ], {
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { briefStdout.push(chunk); return true; } }
      });
      expect(briefExitCode).toBe(0);
      expect(JSON.parse(briefStdout.join(""))).toMatchObject({
        brief: expect.objectContaining({
          protocol: "omega-code-worker-continuity-brief/v0",
          action: "code-worker.brief",
          transport: "server",
          serverUrl,
          storePath: `${serverUrl}/delegated-work-artifacts`,
          mailboxStorePath: `${serverUrl}/agent-mailboxes`,
          sessionId: "hosted-code-worker-session",
          readiness: expect.objectContaining({
            hasInteractiveSession: true,
            hasEval: true,
            mailboxFound: true
          }),
          latestEval: expect.objectContaining({
            recordId: "hosted-code-worker-eval-record"
          }),
          next: expect.objectContaining({
            evalCommand: expect.stringContaining(`--server ${serverUrl}`),
            statusCheckCommand: expect.stringContaining(`--server ${serverUrl}`),
            daemonCommand: expect.stringContaining(`--server ${serverUrl}`),
            explicitChatCommand: expect.stringContaining("--save-interactive-session")
          })
        }),
        caseFileRecord: expect.objectContaining({
          id: "hosted-code-worker-case-record",
          kind: "code_agent_session",
          source: "omega-cli:code-worker-brief"
        })
      });
      await expect(delegatedStore.list({ kind: "code_agent_session" })).resolves.toEqual([
        expect.objectContaining({
          id: "hosted-code-worker-case-record",
          artifact: expect.objectContaining({
            protocol: "omega-code-agent-session/v0",
            sessionId: "hosted-code-worker-session"
          })
        })
      ]);
    } finally {
      await closeTestServer(server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds and saves a hosted code-worker prototype proof from server evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-proof-"));
    const server = createServer();
    try {
      const mailboxStore = new FileAgentMailboxStore(path.join(tmp, "agent-mailboxes.json"));
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(path.join(tmp, "delegated-work.json"));
      const apiKeyEnv = "OMEGA_HOSTED_CODE_WORKER_TOKEN";
      const apiKey = "hosted-code-worker-proof-key";
      await mailboxStore.saveSession({
        id: "hosted-code-worker-proof-session",
        objective: "Prove hosted no-UI code-worker readiness.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-code-worker-proof-delegation",
        sessionId: "hosted-code-worker-proof-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "Produce hosted proof evidence.",
          timestamp: "2026-06-04T00:00:00.000Z"
        }
      });
      await mailboxStore.acknowledgeDelivery("hosted-code-worker-proof-delegation", {
        by: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
        status: "handled",
        at: "2026-06-04T00:00:01.000Z",
        summary: "Accepted hosted proof task."
      });
      await mailboxStore.appendDelivery({
        id: "hosted-code-worker-proof-result",
        sessionId: "hosted-code-worker-proof-session",
        message: {
          from: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          to: { id: "agent:main", kind: "agent", agentId: "main" },
          intent: "response",
          content: "Hosted code-worker proof evidence is ready.",
          timestamp: "2026-06-04T00:00:02.000Z",
          artifactRefs: ["artifact:hosted-code-worker-result"]
        },
        evidenceRefs: ["proof:hosted-code-worker-result"]
      });
      await mailboxStore.acknowledgeDelivery("hosted-code-worker-proof-result", {
        by: { id: "agent:main", kind: "agent", agentId: "main" },
        status: "handled",
        at: "2026-06-04T00:00:03.000Z",
        summary: "Accepted hosted proof result."
      });
      const snapshot = await mailboxStore.snapshot("hosted-code-worker-proof-session");
      const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
        receiptId: "hosted-code-worker-proof-interactive-session",
        capturedAt: "2026-06-04T00:00:04.000Z"
      });
      const sessionRecord = await delegatedStore.save({
        id: "hosted-code-worker-proof-session-record",
        artifact: session,
        source: "test:hosted-code-worker-proof"
      });
      const evaluation = evaluateOmegaInteractiveWorkerSession(session, {
        evalId: "hosted-code-worker-proof-eval",
        evaluatedAt: "2026-06-04T00:00:05.000Z",
        interactiveSessionRecordId: sessionRecord.id,
        interactiveSessionRecordRef: `omega://delegated-work-artifact-records/${sessionRecord.id}`
      });
      const evalRecord = await delegatedStore.save({
        id: "hosted-code-worker-proof-eval-record",
        artifact: evaluation,
        source: "test:hosted-code-worker-proof"
      });
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore, {
        requiredAuthorization: `Bearer ${apiKey}`
      });
      const serverUrl = await listenTestServer(server);
      const stdout: string[] = [];
      const prototypeReadinessPath = path.join(tmp, ".omega", "hosted-no-ui-prototype-readiness.json");

      const exitCode = await codeWorkerCommand([
        "proof",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        "hosted-code-worker-proof-session",
        "--save-proof-record",
        "--proof-record-id",
        "hosted-code-worker-proof-record",
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--release-server",
        "http://omega.release.test/",
        "--release-api-key-env",
        "OMEGA_HOSTED_RELEASE_TOKEN",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        proof: {
          protocol: "omega-code-worker-prototype-proof/v0",
          status: "passed",
          passed: true,
          readinessStatus: "ready",
          storePath: `${serverUrl}/delegated-work-artifacts`,
          mailboxStorePath: `${serverUrl}/agent-mailboxes`,
          sessionId: "hosted-code-worker-proof-session",
          latestSession: expect.objectContaining({
            id: sessionRecord.id,
            status: "ready"
          }),
          latestEval: expect.objectContaining({
            id: evalRecord.id,
            status: "passed"
          }),
          mailbox: expect.objectContaining({
            found: true,
            summary: expect.objectContaining({
              pendingCount: 0
            })
          })
        },
        prototypeReadinessOut: prototypeReadinessPath,
        proofRecord: expect.objectContaining({
          id: "hosted-code-worker-proof-record",
          kind: "code_worker_prototype_proof",
          status: "passed",
          sessionId: "hosted-code-worker-proof-session"
        }),
        proofReleaseEvidence: expect.objectContaining({
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "hosted-code-worker-proof-record",
            artifactKind: "code_worker_prototype_proof",
            status: "passed",
            readinessStatus: "ready"
          })
        }),
        proofReleaseGate: expect.objectContaining({
          recordId: "hosted-code-worker-proof-record",
          passed: true,
          serverUrl,
          command: expect.stringContaining("omega release create --spec omega.agent.json")
        }),
        prototypeReadiness: expect.objectContaining({
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "ready",
          ready: true,
          codeWorkerProof: expect.objectContaining({
            storePath: `${serverUrl}/delegated-work-artifacts`,
            mailboxStorePath: `${serverUrl}/agent-mailboxes`
          }),
          proofReleaseEvidence: expect.objectContaining({
            releaseEvidence: expect.objectContaining({
              metadata: expect.objectContaining({
                recordId: "hosted-code-worker-proof-record"
              })
            })
          })
        }),
        prototypeReleaseGate: expect.objectContaining({
          passed: true,
          command: expect.stringContaining(`--prototype-readiness ${prototypeReadinessPath}`)
        })
      });
      expect(response.proofReleaseGate.command).toContain("--delegated-work-record-id hosted-code-worker-proof-record");
      expect(response.proofReleaseGate.command).toContain("--release-server http://omega.release.test");
      expect(response.proofReleaseGate.command).toContain("--release-server-api-key-env OMEGA_HOSTED_RELEASE_TOKEN");
      expect(response.proofReleaseGate.command).toContain(`--delegated-work-server ${serverUrl}`);
      expect(response.proofReleaseGate.command).toContain("--require-delegated-work-ready");
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).toContain("--mailbox-session-id hosted-code-worker-proof-session");
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).toContain("--proof-record-id hosted-code-worker-proof-record");
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).toContain("--release-server http://omega.release.test");
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).toContain("--release-server-api-key-env OMEGA_HOSTED_RELEASE_TOKEN");
      expect(response.prototypeReadiness.next.codeWorkerProofCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.prototypeReadinessCommand).toContain(`--code-worker-server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.prototypeReadinessCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.patchIntegrationWorkerCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.patchIntegrationWorkerCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.patchIntegrationWorkerCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.patchPolicyEvalCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.codeReviewCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.mergeReconciliationCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.restCycleConsolidationCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.patchReleaseGateCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.patchPolicyEvalCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.codeReviewCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.mergeReconciliationCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.restCycleConsolidationCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.patchReleaseGateCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.agentOrchestrationReceiptCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.agentOrchestrationReceiptCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.dispatchRunEvalCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.dispatchRunEvalCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.dispatchRunEvalCommand).not.toContain(`--store ${path.join(tmp, ".omega", "delegated-work.json")}`);
      expect(response.prototypeReadiness.next.workerSupervisorPoolEvalCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.workerSupervisorPoolEvalCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.workerSupervisorPoolEvalCommand).not.toContain(`--store ${path.join(tmp, ".omega", "delegated-work.json")}`);
      expect(response.prototypeReadiness.next.workerRecoveryPlanCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.workerRecoveryPlanCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.workerRecoveryPlanCommand).toContain("--session-id hosted-code-worker-proof-session");
      expect(response.prototypeReadiness.next.workerRecoveryExecutionCommand).toContain(`--server ${serverUrl}`);
      expect(response.prototypeReadiness.next.workerRecoveryExecutionCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.prototypeReadiness.next.workerRecoveryExecutionCommand).not.toContain(`--record-store ${path.join(tmp, ".omega", "delegated-work.json")}`);
      expect(response.prototypeReadiness.next.workerRecoveryPlanCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.workerRecoveryExecutionCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.agentOrchestrationReceiptCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.dispatchRunEvalCommand).not.toContain(apiKey);
      expect(response.prototypeReadiness.next.workerSupervisorPoolEvalCommand).not.toContain(apiKey);
      expect(response.prototypeReleaseGate.command).toContain("--release-server http://omega.release.test");
      expect(response.prototypeReleaseGate.command).toContain("--release-server-api-key-env OMEGA_HOSTED_RELEASE_TOKEN");
      expect(response.prototypeReleaseGate.command).toContain("--require-prototype-ready");
      expect(JSON.parse(await readFile(prototypeReadinessPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        codeWorkerProof: expect.objectContaining({
          storePath: `${serverUrl}/delegated-work-artifacts`
        }),
        proofReleaseEvidence: expect.objectContaining({
          releaseEvidence: expect.objectContaining({
            kind: "delegated_work_artifact",
            passed: true
          })
        })
      });
      await expect(delegatedStore.list({ kind: "code_worker_prototype_proof" })).resolves.toEqual([
        expect.objectContaining({
          id: "hosted-code-worker-proof-record",
          artifactId: response.proof.proofId,
          summary: expect.objectContaining({
            latestInteractiveSessionRecordId: sessionRecord.id,
            latestEvalRecordId: evalRecord.id
          })
        })
      ]);
    } finally {
      await closeTestServer(server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes hosted strict no-UI proof next commands into ready prototype evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-strict-smoke-"));
    const server = createServer();
    try {
      const mailboxSessionId = "hosted-strict-proof-session";
      const mailboxStore = new FileAgentMailboxStore(path.join(tmp, "agent-mailboxes.json"));
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(delegatedStorePath);
      const apiKeyEnv = "OMEGA_HOSTED_STRICT_TOKEN";
      const apiKey = "hosted-strict-secret";
      const benchmarkDashboardPath = path.join(tmp, "bench-dashboard.json");
      const benchmarkTop5PriorityPlanPath = path.join(tmp, "bench-dashboard.top5-priority-plan.json");
      const benchmarkTop5PriorityRunNextReceiptPath = path.join(tmp, "bench-dashboard.top5-priority-run-next.receipt.json");
      const benchmarkScoreLadderRunChainReceiptPath = path.join(tmp, "bench-dashboard.score-ladder-run-chain.receipt.json");
      const benchmarkScoreLadderCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-ladder-cycle-run.receipt.json");
      const benchmarkScoreLoopRunNextReceiptPath = path.join(tmp, "bench-dashboard.score-loop-run-next.receipt.json");
      const benchmarkScoreLoopRunChainReceiptPath = path.join(tmp, "bench-dashboard.score-loop-run-chain.receipt.json");
      const benchmarkScoreLoopRepairChainReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-chain.receipt.json");
      const benchmarkScoreLoopRepairCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-cycle-run.receipt.json");
      const benchmarkScoreLoopRepairCycleCompareReceiptPath = path.join(tmp, "bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
      const benchmarkScoreLoopCycleRunReceiptPath = path.join(tmp, "bench-dashboard.score-loop-cycle-run.receipt.json");
      const prototypeReadinessPath = path.join(tmp, ".omega", "hosted-strict-no-ui-prototype-readiness.json");

      await writeFile(benchmarkDashboardPath, `${JSON.stringify(readyBenchmarkDashboard("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkTop5PriorityPlanPath, `${JSON.stringify(readyBenchmarkTop5PriorityPlan("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkTop5PriorityRunNextReceiptPath, `${JSON.stringify(executedBenchmarkTop5PriorityRunNextReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLadderRunChainReceiptPath, `${JSON.stringify(executedScoreLadderRunChainReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLadderCycleRunReceiptPath, `${JSON.stringify(executedScoreLadderCycleRunReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRunNextReceiptPath, `${JSON.stringify(executedScoreLoopRunNextReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRunChainReceiptPath, `${JSON.stringify(executedScoreLoopRunChainReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRepairChainReceiptPath, `${JSON.stringify(executedScoreLoopRepairChainReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRepairCycleRunReceiptPath, `${JSON.stringify(executedScoreLoopRepairCycleRunReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopRepairCycleCompareReceiptPath, `${JSON.stringify(executedScoreLoopRepairCycleCompareReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await writeFile(benchmarkScoreLoopCycleRunReceiptPath, `${JSON.stringify(executedScoreLoopCycleRunReceipt("hosted-strict-benchmark"), null, 2)}\n`, "utf8");
      await saveReadyCodeWorkerPatchIntegrationArtifacts(tmp, delegatedStorePath, mailboxSessionId);
      await mailboxStore.saveSession({
        id: mailboxSessionId,
        objective: "Prove hosted strict no-UI prototype readiness through generated commands.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-strict-ready-delegation",
        sessionId: mailboxSessionId,
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "Produce strict hosted proof evidence.",
          timestamp: "2026-06-04T00:00:00.000Z"
        }
      });
      await mailboxStore.acknowledgeDelivery("hosted-strict-ready-delegation", {
        by: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
        status: "handled",
        at: "2026-06-04T00:00:01.000Z",
        summary: "Accepted strict proof task."
      });
      await mailboxStore.appendDelivery({
        id: "hosted-strict-ready-result",
        sessionId: mailboxSessionId,
        message: {
          from: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          to: { id: "agent:main", kind: "agent", agentId: "main" },
          intent: "response",
          content: "Strict hosted proof evidence is ready.",
          timestamp: "2026-06-04T00:00:02.000Z",
          artifactRefs: ["artifact:hosted-strict-result"]
        },
        evidenceRefs: ["proof:hosted-strict-result"]
      });
      await mailboxStore.acknowledgeDelivery("hosted-strict-ready-result", {
        by: { id: "agent:main", kind: "agent", agentId: "main" },
        status: "handled",
        at: "2026-06-04T00:00:03.000Z",
        summary: "Accepted strict proof result."
      });
      const readySnapshot = await mailboxStore.snapshot(mailboxSessionId);
      const readySession = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(readySnapshot, {
        receiptId: "hosted-strict-ready-interactive-session",
        capturedAt: "2026-06-04T00:30:00.000Z",
        status: "ready"
      });

      await mailboxStore.appendDelivery({
        id: "hosted-strict-stale-delivery",
        sessionId: mailboxSessionId,
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "Recover this orphaned worker task.",
          timestamp: "2026-06-04T00:05:00.000Z"
        }
      });
      const claimed = await mailboxStore.claimNextDelivery(
        {
          sessionId: mailboxSessionId,
          toId: "omega-code-worker",
          availableOnly: true,
          now: "2026-06-04T00:05:01.000Z"
        },
        { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
        { now: "2026-06-04T00:05:01.000Z", leaseMs: 60_000 }
      );
      expect(claimed?.id).toBe("hosted-strict-stale-delivery");
      const staleSnapshot = await mailboxStore.snapshot(mailboxSessionId);
      const staleSession = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(staleSnapshot, {
        receiptId: "hosted-strict-stale-interactive-session",
        capturedAt: "2026-06-04T00:10:00.000Z",
        status: "active"
      });
      await delegatedStore.save({
        id: "hosted-strict-stale-session-record",
        artifact: staleSession,
        source: "test:hosted-strict-proof"
      });
      const readySessionRecord = await delegatedStore.save({
        id: "hosted-strict-ready-session-record",
        artifact: readySession,
        source: "test:hosted-strict-proof"
      });
      const readyEval = evaluateOmegaInteractiveWorkerSession(readySession, {
        evalId: "hosted-strict-ready-eval",
        evaluatedAt: "2026-06-04T00:31:00.000Z",
        interactiveSessionRecordId: readySessionRecord.id,
        interactiveSessionRecordRef: `omega://delegated-work-artifact-records/${readySessionRecord.id}`
      });
      expect(readyEval.status).toBe("passed");
      await delegatedStore.save({
        id: "hosted-strict-ready-eval-record",
        artifact: readyEval,
        source: "test:hosted-strict-proof"
      });
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore, {
        requiredAuthorization: `Bearer ${apiKey}`
      });
      const serverUrl = await listenTestServer(server);

      const proofStdout: string[] = [];
      const proofExit = await codeWorkerCommand([
        "proof",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        mailboxSessionId,
        "--save-proof-record",
        "--proof-record-id",
        "hosted-strict-proof-record",
        "--prototype-readiness-out",
        prototypeReadinessPath,
        "--bench-dashboard",
        benchmarkDashboardPath,
        "--benchmark-top5-priority-plan",
        benchmarkTop5PriorityPlanPath,
        "--benchmark-top5-priority-run-next-receipt",
        benchmarkTop5PriorityRunNextReceiptPath,
        "--benchmark-score-ladder-run-chain-receipt",
        benchmarkScoreLadderRunChainReceiptPath,
        "--benchmark-score-ladder-cycle-run-receipt",
        benchmarkScoreLadderCycleRunReceiptPath,
        "--benchmark-score-loop-run-next-receipt",
        benchmarkScoreLoopRunNextReceiptPath,
        "--benchmark-score-loop-run-chain-receipt",
        benchmarkScoreLoopRunChainReceiptPath,
        "--benchmark-score-loop-repair-chain-receipt",
        benchmarkScoreLoopRepairChainReceiptPath,
        "--benchmark-score-loop-repair-cycle-run-receipt",
        benchmarkScoreLoopRepairCycleRunReceiptPath,
        "--benchmark-score-loop-repair-cycle-compare-receipt",
        benchmarkScoreLoopRepairCycleCompareReceiptPath,
        "--benchmark-score-loop-cycle-run-receipt",
        benchmarkScoreLoopCycleRunReceiptPath,
        "--speech-provider",
        "audio-compatible",
        "--speech-base-url",
        "http://127.0.0.1:9088",
        "--speech-api-key-env",
        "OMEGA_TEST_SPEECH_API_KEY",
        "--require-no-ui-prototype-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey, OMEGA_TEST_SPEECH_API_KEY: "test-speech-key" },
        stdout: { write: (chunk: string) => { proofStdout.push(chunk); return true; } }
      });

      expect(proofExit).toBe(1);
      const proofResponse = JSON.parse(proofStdout.join("")) as any;
      expect(proofResponse.proof).toMatchObject({
        status: "blocked",
        passed: false,
        readinessStatus: "ready",
        latestSession: expect.objectContaining({ id: readySessionRecord.id, status: "ready" })
      });
      expect(proofResponse.prototypeReadiness).toMatchObject({
        status: "blocked",
        ready: false
      });
      const next = proofResponse.prototypeReadiness.next;
      expect(next.codeWorkerProofCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-run-next-receipt ${benchmarkTop5PriorityRunNextReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-ladder-run-chain-receipt ${benchmarkScoreLadderRunChainReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-ladder-cycle-run-receipt ${benchmarkScoreLadderCycleRunReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-run-chain-receipt ${benchmarkScoreLoopRunChainReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${benchmarkScoreLoopRepairChainReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${benchmarkScoreLoopRepairCycleRunReceiptPath}`);
      expect(next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${benchmarkScoreLoopRepairCycleCompareReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-plan ${benchmarkTop5PriorityPlanPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-run-next-receipt ${benchmarkTop5PriorityRunNextReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-ladder-run-chain-receipt ${benchmarkScoreLadderRunChainReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-ladder-cycle-run-receipt ${benchmarkScoreLadderCycleRunReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-run-chain-receipt ${benchmarkScoreLoopRunChainReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${benchmarkScoreLoopRepairChainReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${benchmarkScoreLoopRepairCycleRunReceiptPath}`);
      expect(next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${benchmarkScoreLoopRepairCycleCompareReceiptPath}`);
      expect(next.replSessionCommand).toContain(`--server ${serverUrl}`);
      expect(next.replSessionCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(next.replSessionCommand).not.toContain(apiKey);
      for (const command of [
        next.agentOrchestrationReceiptCommand,
        next.dispatchRunEvalCommand,
        next.workerSupervisorPoolEvalCommand,
        next.workerRecoveryPlanCommand,
        next.workerRecoveryExecutionCommand
      ]) {
        expect(command).toContain(`--server ${serverUrl}`);
        expect(command).toContain(`--server-api-key-env ${apiKeyEnv}`);
        expect(command).not.toContain(apiKey);
      }

      const replStdin = new PassThrough();
      const replStdout: string[] = [];
      const replRun = codeWorkerCommand([
        "repl",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--mailbox-session-id",
        mailboxSessionId,
        "--repl-out",
        path.join(tmp, ".omega", "code-worker-repl-session.json"),
        "--save-repl-record",
        "--repl-record-id",
        "no-ui-code-worker-repl-session",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: { [apiKeyEnv]: apiKey },
        stdin: replStdin as unknown as NonNullable<CodeWorkerCommandIo["stdin"]>,
        stdout: { write: (chunk: string) => { replStdout.push(chunk); return true; } }
      });
      replStdin.write("/status\n");
      replStdin.write("/proof\n");
      replStdin.write("/exit\n");
      replStdin.end();
      await expect(replRun).resolves.toBe(0);

      const finalProofStdout: string[] = [];
      const finalProofExit = await codeWorkerCommand(
        argsFromOmegaCommand(next.codeWorkerProofCommand, "code-worker"),
        {
          cwd: tmp,
          env: { [apiKeyEnv]: apiKey, OMEGA_TEST_SPEECH_API_KEY: "test-speech-key" },
          stdout: { write: (chunk: string) => { finalProofStdout.push(chunk); return true; } }
        }
      );
      expect(finalProofExit).toBe(1);
      expect(JSON.parse(finalProofStdout.join("")).proof).toMatchObject({
        status: "passed",
        passed: true,
        latestReplSession: expect.objectContaining({ id: "no-ui-code-worker-repl-session" })
      });

      await withProcessEnv({ [apiKeyEnv]: apiKey }, async () => {
        const orchestration = await runRuntimeSessionCli(
          argsFromOmegaCommand(
            next.agentOrchestrationReceiptCommand.replace("<sessionId>", "hosted-strict-runtime-session"),
            "runtime-session"
          )
        );
        expect(orchestration.receipt).toMatchObject({
          protocol: "omega-agent-orchestration-receipt/v0",
          status: "ready"
        });

        const dispatchRun = await runDelegatedWorkCli(
          argsFromOmegaCommand(
            next.dispatchRunEvalCommand.replace("<dispatchRunRecordId>", "hosted-strict-dispatch-run-record"),
            "delegated-work"
          )
        );
        expect(dispatchRun.record.artifact).toMatchObject({
          protocol: "omega-delegated-work-dispatch-run-eval/v0",
          status: "passed"
        });

        const workerPool = await runDelegatedWorkCli(
          argsFromOmegaCommand(
            next.workerSupervisorPoolEvalCommand.replace("<workerPoolRecordId>", "hosted-strict-worker-pool-record"),
            "delegated-work"
          )
        );
        expect(workerPool.record.artifact).toMatchObject({
          protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
          status: "passed"
        });
      });

      const recoveryPlan = await runWorkersRecoveryCli(
        argsFromOmegaCommand(next.workerRecoveryPlanCommand, "workers"),
        { [apiKeyEnv]: apiKey }
      );
      expect(recoveryPlan.plan).toMatchObject({
        protocol: "omega-worker-recovery-plan/v0"
      });
      expect(recoveryPlan.plan.redeliver).toContain("hosted-strict-stale-delivery");

      const recoveryExecution = await runWorkersRecoveryCli(
        argsFromOmegaCommand(next.workerRecoveryExecutionCommand, "workers"),
        { [apiKeyEnv]: apiKey }
      );
      expect(recoveryExecution.execution).toMatchObject({
        protocol: "omega-worker-recovery-execution/v0",
        counts: expect.objectContaining({
          missing: 0,
          needsInput: 0,
          terminal: 0
        })
      });
      expect(recoveryExecution.execution.counts.redelivered).toBeGreaterThanOrEqual(1);
      expect(recoveryExecution.releaseEvidence.passed).toBe(true);

      const speechConformance = await runSpeechProviderCli(
        argsFromOmegaCommand(next.speechProviderConformanceCommand, "speech-provider"),
        { OMEGA_TEST_SPEECH_API_KEY: "test-speech-key" }
      );
      expect(speechConformance.report).toMatchObject({
        protocol: "omega-serve-speech-provider-conformance/v0",
        providerId: "omega-speech",
        ready: true
      });

      const finalReadiness = await runPrototypeCli(
        argsFromOmegaCommand(next.prototypeReadinessCommand, "prototype"),
        tmp
      );
      expect(finalReadiness.readiness).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        metadata: expect.objectContaining({
          requireBenchmarkLeaderboardReady: true
        })
      });
      expect(finalReadiness.summary.benchmark.scoring).toMatchObject({
        leaderboardTargetReady: true,
        bridgeExecutedCommandComplete: true
      });
      expect(finalReadiness.summary.benchmark.bridgeVerification.retryPolicy).toMatchObject({
        trials: 0,
        planCount: 0,
        retriesUsed: 0,
        exhausted: 0,
        integrityBlocked: 0,
        zeroBudgetBlocked: 0,
        failClosed: 0
      });
      expect(finalReadiness.readiness.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "benchmark_readiness", status: "passed", required: true }),
        expect.objectContaining({ id: "agent_orchestration_receipt", status: "passed", required: true }),
        expect.objectContaining({ id: "delegated_work_dispatch_run_eval", status: "passed", required: true }),
        expect.objectContaining({ id: "delegated_worker_supervisor_pool_eval", status: "passed", required: true }),
        expect.objectContaining({ id: "benchmark_score_loop_run_next_receipt", status: "passed", required: true }),
        expect.objectContaining({ id: "benchmark_score_loop_run_chain_receipt", status: "passed", required: true }),
        expect.objectContaining({ id: "speech_provider_conformance", status: "passed", required: true }),
        expect.objectContaining({ id: "code_worker_repl_session", status: "passed", required: true }),
        expect.objectContaining({ id: "worker_recovery_execution", status: "passed", required: true })
      ]));
      expect(JSON.parse(await readFile(path.join(tmp, ".omega", "agent-orchestration.receipt.json"), "utf8"))).toMatchObject({
        protocol: "omega-agent-orchestration-receipt/v0",
        status: "ready"
      });
      expect(JSON.parse(await readFile(path.join(tmp, ".omega", "dispatch-run.eval.json"), "utf8"))).toMatchObject({
        protocol: "omega-delegated-work-dispatch-run-eval/v0",
        status: "passed"
      });
      expect(JSON.parse(await readFile(path.join(tmp, ".omega", "worker-pool.eval.json"), "utf8"))).toMatchObject({
        protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
        status: "passed"
      });
      expect(JSON.parse(await readFile(path.join(tmp, ".omega", "worker-recovery-execution.json"), "utf8"))).toMatchObject({
        protocol: "omega-worker-recovery-execution/v0",
        counts: expect.objectContaining({
          missing: 0,
          needsInput: 0,
          terminal: 0
        })
      });
      expect(JSON.stringify(finalReadiness)).not.toContain(apiKey);
    } finally {
      await closeTestServer(server);
      await rm(tmp, { recursive: true, force: true });
    }
    // This hosted strict no-UI proof spins a real server + multi-step proof aggregation; it legitimately runs
    // ~7-8s, exceeding the 5s default on a loaded box. An explicit timeout makes it robust without masking (it
    // still fully executes and asserts).
  }, 30_000);

  it("runs a hosted native code-worker daemon as a bounded mailbox watch process", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-daemon-"));
    const server = createServer();
    try {
      const mailboxStore = new FileAgentMailboxStore(path.join(tmp, "agent-mailboxes.json"));
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(path.join(tmp, "delegated-work.json"));
      await mailboxStore.saveSession({
        id: "hosted-code-worker-daemon-session",
        objective: "Keep a hosted native code-worker daemon online until the inbox is quiet.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore);
      const serverUrl = await listenTestServer(server);
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "daemon",
        "hosted-code-worker-daemon-session",
        "--server",
        serverUrl,
        "--poll-ms",
        "0",
        "--max-deliveries",
        "1",
        "--max-idle-polls",
        "1",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action: "code-worker.daemon",
        daemon: true,
        claimed: false,
        processed: 0,
        stoppedReason: "max_idle_polls",
        serverUrl,
        sessionId: "hosted-code-worker-daemon-session",
        toId: "omega-code-worker",
        runs: []
      });
      expect(JSON.parse(stdout.join(""))).not.toHaveProperty("mailboxStorePath");
      await expect(delegatedStore.list()).resolves.toHaveLength(0);
    } finally {
      await closeTestServer(server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("applies hosted worker recovery before a daemon drains redelivered code-worker work", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-hosted-daemon-recovery-"));
    const server = createServer();
    try {
      const mailboxStore = new FileAgentMailboxStore(path.join(tmp, "agent-mailboxes.json"));
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(path.join(tmp, "delegated-work.json"));
      await mailboxStore.saveSession({
        id: "hosted-code-worker-recovery-session",
        objective: "Recover a stale hosted code-worker delivery before draining the inbox.",
        createdAt: "2026-06-04T00:00:00.000Z",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "hosted-code-worker-stale-delivery",
        sessionId: "hosted-code-worker-recovery-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "recover and write daemon evidence",
          timestamp: "2026-06-04T00:00:01.000Z"
        },
        requiresAck: true
      });
      await mailboxStore.claimNextDelivery(
        {
          sessionId: "hosted-code-worker-recovery-session",
          toId: "omega-code-worker",
          availableOnly: true,
          now: "2026-06-04T00:00:02.000Z"
        },
        { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
        { leaseMs: 3_600_000, now: "2026-06-04T00:00:02.000Z" }
      );
      await mailboxStore.appendDelivery({
        id: "hosted-code-worker-stale-progress",
        sessionId: "hosted-code-worker-recovery-session",
        message: {
          from: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          to: { id: "agent:main", kind: "agent", agentId: "main" },
          intent: "status",
          content: "In-flight progress before daemon crash.",
          timestamp: "2026-06-04T00:00:02.500Z"
        },
        requiresAck: true
      });
      const interactiveSession = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(
        await mailboxStore.snapshot("hosted-code-worker-recovery-session"),
        {
          receiptId: "hosted-code-worker-recovery-interactive-session",
          capturedAt: "2026-06-04T00:00:03.000Z"
        }
      );
      await delegatedStore.save({
        id: "hosted-code-worker-recovery-session-record",
        artifact: interactiveSession,
        source: "test:hosted-code-worker-recovery"
      });
      attachHostedMailboxTestRoutes(server, mailboxStore, delegatedStore);
      const serverUrl = await listenTestServer(server);
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "daemon",
        "hosted-code-worker-recovery-session",
        "--server",
        serverUrl,
        "--sandbox-root",
        tmp,
        "--recovery-preflight",
        "--apply-recovery",
        "--recovery-stale-after-ms",
        "1",
        "--recovery-at",
        "2026-06-04T01:00:00.000Z",
        "--recovery-now",
        "2026-06-04T01:00:01.000Z",
        "--save-recovery-record",
        "--recovery-record-id",
        "hosted-code-worker-recovery-execution-record",
        "--poll-ms",
        "0",
        "--max-deliveries",
        "1",
        "--max-idle-polls",
        "1",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action: "code-worker.daemon",
        daemon: true,
        claimed: true,
        processed: 1,
        recoveryPreflight: {
          status: "applied",
          source: "interactive_worker_sessions",
          interactiveSessionRecordIds: ["hosted-code-worker-recovery-session-record"],
          execution: {
            protocol: "omega-worker-recovery-execution/v0",
            planId: expect.any(String),
            counts: expect.objectContaining({
              restarted: 1,
              redelivered: 2,
              alreadyRedelivered: 0,
              transitionsApplied: 1
            })
          },
          executionRecord: expect.objectContaining({
            id: "hosted-code-worker-recovery-execution-record",
            kind: "worker_recovery_execution"
          }),
          releaseEvidence: expect.objectContaining({
            kind: "delegated_work_artifact",
            passed: true
          })
        },
        run: expect.objectContaining({
          protocol: "omega-code-worker-chat-run/v0"
        })
      });
      const redeliveryId = recoveryRedeliveryId(
        response.recoveryPreflight.recoveryPlan.fingerprint,
        "hosted-code-worker-stale-delivery"
      );
      expect(response.claimedDelivery.id).toBe(redeliveryId);
      expect(response.acknowledgedDelivery).toMatchObject({
        id: redeliveryId,
        status: "acknowledged",
        acknowledgement: expect.objectContaining({ status: "handled" })
      });
      await expect(delegatedStore.get("hosted-code-worker-recovery-execution-record")).resolves.toMatchObject({
        kind: "worker_recovery_execution",
        status: "applied"
      });
      expect(await readFile(path.join(tmp, "omega-answer.txt"), "utf8")).toContain("recover and write daemon evidence");
    } finally {
      await closeTestServer(server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("drains a bounded batch of native code-worker mailbox deliveries", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-batch-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-batch-session",
        objective: "Assign a bounded batch to the native code worker.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      for (const [index, content] of ["write first mailbox-run evidence", "write second mailbox-run evidence"].entries()) {
        await mailboxStore.appendDelivery({
          id: `native-code-worker-delivery-${index + 1}`,
          sessionId: "native-code-worker-batch-session",
          message: {
            from: { id: "agent:main", kind: "agent", agentId: "main" },
            to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
            intent: "delegation",
            content,
            timestamp: "2026-06-03T00:00:00.000Z"
          }
        });
      }
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-batch-session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        tmp,
        "--store",
        delegatedStorePath,
        "--max-deliveries",
        "2",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action: "code-worker.mailbox-run",
        claimed: true,
        processed: 2,
        stoppedReason: "max_deliveries",
        runs: [
          expect.objectContaining({
            claimedDelivery: expect.objectContaining({ id: "native-code-worker-delivery-1" }),
            acknowledgedDelivery: expect.objectContaining({
              id: "native-code-worker-delivery-1",
              status: "acknowledged"
            }),
            run: expect.objectContaining({ protocol: "omega-code-worker-chat-run/v0" })
          }),
          expect.objectContaining({
            claimedDelivery: expect.objectContaining({ id: "native-code-worker-delivery-2" }),
            acknowledgedDelivery: expect.objectContaining({
              id: "native-code-worker-delivery-2",
              status: "acknowledged"
            }),
            run: expect.objectContaining({ protocol: "omega-code-worker-chat-run/v0" })
          })
        ]
      });
      const delegatedRecords = await new FileOmegaDelegatedWorkArtifactStore(delegatedStorePath).list({ kind: "delegated_work_session" });
      expect(delegatedRecords).toHaveLength(2);
      expect(delegatedRecords.map((record) => (record.artifact as any).evidenceRefs as string[]).flat()).toEqual(expect.arrayContaining([
        "omega://agent-mailbox-deliveries/native-code-worker-delivery-1",
        "omega://agent-mailbox-deliveries/native-code-worker-delivery-2"
      ]));
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("native-code-worker-batch-session");
      expect(snapshot.summary.acknowledgedCount).toBe(6);
      expect(snapshot.deliveries.filter((delivery) => delivery.id.startsWith("native-code-worker-delivery-")).map((delivery) => delivery.status)).toEqual([
        "acknowledged",
        "acknowledged"
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("drains queued native code-worker mailbox deliveries in watch mode until idle", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-watch-drain-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-watch-drain-session",
        objective: "Drain queued work until the inbox is quiet.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      for (const [index, content] of ["watch task one", "watch task two"].entries()) {
        await mailboxStore.appendDelivery({
          id: `native-code-worker-watch-delivery-${index + 1}`,
          sessionId: "native-code-worker-watch-drain-session",
          message: {
            from: { id: "agent:main", kind: "agent", agentId: "main" },
            to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
            intent: "delegation",
            content,
            timestamp: "2026-06-03T00:00:00.000Z"
          }
        });
      }
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-watch-drain-session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        tmp,
        "--watch",
        "--poll-ms",
        "0",
        "--max-idle-polls",
        "1",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        claimed: true,
        processed: 2,
        stoppedReason: "max_idle_polls"
      });
      expect(response.runs).toHaveLength(2);
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("native-code-worker-watch-drain-session");
      expect(snapshot.deliveries.filter((delivery) => delivery.id.startsWith("native-code-worker-watch-delivery-")).map((delivery) => delivery.status)).toEqual([
        "acknowledged",
        "acknowledged"
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stops a quiet native code-worker mailbox watch loop after bounded idle polls", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-watch-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-watch-session",
        objective: "Keep a bounded worker online for new code-worker deliveries.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-watch-session",
        "--mailbox-store",
        mailboxStorePath,
        "--watch",
        "--poll-ms",
        "0",
        "--max-idle-polls",
        "1",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action: "code-worker.mailbox-run",
        claimed: false,
        processed: 0,
        stoppedReason: "max_idle_polls",
        sessionId: "native-code-worker-watch-session",
        toId: "omega-code-worker",
        runs: []
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects fixed single-run output ids for native code-worker batch or watch runs", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-fixed-id-"));
    try {
      await expect(codeWorkerCommand([
        "mailbox-run",
        "fixed-id-session",
        "--mailbox-store",
        path.join(tmp, "agent-mailboxes.json"),
        "--max-deliveries",
        "2",
        "--record-id",
        "fixed-record",
        "--json"
      ], {
        cwd: tmp,
        env: {},
        stdout: { write: () => true }
      })).rejects.toThrow("--record-id is single-run output identity");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("acknowledges a claimed native code-worker mailbox delivery as failed when the child run fails", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-failed-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-failed-session",
        objective: "Fail gracefully after a delivery is claimed.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-failed-delivery",
        sessionId: "native-code-worker-failed-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "this child run will fail",
          timestamp: "2026-06-03T00:00:00.000Z"
        }
      });
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-failed-session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        tmp,
        "--json"
      ], {
        provider: new FailingProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        claimed: true,
        processed: 1,
        run: expect.objectContaining({
          protocol: "omega-code-worker-mailbox-run-child/v0",
          status: "failed",
          error: "model unavailable for test"
        }),
        acknowledgedDelivery: expect.objectContaining({
          id: "native-code-worker-failed-delivery",
          status: "failed",
          acknowledgement: expect.objectContaining({
            status: "failed",
            summary: expect.stringContaining("model unavailable for test")
          })
        })
      });
      const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot("native-code-worker-failed-session");
      expect(snapshot.summary.failedCount).toBe(1);
      expect(snapshot.summary.claimedCount).toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("can include bounded mailbox transcript context in a native code-worker mailbox run", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-context-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "native-code-worker-context-session",
        objective: "Use mailbox context for a terminal assistant turn.",
        participants: [
          { endpoint: { id: "agent:main", kind: "agent", agentId: "main" }, role: "main", required: true },
          { endpoint: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" }, role: "worker", required: true }
        ]
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-context-prior",
        sessionId: "native-code-worker-context-session",
        status: "acknowledged",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "Earlier decision: preserve the mailbox protocol context.",
          timestamp: "2026-06-03T00:00:00.000Z"
        },
        acknowledgement: {
          status: "handled",
          by: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          at: "2026-06-03T00:00:01.000Z"
        }
      });
      await mailboxStore.appendDelivery({
        id: "native-code-worker-context-current",
        sessionId: "native-code-worker-context-session",
        message: {
          from: { id: "agent:main", kind: "agent", agentId: "main" },
          to: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
          intent: "delegation",
          content: "Continue the implementation from the current turn.",
          timestamp: "2026-06-03T00:00:02.000Z"
        }
      });
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "mailbox-run",
        "native-code-worker-context-session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        tmp,
        "--include-mailbox-context",
        "--context-deliveries",
        "4",
        "--json"
      ], {
        provider: new PromptEchoProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.run.taskPreview).toContain("Recent mailbox context:");
      expect(response.run.taskPreview).toContain("Earlier decision: preserve the mailbox protocol context.");
      expect(response.run.taskPreview).toContain("Current mailbox delivery native-code-worker-context-current:");
      expect(response.run.taskPreview).toContain("Continue the implementation from the current turn.");
      expect(response.acknowledgedDelivery).toMatchObject({
        id: "native-code-worker-context-current",
        status: "acknowledged"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("captures the code-worker patch and threads its ledger ref into delegated work", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-patch-chat-"));
    try {
      await initGitRepoForTest(tmp);
      await writeFile(path.join(tmp, "seed.ts"), "export const seed = 1;\n", "utf8");
      await runGitInTest(tmp, ["add", "-A"]);
      await runGitInTest(tmp, ["commit", "-q", "-m", "base"]);

      const storePath = path.join(tmp, "delegated-work.json");
      const patchOut = path.join(tmp, ".omega", "code-worker-patch.json");
      const stdout: string[] = [];

      const exitCode = await codeWorkerCommand([
        "chat",
        "--task",
        "write the patch-backed Omega prototype artifact",
        "--sandbox-root",
        tmp,
        "--capture-patch",
        "--patch-out",
        patchOut,
        "--store",
        storePath,
        "--record-id",
        "code-worker-chat-session-record",
        "--patch-record-id",
        "code-worker-chat-patch-record",
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.patchCapture).toMatchObject({
        protocol: "omega-worker-patch-capture/v0",
        method: "git-working-tree",
        status: "captured",
        sessionId: expect.stringContaining("delegated-code-worker-")
      });
      expect(response.patchCapture.files.some((file: { path: string }) => file.path === "omega-answer.txt")).toBe(true);
      expect(response.patchCaptureRecord).toMatchObject({
        id: "code-worker-chat-patch-record",
        kind: "worker_patch_capture",
        tags: expect.arrayContaining(["worker-patch-capture", "code-worker"])
      });
      const patchRecordRef = "omega://delegated-work-artifact-records/code-worker-chat-patch-record";
      expect(response.delegatedWorkRecord).toMatchObject({
        id: "code-worker-chat-session-record",
        kind: "delegated_work_session",
        artifact: expect.objectContaining({
          patchRefs: expect.arrayContaining([patchRecordRef]),
          evidenceRefs: expect.arrayContaining([patchRecordRef])
        })
      });
      expect(JSON.parse(await readFile(patchOut, "utf8"))).toMatchObject({
        protocol: "omega-worker-patch-capture/v0",
        status: "captured"
      });
      await expect(new FileOmegaDelegatedWorkArtifactStore(storePath).list({ kind: "worker_patch_capture" })).resolves.toEqual([
        expect.objectContaining({
          id: "code-worker-chat-patch-record",
          kind: "worker_patch_capture"
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches a terminal worker profile to the code-worker run evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-profile-chat-"));
    try {
      const profilePath = path.join(tmp, "terminal-profile.json");
      const profile = createOmegaTerminalWorkerProfile({
        profileId: "terminal-worker-profile:test-chat",
        runtimeId: "worker-runtime:test-chat",
        adapterId: "worker-adapter:test-chat",
        command: "omega-code-worker",
        args: ["chat"],
        taskDelivery: "stdin"
      });
      await writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
      const stdout: string[] = [];

      await codeWorkerCommand([
        "chat",
        "--task",
        "write profile-backed evidence",
        "--sandbox-root",
        tmp,
        "--profile",
        profilePath,
        "--json"
      ], {
        provider: new CodeWorkerToolProvider(),
        cwd: tmp,
        env: {},
        stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
      });

      const response = JSON.parse(stdout.join("")) as any;
      expect(response).not.toHaveProperty("delegatedWorkRecord");
      expect(response).toMatchObject({
        terminalWorkerProfile: {
          profileId: "terminal-worker-profile:test-chat",
          runtimeId: "worker-runtime:test-chat",
          adapterId: "worker-adapter:test-chat"
        },
        runtimeContract: {
          runtimeId: "worker-runtime:test-chat"
        },
        adapterManifest: {
          adapterId: "worker-adapter:test-chat"
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function createReadyCodeWorkerContinuityEvidence(tmp: string, task: string, createdAt: string): Promise<void> {
  const continueStdout: string[] = [];
  const continueExit = await codeWorkerCommand([
    "continue",
    "--task",
    task,
    "--sandbox-root",
    tmp,
    "--created-at",
    createdAt,
    "--json"
  ], {
    provider: new PromptEchoProvider(),
    cwd: tmp,
    env: {},
    stdout: { write: (chunk: string) => { continueStdout.push(chunk); return true; } }
  });
  expect(continueExit).toBe(0);

  const evalStdout: string[] = [];
  const evalExit = await codeWorkerCommand([
    "eval",
    "latest",
    "--sandbox-root",
    tmp,
    "--minimum-score",
    "0.5",
    "--check",
    "--json"
  ], {
    cwd: tmp,
    env: {},
    stdout: { write: (chunk: string) => { evalStdout.push(chunk); return true; } }
  });
  expect(evalExit).toBe(0);
}

async function saveReadyCodeWorkerPatchIntegrationArtifacts(
  tmp: string,
  storePath: string,
  sessionId = "omega-code-worker-continuity"
): Promise<{
  readonly patchRef: string;
  readonly policyRef: string;
  readonly reviewRef: string;
  readonly mergeRef: string;
  readonly restRef: string;
  readonly patchReleaseGateRef: string;
}> {
  const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
  const patch = createOmegaWorkerPatchCaptureFromGit({
    captureId: "code-worker-strict-patch",
    createdAt: "2026-06-04T00:41:00.000Z",
    method: "git-working-tree",
    workspaceRef: `file:${tmp}`,
    baseRef: "base",
    headRef: "head",
    sessionId,
    statusPorcelain: " M omega-answer.txt\n",
    numstat: "1\t0\tomega-answer.txt\n",
    diffText: [
      "diff --git a/omega-answer.txt b/omega-answer.txt",
      "index 0000000..1111111 100644",
      "--- a/omega-answer.txt",
      "+++ b/omega-answer.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after"
    ].join("\n")
  });
  const patchRecord = await store.save({
    id: "code-worker-strict-patch-record",
    artifact: patch,
    source: "test:code-worker-proof",
    tags: ["code-worker", "worker-patch-capture"]
  });
  const patchRef = `omega://delegated-work-artifact-records/${patchRecord.id}`;

  const policy = evaluateOmegaWorkerPatchPolicy(patch, {
    evalId: "code-worker-strict-patch-policy",
    evaluatedAt: "2026-06-04T00:42:00.000Z",
    evidenceRefs: [patchRef],
    metadata: {
      sessionId,
      patchRecordId: patchRecord.id
    }
  });
  const policyRecord = await store.save({
    id: "code-worker-strict-patch-policy-record",
    artifact: policy,
    source: "test:code-worker-proof",
    tags: ["code-worker", "patch-policy"]
  });
  expect(policyRecord.status).toBe("passed");
  const policyRef = `omega://delegated-work-artifact-records/${policyRecord.id}`;

  const session = createDelegatedWorkSession({
    sessionId,
    createdAt: "2026-06-04T00:40:00.000Z",
    updatedAt: "2026-06-04T00:43:00.000Z",
    status: "succeeded",
    objective: "Produce a reviewed code-worker patch integration proof.",
    worker: { id: "agent:omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
    integrator: { id: "agent:main", kind: "agent", agentId: "main" },
    reviewer: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
    patchRefs: [patchRef],
    artifactRefs: [patchRef],
    evidenceRefs: [patchRef, policyRef]
  });
  const review = createOmegaCodeReviewReceipt({
    receiptId: "code-worker-strict-review",
    reviewedAt: "2026-06-04T00:44:00.000Z",
    session,
    status: "approved",
    commands: [{ cmd: "pnpm --filter @omega/cli exec vitest run src/code-worker-command.test.ts", exitCode: 0, artifactRefs: [policyRef] }],
    evidenceRefs: [patchRef, policyRef],
    summary: "Strict code-worker patch evidence reviewed and approved."
  });
  const reviewRecord = await store.save({
    id: "code-worker-strict-review-record",
    artifact: review,
    source: "test:code-worker-proof",
    tags: ["code-worker", "code-review"]
  });
  const reviewRef = `omega://delegated-work-artifact-records/${reviewRecord.id}`;

  const merge = createOmegaMergeReconciliationReceipt({
    receiptId: "code-worker-strict-merge",
    reconciledAt: "2026-06-04T00:45:00.000Z",
    integrator: { id: "agent:main", kind: "agent", agentId: "main" },
    sessions: [session],
    reviews: [review],
    commands: [{ cmd: "git merge --ff-only worker/code-worker-strict", exitCode: 0, artifactRefs: [reviewRef] }],
    evidenceRefs: [patchRef, policyRef, reviewRef],
    summary: "Strict code-worker patch evidence merged."
  });
  const mergeRecord = await store.save({
    id: "code-worker-strict-merge-record",
    artifact: merge,
    source: "test:code-worker-proof",
    tags: ["code-worker", "merge"]
  });
  const mergeRef = `omega://delegated-work-artifact-records/${mergeRecord.id}`;

  const rest = createOmegaRestCycleConsolidation({
    receiptId: "code-worker-strict-rest",
    consolidatedAt: "2026-06-04T00:46:00.000Z",
    status: "ready",
    sessions: [session],
    reviews: [review],
    merges: [merge],
    learningArtifactRefs: [patchRef],
    contextPackRefs: [policyRef],
    evidenceRefs: [patchRef, policyRef, reviewRef, mergeRef],
    summary: "Strict code-worker patch evidence consolidated into rest-cycle learning."
  });
  const restRecord = await store.save({
    id: "code-worker-strict-rest-record",
    artifact: rest,
    source: "test:code-worker-proof",
    tags: ["code-worker", "rest-cycle"]
  });
  const restRef = `omega://delegated-work-artifact-records/${restRecord.id}`;

  let releaseGate = openCodeWorkerPatchReleaseGate({
    patch,
    policy: {
      reviewRequired: true,
      mergeRequired: true,
      restCycleRequired: true
    },
    evidenceRefs: [patchRef],
    metadata: {
      patchRecordId: patchRecord.id,
      patchRecordRef: patchRef
    }
  });
  releaseGate = enqueueCodeWorkerPatchReview(releaseGate, {
    at: review.reviewedAt,
    evidenceRefs: [reviewRef]
  });
  releaseGate = recordCodeWorkerPatchReviewOutcome(releaseGate, {
    at: review.reviewedAt,
    approved: true,
    receiptRef: reviewRef,
    evidenceRefs: [reviewRef]
  });
  releaseGate = enqueueCodeWorkerPatchMerge(releaseGate, {
    at: merge.reconciledAt,
    evidenceRefs: [mergeRef]
  });
  releaseGate = recordCodeWorkerPatchMerge(releaseGate, {
    at: merge.reconciledAt,
    receiptRef: mergeRef,
    evidenceRefs: [mergeRef]
  });
  releaseGate = recordCodeWorkerPatchConsolidation(releaseGate, {
    at: rest.consolidatedAt,
    receiptRef: restRef,
    evidenceRefs: [restRef]
  });
  const releaseGateRecord = await store.save({
    id: "code-worker-strict-patch-release-gate-record",
    artifact: releaseGate,
    source: "test:code-worker-proof",
    tags: ["code-worker", "patch-release-gate"]
  });

  return {
    patchRef,
    policyRef,
    reviewRef,
    mergeRef,
    restRef,
    patchReleaseGateRef: `omega://delegated-work-artifact-records/${releaseGateRecord.id}`
  };
}

function attachHostedMailboxTestRoutes(
  server: Server,
  mailboxStore: FileAgentMailboxStore,
  delegatedStore: FileOmegaDelegatedWorkArtifactStore,
  options: { readonly requiredAuthorization?: string } = {}
): void {
  const recoverySessions = new InMemoryOmegaWorkerRecoverySessionStore();
  server.on("request", async (request, response) => {
    try {
      if (options.requiredAuthorization !== undefined && request.headers.authorization !== options.requiredAuthorization) {
        sendTestJson(response, 401, { error: "unauthorized" });
        return;
      }
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const requestPath = url.pathname;
      const method = request.method ?? "GET";

      const runtimeSessionOrchestrationReceiptMatch = requestPath.match(/^\/runtime-sessions\/([^/]+)\/orchestration-receipt$/);
      if (method === "POST" && runtimeSessionOrchestrationReceiptMatch) {
        const sessionId = decodeURIComponent(runtimeSessionOrchestrationReceiptMatch[1]!);
        const body = await readTestRequestJson(request);
        const plan = isPlainObject(body.plan)
          ? body.plan
          : {
              protocol: "omega-agent-orchestration-plan/v0",
              planId: `hosted-orchestration-plan-${sessionId}`
            };
        const receipt = {
          ...readyAgentOrchestrationReceipt("hosted-strict-orchestration-receipt"),
          planId: typeof plan.planId === "string" ? plan.planId : "hosted-orchestration-plan",
          traceId: `omega://runtime-sessions/${sessionId}`
        };
        sendTestJson(response, 200, { plan, receipt });
        return;
      }

      if (method === "POST" && requestPath === "/workers/recovery-plan") {
        const body = await readTestRequestJson(request);
        const interactiveSessions = Array.isArray(body.interactiveSessions) ? body.interactiveSessions : [];
        const plan = createOmegaWorkerRecoveryPlanFromSessions(interactiveSessions as any, {
          ...(typeof body.at === "string" ? { at: body.at } : {}),
          ...(typeof body.staleAfterMs === "number" ? { staleAfterMs: body.staleAfterMs } : {}),
          ...(typeof body.planId === "string" ? { planId: body.planId } : {}),
          ...(isPlainObject(body.metadata) ? { metadata: body.metadata as any } : {})
        });
        sendTestJson(response, 200, { recoveryPlan: plan, source: "interactive_worker_sessions" });
        return;
      }

      if (method === "POST" && requestPath === "/workers/apply-recovery") {
        const body = await readTestRequestJson(request);
        const plan = body.plan;
        if (!isPlainObject(plan)) {
          sendTestJson(response, 400, { error: "plan_required" });
          return;
        }
        const execution = await applyOmegaWorkerRecoveryPlan(plan as any, {
          mailbox: mailboxStore,
          sessions: recoverySessions,
          ...(typeof body.now === "string" ? { now: body.now } : {})
        });
        const recordId = typeof body.recordId === "string" ? body.recordId : undefined;
        const shouldSave = body.saveRecord === true || recordId !== undefined;
        const executionRecord = shouldSave
          ? await delegatedStore.save({
              ...(recordId !== undefined ? { id: recordId } : {}),
              artifact: execution,
              source: typeof body.recordSource === "string" ? body.recordSource : "test:workers-apply-recovery",
              tags: ["worker-recovery", "recovery-execution", execution.planId]
            })
          : undefined;
        sendTestJson(response, 200, {
          execution,
          ...(executionRecord !== undefined ? { executionRecord: omegaDelegatedWorkArtifactRecordToJson(executionRecord) } : {}),
          ...(executionRecord !== undefined ? { releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(executionRecord) } : {})
        });
        return;
      }

      const agentMailboxDeliveriesMatch = requestPath.match(/^\/agent-mailboxes\/([^/]+)\/deliveries$/);
      if (method === "POST" && agentMailboxDeliveriesMatch) {
        const sessionId = decodeURIComponent(agentMailboxDeliveriesMatch[1]!);
        const body = await readTestRequestJson(request);
        const delivery = await mailboxStore.appendDelivery({ ...body, sessionId } as any);
        sendTestJson(response, 201, { delivery: agentMailboxDeliveryToJson(delivery) });
        return;
      }

      const agentMailboxClaimMatch = requestPath.match(/^\/agent-mailboxes\/([^/]+)\/claim$/);
      if (method === "POST" && agentMailboxClaimMatch) {
        const sessionId = decodeURIComponent(agentMailboxClaimMatch[1]!);
        const body = await readTestRequestJson(request);
        const toId = typeof body.to === "string" ? body.to : typeof body.toId === "string" ? body.toId : undefined;
        if (toId === undefined) {
          sendTestJson(response, 400, { error: "agent_mailbox_claim_target_required" });
          return;
        }
        const now = typeof body.now === "string" ? body.now : undefined;
        const delivery = await mailboxStore.claimNextDelivery(
          {
            sessionId,
            toId,
            ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
            availableOnly: true,
            ...(now !== undefined ? { now } : {})
          },
          isPlainObject(body.claimer) ? body.claimer as any : { id: toId, kind: "agent", agentId: toId },
          {
            ...(typeof body.leaseMs === "number" ? { leaseMs: body.leaseMs } : {}),
            ...(now !== undefined ? { now } : {}),
            ...(isPlainObject(body.metadata) ? { metadata: body.metadata } : {})
          }
        );
        if (delivery === undefined) {
          sendTestJson(response, 200, { claimed: false, sessionId, toId });
          return;
        }
        sendTestJson(response, 200, { claimed: true, delivery: agentMailboxDeliveryToJson(delivery) });
        return;
      }

      const agentMailboxAckMatch = requestPath.match(/^\/agent-mailbox-deliveries\/([^/]+)\/ack$/);
      if (method === "POST" && agentMailboxAckMatch) {
        const deliveryId = decodeURIComponent(agentMailboxAckMatch[1]!);
        const body = await readTestRequestJson(request);
        const delivery = await mailboxStore.acknowledgeDelivery(deliveryId, body as any);
        sendTestJson(response, 200, { delivery: agentMailboxDeliveryToJson(delivery) });
        return;
      }

      if (method === "POST" && requestPath === "/agent-mailboxes") {
        const body = await readTestRequestJson(request);
        const session = await mailboxStore.saveSession(body as any);
        sendTestJson(response, 201, { agentMailbox: agentMailboxSessionToJson(session) });
        return;
      }

      const agentMailboxMatch = requestPath.match(/^\/agent-mailboxes\/([^/]+)$/);
      if (method === "GET" && agentMailboxMatch) {
        const sessionId = decodeURIComponent(agentMailboxMatch[1]!);
        const session = await mailboxStore.getSession(sessionId);
        if (session === undefined) {
          sendTestJson(response, 404, { error: "agent_mailbox_not_found", sessionId });
          return;
        }
        const snapshot = await mailboxStore.snapshot(sessionId);
        sendTestJson(response, 200, { snapshot: agentMailboxSnapshotToJson(snapshot) });
        return;
      }

      if (method === "GET" && requestPath === "/delegated-work-artifacts") {
        const tags = url.searchParams.getAll("tag");
        const records = await delegatedStore.list({
          ...(url.searchParams.get("kind") !== null ? { kind: url.searchParams.get("kind") as any } : {}),
          ...(url.searchParams.get("status") !== null ? { status: url.searchParams.get("status")! } : {}),
          ...(url.searchParams.get("source") !== null ? { source: url.searchParams.get("source")! } : {}),
          ...(url.searchParams.get("planId") !== null ? { planId: url.searchParams.get("planId")! } : {}),
          ...(url.searchParams.get("workItemId") !== null ? { workItemId: url.searchParams.get("workItemId")! } : {}),
          ...(url.searchParams.get("sessionId") !== null ? { sessionId: url.searchParams.get("sessionId")! } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          ...(url.searchParams.get("limit") !== null ? { limit: Number(url.searchParams.get("limit")) } : {})
        });
        sendTestJson(response, 200, {
          delegatedWorkArtifacts: records.map(omegaDelegatedWorkArtifactRecordToJson)
        });
        return;
      }

      const dispatchRunEvalMatch = requestPath.match(/^\/delegated-work-artifacts\/([^/]+)\/dispatch-run-eval$/);
      if (method === "POST" && dispatchRunEvalMatch) {
        const recordId = decodeURIComponent(dispatchRunEvalMatch[1]!);
        const body = await readTestRequestJson(request);
        const evaluation = {
          ...readyDispatchRunEval(typeof body.evalId === "string" ? body.evalId : "hosted-strict-dispatch-run-eval"),
          dispatchRunRecordId: recordId,
          dispatchRunRecordRef: `omega://delegated-work-artifact-records/${recordId}`
        };
        const record = await delegatedStore.save({
          ...(typeof body.evalRecordId === "string" ? { id: body.evalRecordId } : {}),
          artifact: evaluation,
          source: typeof body.source === "string" ? body.source : "test:hosted-dispatch-run-eval",
          tags: ["dispatch-run-eval", "manager-dispatch"]
        });
        sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
        return;
      }

      const workerPoolEvalMatch = requestPath.match(/^\/delegated-work-artifacts\/([^/]+)\/worker-pool-eval$/);
      if (method === "POST" && workerPoolEvalMatch) {
        const recordId = decodeURIComponent(workerPoolEvalMatch[1]!);
        const body = await readTestRequestJson(request);
        const evaluation = {
          ...readyWorkerSupervisorPoolEval(typeof body.evalId === "string" ? body.evalId : "hosted-strict-worker-pool-eval"),
          supervisorPoolRecordId: recordId,
          supervisorPoolRecordRef: `omega://delegated-work-artifact-records/${recordId}`
        };
        const record = await delegatedStore.save({
          ...(typeof body.evalRecordId === "string" ? { id: body.evalRecordId } : {}),
          artifact: evaluation,
          source: typeof body.source === "string" ? body.source : "test:hosted-worker-pool-eval",
          tags: ["worker-pool-eval", "worker-supervisor-pool", "manager-dispatch"]
        });
        sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
        return;
      }

      const delegatedWorkArtifactMatch = requestPath.match(/^\/delegated-work-artifacts\/([^/]+)$/);
      if (method === "GET" && delegatedWorkArtifactMatch) {
        const recordId = decodeURIComponent(delegatedWorkArtifactMatch[1]!);
        const record = await delegatedStore.get(recordId);
        if (record === undefined) {
          sendTestJson(response, 404, { error: "delegated_work_artifact_not_found", recordId });
          return;
        }
        sendTestJson(response, 200, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
        return;
      }

      if (method === "POST" && requestPath === "/delegated-work-artifacts") {
        const body = await readTestRequestJson(request);
        const record = await delegatedStore.save(body as any);
        sendTestJson(response, 201, { delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(record) });
        return;
      }

      sendTestJson(response, 404, { error: "not_found", path: requestPath });
    } catch (error) {
      sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

async function runRuntimeSessionCli(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const code = await runtimeSessionCommand(args, {
    stdout: {
      write: (chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }
    } as Pick<NodeJS.WriteStream, "write">
  });
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}

async function runWorkersRecoveryCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  expectedCode = 0
): Promise<any> {
  const chunks: string[] = [];
  const code = await workersRecoveryCommand(args, {
    env,
    stdout: {
      write: (chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }
    } as Pick<NodeJS.WriteStream, "write">
  });
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}

async function runPrototypeCli(args: string[], cwd: string, expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const code = await prototypeCommand(args, {
    cwd,
    stdout: {
      write: (chunk: string) => {
        chunks.push(chunk);
      }
    }
  });
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}

async function runSpeechProviderCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  expectedCode = 0
): Promise<any> {
  const chunks: string[] = [];
  const code = await speechProviderCommand(args, {
    env,
    stdout: {
      write: (chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }
    } as Pick<NodeJS.WriteStream, "write">
  });
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}

async function listSqliteDelegatedWorkRecords(storePath: string, kind: OmegaDelegatedWorkArtifactKind) {
  const store = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
  try {
    return await store.list({ kind });
  } finally {
    store.close();
  }
}

async function runDelegatedWorkCli(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const { delegatedWork } = await import("./index.js");
    const code = await delegatedWork(args);
    expect(code).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function withProcessEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function argsFromOmegaCommand(command: string, surface: string): string[] {
  const parts = shellWords(command);
  expect(parts[0]).toBe("omega");
  expect(parts[1]).toBe(surface);
  return parts.slice(2);
}

function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | "\"" | undefined;
  let inWord = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else if (quote === "\"" && char === "\\" && index + 1 < command.length) {
        index += 1;
        current += command[index]!;
      } else {
        current += char;
      }
      inWord = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === "\\" && index + 1 < command.length) {
      index += 1;
      current += command[index]!;
      inWord = true;
      continue;
    }
    current += char;
    inWord = true;
  }

  if (quote !== undefined) {
    throw new Error(`Unclosed quote in generated command: ${command}`);
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}

function listenTestServer(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected test server to listen on a TCP port."));
        return;
      }
      resolve(`http://127.0.0.1:${(address as AddressInfo).port}`);
    });
  });
}

function closeTestServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function readTestRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("error", reject);
    request.once("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw.trim() === "") {
          resolve({});
          return;
        }
        const parsed = JSON.parse(raw) as unknown;
        resolve(isPlainObject(parsed) ? parsed : {});
      } catch (error) {
        reject(error);
      }
    });
  });
}

function sendTestJson(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(`${JSON.stringify(body)}\n`);
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runGitInTest(cwd: string, gitArgs: readonly string[]): Promise<{ exitCode: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...gitArgs], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout }));
  });
}

async function initGitRepoForTest(cwd: string): Promise<void> {
  await runGitInTest(cwd, ["init", "-q", "-b", "main"]);
  await runGitInTest(cwd, ["config", "user.email", "omega-test@example.com"]);
  await runGitInTest(cwd, ["config", "user.name", "Omega Test"]);
  await runGitInTest(cwd, ["config", "commit.gpgsign", "false"]);
}

function readySpeechProviderConformance(providerId: string): Record<string, unknown> {
  return {
    protocol: "omega-serve-speech-provider-conformance/v0",
    providerId,
    kind: "audio-compatible",
    status: "passed",
    ready: true,
    checkedAt: "2026-06-04T12:01:00.000Z",
    bootstrap: {
      protocol: "omega-serve-speech-provider/v0",
      providerId,
      kind: "audio-compatible",
      credentialRef: "OMEGA_TEST_SPEECH_API_KEY",
      credentialAvailable: true,
      bufferedStreaming: true
    },
    gates: [
      { id: "bootstrap_protocol", label: "Bootstrap Protocol", status: "passed", summary: "Speech provider bootstrap uses the expected protocol." },
      { id: "audio_text_modalities", label: "Audio/Text Modalities", status: "passed", summary: "Speech provider declares both audio and text modality support." },
      { id: "credential_available", label: "Credential Availability", status: "passed", summary: "Credential env ref OMEGA_TEST_SPEECH_API_KEY is present." },
      { id: "streaming_transcription", label: "Streaming Transcription", status: "passed", summary: "Speech provider exposes streaming transcription for live media-frame input." },
      { id: "media_frame_audio_stream", label: "Media-Frame Audio Stream", status: "passed", summary: "Speech provider can consume async audio chunks from realtime media frames." },
      { id: "streaming_synthesis", label: "Streaming Synthesis", status: "passed", summary: "Speech provider exposes streaming synthesis for low-latency audio output." },
      { id: "live_synthesis_smoke", label: "Live Synthesis Smoke", status: "skipped", summary: "Live synthesis smoke was not requested." },
      { id: "live_transcription_smoke", label: "Live Transcription Smoke", status: "skipped", summary: "Live transcription smoke was not requested." },
      { id: "no_secret_output", label: "No Secret Output", status: "passed", summary: "Conformance output does not contain configured forbidden secret substrings." }
    ],
    summary: `Speech provider ${providerId} passed realtime speech conformance.`,
    liveSmoke: {
      enabled: false
    }
  };
}

function readyBenchmarkDashboard(id: string): Record<string, unknown> {
  return {
    id,
    generatedAt: "2026-06-04T12:03:00.000Z",
    status: "ready",
    reasons: [],
    recommendations: [],
    official: {
      evidenceCount: 1,
      totalTrials: 10,
      resolvedTrials: 10,
      unresolvedTrials: 0,
      bestAccuracy: 1,
      latestAccuracy: 1,
      leaderboardCompatibleRuns: 1,
      publicSubsetRuns: 0,
      bridgeVerification: {
        passed: 10,
        failed: 0,
        missing: 0,
        executedCommandMatched: 10,
        executedCommandMissing: 0,
        executedCommandFailed: 0,
        retryPolicyTrials: 0,
        retryPolicyPlanCount: 0,
        retryPolicyRetriesUsed: 0,
        retryPolicyExhausted: 0,
        retryPolicyIntegrityBlocked: 0,
        retryPolicyZeroBudgetBlocked: 0,
        assetGroundingExpectedTrials: 10,
        assetGroundingMatchedTrials: 10,
        assetGroundingMissingTrials: 0,
        assetGroundingExpectedTokens: 10,
        assetGroundingMatchedTokens: 10,
        assetGroundingMissingTokens: 0,
        progressTrials: 10,
        progressProcessRetries: 2,
        progressAttemptTimeouts: 1,
        progressBridgeRetries: 1,
        progressDone: 10,
        progressFailed: 0
      },
      datasets: ["terminal-bench@2.0"],
      runKinds: {
        leaderboard: 1
      }
    },
    gates: {
      total: 1,
      passed: 1,
      failed: 0,
      presetCounts: {
        "leaderboard-top5": 1
      },
      failedReasons: []
    },
    scoring: {
      targetPresetId: "leaderboard-top5",
      targetScope: "leaderboard",
      metric: "pass@5",
      currentScore: 1,
      bestScore: 1,
      requiredScore: 0.8,
      gapToRequired: 0,
      status: "ready",
      gateAttached: true,
      gatePassed: true,
      leaderboardCompatible: true,
      datasetPinned: true,
      bridgeVerificationComplete: true,
      bridgeExecutedCommandComplete: true,
      unresolvedTrials: 0,
      blockers: [],
      nextAction: "Attach this dashboard, official evidence, and benchmark gate to release proof."
    },
    repairs: {
      total: 0,
      passed: 0,
      failed: 0,
      error: 0,
      failureCategoryCounts: {}
    },
    checkpoints: {
      total: 0,
      resumable: 0,
      withWorkspaceSnapshots: 0
    },
    snapshots: {
      total: 0,
      fileCount: 0,
      skippedCount: 0,
      totalBytes: 0
    },
    evidenceRefs: [`omega://terminal-bench/dashboards/${id}`]
  };
}

function readyBenchmarkTop5PriorityPlan(id: string): Record<string, unknown> {
  const nextCommand = `omega bench score-loop-next /workspace/omega/.omega/${id}.score-loop.json --check --json`;
  const priority = {
    rank: 1,
    id: `${id}-priority-1`,
    module: "repair-lane-throughput",
    title: "Close the next Terminal-Bench repair lane",
    urgency: "critical",
    priorityScore: 100,
    reason: "Top-5 progress depends on turning score-loop repair evidence into repeated executed improvements before any UI work.",
    blockerCount: 0,
    evidenceRefs: [`omega://terminal-bench/score-loop/${id}-score-loop`],
    recommendedCommands: [nextCommand],
    exitEvidence: ["updated score-loop receipt and refreshed benchmark dashboard"],
    nonGoals: ["do not start UI before the no-UI benchmark proof is usable"]
  };
  return {
    protocol: "omega-terminal-bench-top5-priority-plan/v0",
    planId: `${id}-top5-priority-plan`,
    fingerprint: `${id}-top5-priority-plan-fingerprint`,
    createdAt: "2026-06-04T12:03:30.000Z",
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`,
      decisionAction: "repair",
      decisionCommandAvailable: true
    },
    target: {
      presetId: "leaderboard-top5",
      metric: "pass@5",
      requiredScore: 0.8,
      latestScore: 1,
      bestScore: 1,
      gapToRequired: 0,
      metricAvailable: true
    },
    firstMilestone: {
      id: "terminal-bench-top5-no-ui",
      summary: "Ship the no-UI prototype toward Terminal-Bench top-5 before UI work.",
      uiDeferred: true
    },
    priorities: [priority],
    selectedPriority: priority,
    nextCommand,
    nextActions: ["Run the selected repair-lane-throughput command and feed the result back into the score loop."],
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: ["Priority plans rank modules from redacted benchmark metadata only."]
    },
    summary: "Terminal-Bench top-5 remains the first no-UI milestone."
  };
}

function readyBenchmarkTop5PriorityRunNextReceipt(id: string): Record<string, unknown> {
  const priorityPlan = readyBenchmarkTop5PriorityPlan(id) as Record<string, any>;
  const selectedPriority = priorityPlan.selectedPriority as Record<string, unknown>;
  const nextCommand = String(priorityPlan.nextCommand);
  const argv = nextCommand.split(" ");
  return {
    protocol: "omega-terminal-bench-top5-priority-run-next/v0",
    receiptId: `${id}-top5-priority-run-next-receipt`,
    fingerprint: `${id}-top5-priority-run-next-fingerprint`,
    createdAt: "2026-06-04T12:03:45.000Z",
    priorityPlan: {
      planId: priorityPlan.planId,
      fingerprint: priorityPlan.fingerprint,
      path: `/workspace/omega/.omega/${id}.top5-priority-plan.json`
    },
    scoreLoop: priorityPlan.scoreLoop,
    selectedPriority: {
      id: selectedPriority.id,
      module: selectedPriority.module,
      rank: selectedPriority.rank,
      urgency: selectedPriority.urgency,
      priorityScore: selectedPriority.priorityScore,
      requiredModule: selectedPriority.module,
      requiredModulePassed: true,
      requiredPriorityId: selectedPriority.id,
      requiredPriorityIdPassed: true
    },
    command: {
      command: nextCommand,
      commandAvailable: true,
      commandRecommended: true,
      executable: "omega",
      argv,
      argc: argv.length
    },
    execution: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      cwd: "/workspace/omega"
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: ["Top-5 priority run-next receipts store argv and output hashes only."]
    }
  };
}

function executedBenchmarkTop5PriorityRunNextReceipt(id: string): Record<string, unknown> {
  const receipt = readyBenchmarkTop5PriorityRunNextReceipt(id);
  receipt.execution = {
    ...(receipt.execution as Record<string, unknown>),
    mode: "execute",
    executed: true,
    status: "passed",
    startedAt: "2026-06-04T12:03:45.000Z",
    endedAt: "2026-06-04T12:03:46.000Z",
    durationMs: 1_000,
    exitCode: 0,
    stdout: {
      stored: false,
      sha256: `${id}-top5-priority-run-next-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-top5-priority-run-next-stderr`
    }
  };
  return receipt;
}

function readyScoreLoopRunNextReceipt(id: string): Record<string, unknown> {
  return {
    protocol: "omega-terminal-bench-score-loop-run-next/v0",
    receiptId: `${id}-run-next-receipt`,
    fingerprint: `${id}-run-next-fingerprint`,
    createdAt: "2026-06-04T12:04:00.000Z",
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`
    },
    decision: {
      action: "repair",
      requiredAction: "repair",
      requiredActionPassed: true,
      commandAvailable: true,
      command: `omega bench score-loop-dispatch /workspace/omega/.omega/${id}.score-loop.json --json`
    },
    command: {
      executable: "omega",
      argv: [
        "omega",
        "bench",
        "score-loop-dispatch",
        `/workspace/omega/.omega/${id}.score-loop.json`,
        "--json"
      ],
      argc: 5
    },
    execution: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      cwd: "/workspace/omega"
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-next receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function readyScoreLoopRunChainReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-run-chain-receipt`,
    fingerprint: `${id}-run-chain-fingerprint`,
    createdAt: "2026-06-04T12:05:00.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: runNext.decision,
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      stepCount: 1,
      steps: [
        {
          id: "score-loop-dispatch",
          summary: "Dispatch score-loop repairs.",
          command: `omega bench score-loop-dispatch /workspace/omega/.omega/${id}.score-loop.json --json`,
          commandKey: "benchmarkScoreLoopDispatchCommand",
          status: "ready",
          executed: false,
          argv: [
            "omega",
            "bench",
            "score-loop-dispatch",
            `/workspace/omega/.omega/${id}.score-loop.json`,
            "--json"
          ],
          argc: 5,
          stdout: {
            stored: false,
            sha256: `${id}-score-loop-dispatch-stdout`
          },
          stderr: {
            stored: false,
            sha256: `${id}-score-loop-dispatch-stderr`
          }
        }
      ]
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLoopRunNextReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLoopRunNextReceipt(id);
  receipt.execution = {
    mode: "execute",
    executed: true,
    status: "passed",
    exitCode: 0,
    cwd: "/workspace/omega",
    startedAt: "2026-06-04T12:05:00.000Z",
    endedAt: "2026-06-04T12:05:01.000Z",
    durationMs: 1_000,
    stdout: {
      stored: false,
      sha256: `${id}-score-loop-run-next-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-score-loop-run-next-stderr`
    }
  };
  return receipt;
}

function executedScoreLoopRunChainReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLoopRunChainReceipt(id);
  const chain = isPlainObject(receipt.chain) ? receipt.chain : {};
  const steps = Array.isArray(chain.steps) ? chain.steps : [];
  receipt.chain = {
    ...chain,
    mode: "execute",
    executed: true,
    status: "passed",
    durationMs: 1_000,
    steps: steps.map((step) => isPlainObject(step)
      ? {
          ...step,
          status: "passed",
          executed: true,
          exitCode: 0,
          startedAt: "2026-06-04T12:05:00.000Z",
          endedAt: "2026-06-04T12:05:01.000Z",
          durationMs: 1_000
        }
      : step)
  };
  return receipt;
}

function readyScoreLadderRunChainReceipt(id: string): Record<string, unknown> {
  const attemptFeedbackPath = scoreLadderAttemptFeedbackPath(id);
  const stepIds = [
    "attempt-feedback",
    "official-plan",
    "official-preflight",
    "official-run",
    "official-gate",
    "dashboard",
    "score-loop"
  ];
  return {
    protocol: "omega-terminal-bench-score-ladder-run-chain/v0",
    receiptId: `${id}-ladder-run-chain-receipt`,
    fingerprint: `${id}-ladder-run-chain-fingerprint`,
    createdAt: "2026-06-04T12:04:20.000Z",
    ladderPlan: {
      planId: `${id}-score-ladder`,
      fingerprint: `${id}-score-ladder-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-ladder.json`
    },
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`,
      decisionAction: "repair"
    },
    decision: {
      action: "run-ladder-rung",
      status: "ready",
      selectedRungId: "public-5",
      inferredCompletedRungId: "smoke-1",
      requiredAction: "run-ladder-rung",
      requiredActionPassed: true,
      blockers: []
    },
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      steps: stepIds.map((stepId) => readyScoreLadderRunChainStep(id, stepId, attemptFeedbackPath, "ready", false))
    },
    feedbackHandoff: scoreLadderFeedbackHandoff(id, "ready", false),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder run-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLadderRunChainReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLadderRunChainReceipt(id);
  const chain = isPlainObject(receipt.chain) ? receipt.chain : {};
  const steps = Array.isArray(chain.steps) ? chain.steps : [];
  receipt.chain = {
    ...chain,
    mode: "execute",
    executed: true,
    status: "passed",
    durationMs: 1_000,
    steps: steps.map((step, index) => isPlainObject(step)
      ? {
          ...step,
          status: "passed",
          executed: true,
          exitCode: 0,
          startedAt: `2026-06-04T12:05:${String(index).padStart(2, "0")}.000Z`,
          endedAt: `2026-06-04T12:05:${String(index + 1).padStart(2, "0")}.000Z`,
          durationMs: 100
        }
      : step)
  };
  receipt.feedbackHandoff = scoreLadderFeedbackHandoff(id, "passed", true);
  return receipt;
}

function readyScoreLadderRunChainStep(
  fixtureId: string,
  stepId: string,
  attemptFeedbackPath: string,
  status: string,
  executed: boolean
): Record<string, unknown> {
  if (stepId === "attempt-feedback") {
    return {
      id: stepId,
      command: `omega bench attempt-feedback --official-feedback /workspace/omega/.omega/${fixtureId}.official-failure-feedback.json --out ${attemptFeedbackPath} --json`,
      executable: "omega",
      argv: [
        "omega",
        "bench",
        "attempt-feedback",
        "--official-feedback",
        `/workspace/omega/.omega/${fixtureId}.official-failure-feedback.json`,
        "--out",
        attemptFeedbackPath,
        "--json"
      ],
      argc: 8,
      required: true,
      status,
      executed,
      cwd: "/workspace/omega"
    };
  }
  if (stepId === "official-plan") {
    return {
      id: stepId,
      command: `omega bench official-plan /workspace/omega/.omega/${fixtureId}.score-ladder.json --omega-attempt-feedback ${attemptFeedbackPath} --json`,
      executable: "omega",
      argv: [
        "omega",
        "bench",
        "official-plan",
        `/workspace/omega/.omega/${fixtureId}.score-ladder.json`,
        "--omega-attempt-feedback",
        attemptFeedbackPath,
        "--json"
      ],
      argc: 7,
      required: true,
      status,
      executed,
      cwd: "/workspace/omega"
    };
  }
  return {
    id: stepId,
    command: `omega bench ${stepId} /workspace/omega/.omega/${fixtureId}.score-ladder.json --json`,
    executable: "omega",
    argv: [
      "omega",
      "bench",
      stepId,
      `/workspace/omega/.omega/${fixtureId}.score-ladder.json`,
      "--json"
    ],
    argc: 5,
    required: true,
    status,
    executed,
    cwd: "/workspace/omega"
  };
}

function scoreLadderFeedbackHandoff(id: string, status: string, executed: boolean): Record<string, unknown> {
  const attemptFeedbackPath = scoreLadderAttemptFeedbackPath(id);
  return {
    required: true,
    attemptFeedbackStepId: "attempt-feedback",
    attemptFeedbackStepIndex: 0,
    attemptFeedbackStepStatus: status,
    attemptFeedbackStepExecuted: executed,
    attemptFeedbackCommandMatched: true,
    attemptFeedbackOutputPath: attemptFeedbackPath,
    officialPlanStepId: "official-plan",
    officialPlanStepIndex: 1,
    officialPlanAttemptFeedbackPath: attemptFeedbackPath,
    beforeOfficialPlan: true,
    officialPlanConsumesAttemptFeedback: true
  };
}

function scoreLadderAttemptFeedbackPath(id: string): string {
  return `/workspace/omega/.omega/${id}.attempt-feedback.json`;
}

function readyScoreLadderCycleRunReceipt(id: string): Record<string, unknown> {
  const runChain = readyScoreLadderRunChainReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-ladder-cycle-run/v0",
    id: `${id}-ladder-cycle-run-receipt`,
    fingerprint: `${id}-ladder-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:04:45.000Z",
    ladderPlan: {
      planId: `${id}-score-ladder`,
      fingerprint: `${id}-score-ladder-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-ladder.json`
    },
    decision: {
      action: "run-ladder-rung",
      status: "ready",
      selectedRungId: "public-5",
      requiredAction: "run-ladder-rung",
      requiredActionPassed: true,
      blockers: []
    },
    executionMode: "dry-run",
    status: "ready",
    checkPassed: true,
    blockers: [],
    chain: {
      receiptId: runChain.receiptId,
      receiptPath: `/workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json`,
      command: `omega bench score-ladder-run-chain /workspace/omega/.omega/${id}.score-ladder.json --out /workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json --json`,
      status: "ready",
      executed: false,
      stepCount: 7,
      feedbackHandoff: scoreLadderFeedbackHandoff(id, "ready", false)
    },
    reentry: {
      available: true,
      nextScoreLoopOut: `/workspace/omega/.omega/${id}.score-loop.json`,
      nextScoreLoopPlanId: `${id}-score-loop`,
      nextScoreLoopFingerprint: `${id}-score-loop-fingerprint`,
      nextLadderOut: `/workspace/omega/.omega/${id}.next-score-ladder.json`,
      nextLadderCommand: `omega bench score-ladder-plan /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.next-score-ladder.json --json`,
      nextLadderPlanId: `${id}-next-score-ladder`,
      nextLadderFingerprint: `${id}-next-score-ladder-fingerprint`,
      nextLadderAction: "repair",
      scoreLoopStepIncluded: true
    },
    postStepCommands: [
      `omega bench score-ladder-run-chain /workspace/omega/.omega/${id}.score-ladder.json --out /workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json --json`,
      `omega bench score-ladder-plan /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.next-score-ladder.json --json`
    ],
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder cycle-run receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLadderCycleRunReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLadderCycleRunReceipt(id);
  const chain = isPlainObject(receipt.chain) ? receipt.chain : {};
  receipt.executionMode = "execute";
  receipt.status = "passed";
  receipt.chain = {
    ...chain,
    status: "passed",
    executed: true,
    feedbackHandoff: scoreLadderFeedbackHandoff(id, "passed", true)
  };
  return receipt;
}

function readyScoreLoopRepairChainReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-repair-chain-receipt`,
    fingerprint: `${id}-repair-chain-fingerprint`,
    createdAt: "2026-06-04T12:05:15.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: runNext.decision,
    strategy: runNext.strategy,
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      stepCount: 3,
      steps: [
        readyRepairChainStep("repair-dispatch-plan", "delegated-work dispatch-plan", id),
        readyRepairChainStep("repair-worker-pool", "delegated-work worker-pool", id),
        readyRepairChainStep("repair-worker-pool-eval", "delegated-work worker-pool-eval", id)
      ]
    },
    metadata: {
      command: "bench score-loop-repair-chain",
      includeLearnedPolicy: false
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop repair-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLoopRepairChainReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLoopRepairChainReceipt(id);
  const chain = isPlainObject(receipt.chain) ? receipt.chain : {};
  const steps = Array.isArray(chain.steps) ? chain.steps : [];
  receipt.chain = {
    ...chain,
    mode: "execute",
    executed: true,
    status: "passed",
    durationMs: 1_000,
    steps: steps.map((step, index) => isPlainObject(step)
      ? {
          ...step,
          status: "passed",
          executed: true,
          exitCode: 0,
          startedAt: `2026-06-04T12:05:${String(index).padStart(2, "0")}.000Z`,
          endedAt: `2026-06-04T12:05:${String(index + 1).padStart(2, "0")}.000Z`,
          durationMs: 100
        }
      : step)
  };
  return receipt;
}

function readyScoreLoopRepairCycleRunReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const repairChain = readyScoreLoopRepairChainReceipt(id);
  const nextScoreLoopOut = `/workspace/omega/.omega/${id}.feedback-score-loop.json`;
  const officialEvidencePath = `/workspace/omega/.omega/${id}.feedback-official-evidence.json`;
  const officialFailureFeedbackPath = `/workspace/omega/.omega/${id}.feedback-official-failure-feedback.json`;
  const steps = [
    readyRepairCycleStep("post-repair-attempt-feedback", "bench attempt-feedback", id),
    readyRepairCycleStep("post-repair-official-plan", "bench official-plan", id),
    readyRepairCycleStep("post-repair-official-preflight", "bench schedule-preflight", id),
    readyRepairCycleStep("post-repair-official-run", "bench official-run", id),
    readyRepairCycleStep("post-repair-official-import", "bench official-import", id),
    readyRepairCycleStep("post-repair-official-gate", "bench official-gate", id),
    readyRepairCycleStep("post-repair-dashboard", "bench dashboard", id),
    readyRepairCycleStep("post-repair-score-loop", "bench score-loop", id)
  ];
  return {
    protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
    id: `${id}-repair-cycle-run-receipt`,
    fingerprint: `${id}-repair-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:05:25.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: {
      action: "repair",
      requiredAction: "repair",
      requiredActionPassed: true
    },
    executionMode: "dry-run",
    status: "ready",
    checkPassed: true,
    blockers: [],
    repairChain: {
      receiptPath: `/workspace/omega/.omega/${id}.score-loop-repair-chain.receipt.json`,
      receiptId: repairChain.receiptId,
      status: "ready",
      executed: false,
      valid: true,
      stepCount: 3,
      reasons: []
    },
    reentry: {
      available: true,
      nextCommands: {
        scoreLoop: `omega bench score-loop --official-evidence ${officialEvidencePath} --official-feedback ${officialFailureFeedbackPath} --out ${nextScoreLoopOut} --json`
      },
      nextScoreLoopCommand: `omega bench score-loop --official-evidence ${officialEvidencePath} --official-feedback ${officialFailureFeedbackPath} --out ${nextScoreLoopOut} --json`,
      nextScoreLoopOut,
      nextScoreLoopPlanId: `${id}-feedback-score-loop`,
      nextScoreLoopFingerprint: `${id}-feedback-score-loop-fingerprint`,
      officialEvidencePath,
      officialFailureFeedbackPath,
      executed: false
    },
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      steps
    },
    postStepCommands: steps.map((step) => String(step.command)),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Repair-cycle receipts store command argv, artifact ids, paths, statuses, and output digests only."
      ]
    }
  };
}

function executedScoreLoopRepairCycleRunReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLoopRepairCycleRunReceipt(id);
  const repairChain = executedScoreLoopRepairChainReceipt(id);
  const chain = isPlainObject(receipt.chain) ? receipt.chain : {};
  const steps = Array.isArray(chain.steps) ? chain.steps : [];
  const repairChainShape = isPlainObject(repairChain.chain) ? repairChain.chain : {};
  const repairChainSteps = Array.isArray(repairChainShape.steps) ? repairChainShape.steps : [];
  receipt.executionMode = "execute";
  receipt.status = "passed";
  receipt.repairChain = {
    ...(isPlainObject(receipt.repairChain) ? receipt.repairChain : {}),
    receiptId: repairChain.receiptId,
    status: "passed",
    executed: true,
    valid: true,
    stepCount: repairChainSteps.length,
    reasons: []
  };
  receipt.reentry = {
    ...(isPlainObject(receipt.reentry) ? receipt.reentry : {}),
    executed: true,
    nextScoreLoopPlanId: `${id}-feedback-score-loop`,
    nextScoreLoopFingerprint: `${id}-feedback-score-loop-fingerprint`
  };
  receipt.chain = {
    ...chain,
    mode: "execute",
    executed: true,
    status: "passed",
    durationMs: 1_000,
    steps: steps.map((step, index) => isPlainObject(step)
      ? {
          ...step,
          status: "passed",
          executed: true,
          exitCode: 0,
          startedAt: `2026-06-04T12:06:${String(index).padStart(2, "0")}.000Z`,
          endedAt: `2026-06-04T12:06:${String(index + 1).padStart(2, "0")}.000Z`,
          durationMs: 100
        }
      : step)
  };
  return receipt;
}

function readyScoreLoopRepairCycleCompareReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const repairCycleRun = readyScoreLoopRepairCycleRunReceipt(id);
  const previousScoreLoop = runNext.scoreLoop as Record<string, unknown>;
  const nextScoreLoopPath = `/workspace/omega/.omega/${id}.feedback-score-loop.json`;
  return {
    protocol: "omega-terminal-bench-score-loop-repair-cycle-compare/v0",
    id: `${id}-repair-cycle-compare-receipt`,
    fingerprint: `${id}-repair-cycle-compare-fingerprint`,
    createdAt: "2026-06-04T12:05:30.000Z",
    checkPassed: true,
    repairCycleRun: {
      receiptPath: `/workspace/omega/.omega/${id}.score-loop-repair-cycle-run.receipt.json`,
      receiptId: repairCycleRun.id,
      fingerprint: repairCycleRun.fingerprint,
      status: repairCycleRun.status,
      checkPassed: repairCycleRun.checkPassed,
      valid: true
    },
    previousScoreLoop: {
      planId: previousScoreLoop.planId,
      fingerprint: previousScoreLoop.fingerprint,
      path: previousScoreLoop.path
    },
    nextScoreLoop: {
      planId: `${id}-feedback-score-loop`,
      fingerprint: `${id}-feedback-score-loop-fingerprint`,
      path: nextScoreLoopPath
    },
    comparison: {
      status: "improved",
      metric: "pass@5",
      requiredScore: 0.7,
      previousScore: 0.5,
      nextScore: 0.75,
      scoreDelta: 0.25,
      previousBestScore: 0.5,
      nextBestScore: 0.75,
      bestScoreDelta: 0.25,
      targetMetBefore: false,
      targetMetAfter: true,
      blockerDelta: -1,
      unresolvedDelta: -1,
      proofGapDelta: -2,
      unfinishedDelta: -1,
      integrityDelta: 0,
      nextDecisionAction: "broaden-public-subset",
      nextReadyForBroaderRun: true,
      nextReadyForSubmissionDryRun: false,
      recommendations: ["Broaden the public subset after the repair improved measured pass@5."],
      reasons: []
    },
    nextCommands: {
      scoreLoopNext: `omega bench score-loop-next ${nextScoreLoopPath} --check --json`,
      decisionCommand: `omega bench score-loop-next ${nextScoreLoopPath} --check --json`
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Repair-cycle comparison receipts store score-loop ids, scores, deltas, decisions, and blocker counts only."
      ]
    }
  };
}

function executedScoreLoopRepairCycleCompareReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLoopRepairCycleCompareReceipt(id);
  const repairCycleRun = executedScoreLoopRepairCycleRunReceipt(id);
  receipt.repairCycleRun = {
    ...(isPlainObject(receipt.repairCycleRun) ? receipt.repairCycleRun : {}),
    receiptId: repairCycleRun.id,
    fingerprint: repairCycleRun.fingerprint,
    status: "passed",
    checkPassed: true,
    valid: true
  };
  return receipt;
}

function readyRepairCycleStep(stepId: string, commandName: string, id: string): Record<string, unknown> {
  const argv = [
    "omega",
    ...commandName.split(" "),
    `/workspace/omega/.omega/${id}.score-loop.json`,
    "--json"
  ];
  return {
    id: stepId,
    summary: `Run ${stepId}.`,
    command: argv.join(" "),
    commandKey: stepId,
    status: "ready",
    executed: false,
    executable: "omega",
    argv,
    argc: argv.length,
    stdout: {
      stored: false,
      sha256: `${id}-${stepId}-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-${stepId}-stderr`
    }
  };
}

function readyRepairChainStep(stepId: string, commandName: string, id: string): Record<string, unknown> {
  return {
    id: stepId,
    summary: `Run ${stepId}.`,
    command: `omega ${commandName} /workspace/omega/.omega/${id}.score-loop-dispatch.json --json`,
    commandKey: stepId,
    status: "ready",
    executed: false,
    executable: "omega",
    argv: [
      "omega",
      ...commandName.split(" "),
      `/workspace/omega/.omega/${id}.score-loop-dispatch.json`,
      "--json"
    ],
    argc: 5,
    stdout: {
      stored: false,
      sha256: `${id}-${stepId}-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-${stepId}-stderr`
    }
  };
}

function readyScoreLoopCycleRunReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const runChain = readyScoreLoopRunChainReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
    id: `${id}-cycle-run-receipt`,
    fingerprint: `${id}-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:05:30.000Z",
    scoreLoop: runNext.scoreLoop,
    cyclePlan: {
      cycleId: `${id}-score-loop-cycle`,
      fingerprint: `${id}-score-loop-cycle-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop-cycle.json`
    },
    decision: runNext.decision,
    executionMode: "dry-run",
    status: "ready",
    checkPassed: true,
    blockers: [
      "selected score-loop action is repair; run dispatch, worker-pool, worker-pool eval, and official rerun evidence before score-loop re-entry"
    ],
    chain: {
      command: `omega bench score-loop-run-chain /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.score-loop-run-chain.receipt.json --json`,
      receiptPath: `/workspace/omega/.omega/${id}.score-loop-run-chain.receipt.json`,
      receiptId: runChain.receiptId,
      status: "ready",
      executed: false,
      stepCount: 1
    },
    reentry: {
      available: false,
      executed: false
    },
    postStepCommands: [
      `omega bench score-loop-run-chain /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.score-loop-run-chain.receipt.json --json`
    ],
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Cycle-run receipts store command argv, artifact ids, paths, statuses, and output digests only."
      ]
    }
  };
}

function executedScoreLoopCycleRunReceipt(id: string): Record<string, unknown> {
  const receipt = readyScoreLoopCycleRunReceipt(id);
  const runChain = executedScoreLoopRunChainReceipt(id);
  const chain = isPlainObject(receipt.chain) ? receipt.chain : {};
  const runChainShape = isPlainObject(runChain.chain) ? runChain.chain : {};
  const steps = Array.isArray(runChainShape.steps) ? runChainShape.steps : [];
  receipt.executionMode = "execute";
  receipt.status = "passed";
  receipt.chain = {
    ...chain,
    receiptId: runChain.receiptId,
    status: "passed",
    executed: true,
    stepCount: steps.length
  };
  return receipt;
}

function publicSubsetBenchmarkDashboard(dashboard: Record<string, unknown>): Record<string, unknown> {
  return {
    ...dashboard,
    official: {
      ...(dashboard.official as Record<string, unknown>),
      leaderboardCompatibleRuns: 0,
      publicSubsetRuns: 1,
      runKinds: {
        "public-subset": 1
      }
    },
    gates: {
      ...(dashboard.gates as Record<string, unknown>),
      presetCounts: {
        "public-subset": 1
      }
    },
    scoring: {
      ...(dashboard.scoring as Record<string, unknown>),
      targetPresetId: "public-subset",
      targetScope: "public-subset",
      metric: "accuracy",
      currentScore: 1,
      bestScore: 1,
      requiredScore: 0.8,
      gapToRequired: 0,
      leaderboardCompatible: false
    }
  };
}

function readyAgentOrchestrationReceipt(receiptId: string): Record<string, unknown> {
  return {
    protocol: "omega-agent-orchestration-receipt/v0",
    receiptId,
    planId: "code-worker-proof-orchestration-plan",
    fingerprint: "code-worker-proof-orchestration-fingerprint",
    generatedAt: "2026-06-04T12:04:00.000Z",
    status: "ready",
    objective: "Close strict no-UI prototype team work from code-worker proof.",
    traceId: "code-worker-proof-orchestration-trace",
    conversationId: "code-worker-proof-orchestration-session",
    gates: [
      {
        phase: "review",
        status: "passed",
        summary: "Review evidence covers required work.",
        evidenceRefs: ["omega://agent-orchestration-receipts/code-worker-proof-review"]
      },
      {
        phase: "integrate",
        status: "passed",
        summary: "Merge evidence covers required work.",
        evidenceRefs: ["omega://agent-orchestration-receipts/code-worker-proof-merge"]
      }
    ],
    issues: [],
    metrics: {
      participantCount: 4,
      requiredParticipantCount: 3,
      workItemCount: 2,
      delegatedWorkItems: 2,
      completedWorkItems: 2,
      failedWorkItems: 0,
      reviewedWorkItems: 2,
      mergedWorkItems: 2,
      consolidatedWorkItems: 2,
      contextLeaseCount: 2,
      commitmentCount: 2,
      fulfilledCommitments: 2,
      openCommitments: 0,
      dependencyViolations: 0,
      expectedEvidenceRefs: 2,
      observedEvidenceRefs: 4
    },
    evidenceRefs: [
      "omega://runtime-sessions/code-worker-proof-orchestration-session",
      "omega://agent-orchestration-receipts/code-worker-proof-review",
      "omega://agent-orchestration-receipts/code-worker-proof-merge"
    ],
    nextActions: []
  };
}

function readyDispatchRunEval(evalId: string): Record<string, unknown> {
  return {
    protocol: "omega-delegated-work-dispatch-run-eval/v0",
    evalId,
    fingerprint: `${evalId}-fingerprint`,
    evaluatedAt: "2026-06-04T12:06:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "code-worker-proof-dispatch-run-receipt",
    planId: "code-worker-proof-native-team-plan",
    sessionId: "code-worker-proof-native-team-session",
    dispatchRunRecordId: "code-worker-proof-dispatch-run-record",
    dispatchRunRecordRef: "omega://delegated-work-artifact-records/code-worker-proof-dispatch-run-record",
    metrics: {
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      pending: 0,
      failed: 0,
      workers: 2,
      workerFailures: 0,
      patchCaptures: 2,
      patchFilesChanged: 3,
      patchInsertions: 24,
      patchDeletions: 4,
      patchBinaryFiles: 0,
      patchCaptureRate: 1,
      completionRate: 1,
      acknowledgementRate: 1,
      nonFailureRate: 1,
      evidenceCoverageRate: 1
    },
    findings: [],
    evidenceRefs: [
      "omega://delegated-work-artifact-records/code-worker-proof-dispatch-run-record",
      "omega://delegated-work-artifact-records/code-worker-proof-worker-impl-record",
      "omega://delegated-work-artifact-records/code-worker-proof-worker-review-record"
    ],
    metadata: {
      workerExecutor: "native_code_worker"
    },
    summary: "Dispatch run eval passed."
  };
}

function readyWorkerSupervisorPoolEval(evalId: string): Record<string, unknown> {
  return {
    protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
    evalId,
    fingerprint: `${evalId}-fingerprint`,
    evaluatedAt: "2026-06-04T12:07:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "code-worker-proof-worker-pool-receipt",
    poolId: "code-worker-proof-native-code-worker-pool",
    planId: "code-worker-proof-native-team-plan",
    sessionId: "code-worker-proof-native-team-session",
    supervisorPoolRecordId: "code-worker-proof-worker-pool-record",
    supervisorPoolRecordRef: "omega://delegated-work-artifact-records/code-worker-proof-worker-pool-record",
    metrics: {
      workers: 2,
      readyWorkers: 2,
      blockedWorkers: 0,
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      failed: 0,
      retried: 0,
      completionRate: 1,
      acknowledgementRate: 1,
      evidenceCoverageRate: 1,
      retryRate: 0,
      averageAttemptsPerWorker: 1,
      recoveredWorkers: 0,
      recoveryRate: 0
    },
    findings: [],
    evidenceRefs: [
      "omega://delegated-work-artifact-records/code-worker-proof-worker-pool-record",
      "omega://delegated-work-artifact-records/code-worker-proof-worker-impl-record",
      "omega://delegated-work-artifact-records/code-worker-proof-worker-review-record"
    ],
    metadata: {
      workerExecutor: "native_code_worker"
    },
    summary: "Worker supervisor pool eval passed."
  };
}

function readyWorkerRecoveryExecution(executionId: string): Record<string, unknown> {
  return {
    protocol: "omega-worker-recovery-execution/v0",
    executionId,
    fingerprint: `${executionId}-fingerprint`,
    at: "2026-06-04T12:08:00.000Z",
    planId: "code-worker-proof-worker-recovery-plan",
    planFingerprint: "code-worker-proof-worker-recovery-plan-fingerprint",
    counts: {
      resumed: 0,
      restarted: 1,
      needsInput: 0,
      terminal: 0,
      transitionsApplied: 1,
      redelivered: 1,
      alreadyRedelivered: 0,
      missing: 0
    },
    redeliveries: [
      {
        deliveryId: "code-worker-proof-stale-delivery",
        outcome: "redelivered",
        redeliveryId: "code-worker-proof-redelivery",
        reason: "re-delivered orphaned work"
      }
    ],
    sessionOutcomes: [
      {
        sessionId: "code-worker-proof-native-team-session",
        decision: "restart",
        applied: true
      }
    ],
    reasons: [
      "applied recovery plan code-worker-proof-worker-recovery-plan: 0 resumed, 1 restarted, 0 needs-input, 0 terminal"
    ]
  };
}
