/** The turns of the full-screen chat, on a real runtime: the second half. */
import { SHORT_COMPLETION_GUIDANCE } from "../deferred-tools-provider.js"; import { AsyncLocalStorage } from "node:async_hooks";
import { createVertexGeminiStreamingProvider, markModelTransportFinal } from "@omega/core";
import { describe, expect, it, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { chmod, mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryDurableRunStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ToolResult,
} from "@omega/core";
import {
  dispatchToolNamesForPass,
  mergeRecoveredToolResults,
  type LiveControllerLifecycleEvent,
  shouldUseTuiRetryWindow,
} from "./live-controller.js";
import { CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX } from "../workflow-status-inspection-control.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";
import { applyTuiEvent, initialTuiState, type TuiEvent } from "./state.js";
import { chatFailedTurnOf, restoreTranscript } from "../session-controls.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { ALPHA_PARITY_COMPLETION_INSTRUCTIONS } from "@omega/agent-harness/agent";
import {
  preflightedDockerIsolation,
  stubTerminalBenchReleaseHostEnv,
  createLiveTuiController,
  shutdownTestControllers,
  createGitTestWorkspace,
  trustTestWorkspace,
  removeTestWorkspace,
  HARNESS_SKEPTIC_RESPONSE,
  structuredRowsWorkbook,
  FixtureProvider,
  TransientThenReplyProvider,
  BrownoutThenRecoveredAfterAlternateProvider,
  CandidateVerifyProvider,
  CANDIDATE_RESOLUTION_TOOL_NAME,
  UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
  CANDIDATE_RESOLUTION_TOOL_NAMES,
  PreExecutionResolutionProvider,
  SupportedCandidateResolutionProvider,
  RejectFinalCandidateWorkflowReceiptStore,
  RejectSecondSupportedCandidateWorkflowReceiptStore,
  RejectPendingCandidateAfterSupportedStore,
  DelayFirstPendingCandidateWorkflowReceiptStore,
  DelayFirstSupportedCandidateWorkflowReceiptStore,
  DelayFirstMemoryRecallStore,
  SocietyCollapseProvider,
  DeterministicSocietyDraftProvider,
  DirectDeterministicDraftProvider,
  DeterministicDraftNoExecutorProvider,
  RejectThenSucceedProvider,
  MismatchedExecutorDraftProvider,
  ApprovalWaitToolProvider,
  OutputThenTransportFailureProvider,
  AuthFailureProvider,
  CapturingProvider,
  ViewImageRoundTripProvider,
  TerminalToolProvider,
  ToolThenProviderFailureProvider,
  ToolThenUsageFailureProvider,
  ComputedResultFidelityProvider,
  StructuredRowEvidenceProvider,
  ResearchLocalComputeCoverageProvider,
  RetrievalDeadlineDiversityProvider,
  HostileToolReplayRecoveryProvider,
  UnsettledToolThenProviderFailureProvider,
  StreamedToolUntilAbortProvider,
  LateSteerProvider,
  ParallelReadOnlySettlementProvider,
  ToolCallBudgetContinuationProvider,
  EmptyAutomaticContinuationProvider,
  RunTaskTreeToolProvider,
  StatusFollowUpProvider,
  UsageProvider,
  ReasoningSurfaceProvider,
  orchestrationCards,
  collector,
  tick,
  FRONTIER_ORGANISM_PROMPT,
  latestTaskTreeWorkflowReceipt,
  latestWorkflowReceipt,
  settledTurnCount,
  fileOmegaHome,
  NO_CONTAINER_PROGRAM,
  NarrateToolNarrateProvider,
  NarrateToolThenFailProvider,
  OpenFenceToolProvider,
  NarrateToolEmptyFinalProvider,
  ToolThenFailProvider,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";

useLiveControllerHooks();

describe("live TUI controller (real runtime turn)", () => {
  let workspaceRoot: string;
  beforeEach(async () => {
    workspaceRoot = await createGitTestWorkspace("omega-live-runtime-");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await removeTestWorkspace(workspaceRoot);
  });

  const expectToolCardsToHideGenerationTokens = (
    tools: readonly TuiTool[],
    generations: readonly (string | number)[],
  ): void => {
    const toolPresentation = JSON.stringify(tools);
    for (const generation of generations) {
      expect(toolPresentation).not.toContain(String(generation));
    }
  };

  it("denies a valid repair call after one malformed typed submission", async () => {
    const provider = new SupportedCandidateResolutionProvider(
      false,
      true,
      1,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Compare independent calculations, then join one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(2);
    const settledSubmissions = c.tools.filter(
      (tool) =>
        CANDIDATE_RESOLUTION_TOOL_NAMES.includes(
          tool.name as (typeof CANDIDATE_RESOLUTION_TOOL_NAMES)[number],
        ) &&
        (tool.state === "ok" || tool.state === "failed"),
    );
    expect(settledSubmissions.map(({ name, state }) => ({ name, state }))).toEqual([
      { name: CANDIDATE_RESOLUTION_TOOL_NAME, state: "failed" },
      { name: UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME, state: "failed" },
    ]);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
  }, 30000);

  it("rejects a stale opaque generation at the live typed boundary", async () => {
    const provider = new SupportedCandidateResolutionProvider(false, true, 1, true);
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Compare independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(provider.typedSubmittedArguments?.["generationToken"]).not.toBe(
      provider.typedGenerationTokens[0],
    );
    expect(
      c.tools.some(
        (tool) => tool.name === CANDIDATE_RESOLUTION_TOOL_NAME && tool.state === "failed",
      ),
    ).toBe(true);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    expect(provider.typedGenerationTokens).toHaveLength(1);
    const issuedGeneration = String(provider.typedGenerationTokens[0]);
    const submittedStaleGeneration = String(provider.typedSubmittedArguments?.["generationToken"]);
    const visibleText = JSON.stringify({ deltas: c.deltas, messages: c.messages, tools: c.tools });
    expect(visibleText).not.toContain(issuedGeneration);
    expect(visibleText).not.toContain(submittedStaleGeneration);
    expectToolCardsToHideGenerationTokens(c.tools, provider.typedGenerationTokens);
    expect(visibleText).not.toContain("OMEGA_CANDIDATE_RESOLUTION");
  }, 30000);

  it("suppresses mixed-case runtime-control replay from the typed terminal answer", async () => {
    const provider = new SupportedCandidateResolutionProvider(false, true, 1, false, true);
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Compare independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    const visibleText = JSON.stringify({ deltas: c.deltas, messages: c.messages });
    expect(visibleText).not.toContain(String(provider.typedGenerationTokens[0]).toUpperCase());
    expect(visibleText).not.toContain("SUBMIT_CANDIDATE_RESOLUTION");
    expect(visibleText).not.toContain("OMEGA-SOCIETY-CANDIDATE-RESOLUTION/V1");
  }, 30000);

  it("suppresses unresolved reason-code replay from the typed terminal answer", async () => {
    const provider = new SupportedCandidateResolutionProvider(
      false,
      true,
      1,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit("Use the team. Multiply 4 by 5 independently, then join one short answer.");

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    const visibleText = JSON.stringify({ deltas: c.deltas, messages: c.messages });
    expect(visibleText).not.toContain("reasonCode");
    expect(visibleText).not.toContain("PRIVATE-UNRESOLVED-CONTROL");
  }, 30000);

  it("suppresses candidate-bound reasoning that replays the live typed capability", async () => {
    const provider = new SupportedCandidateResolutionProvider(false, true, 1, false, false, true);
    const c = collector();
    const thinking: string[] = [];
    c.handlers.onThinking = (state) => {
      thinking.push(state.text);
    };
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Multiply 4 by 5 with independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "supported",
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 20",
    );
    const visibleSurface = JSON.stringify({
      thinking,
      statusLabels: c.status.map(({ statusLabel }) => statusLabel),
      deltas: c.deltas,
      messages: c.messages,
    });
    expect(visibleSurface).not.toContain("REJECTED_REASONING_CANDIDATE");
    expect(visibleSurface).not.toContain(String(provider.typedGenerationTokens[0]));
    expect(visibleSurface).not.toContain(CANDIDATE_RESOLUTION_TOOL_NAME);
    expect(visibleSurface).not.toContain(UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME);
    expect(visibleSurface).not.toContain("omega-society-candidate-resolution/v1");
  }, 30000);

  it("rejects a mixed-case free-form candidate marker after an accepted typed submission", async () => {
    const provider = new SupportedCandidateResolutionProvider(
      false,
      true,
      1,
      false,
      false,
      false,
      true,
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Multiply 4 by 5 with independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    const visibleText = JSON.stringify({ deltas: c.deltas, messages: c.messages });
    expect(visibleText.toLowerCase()).not.toContain("omega_candidate_resolution:");
  }, 30000);

  it("rejects an NFKC-equivalent structured control key after typed submission", async () => {
    const provider = new SupportedCandidateResolutionProvider(
      false,
      true,
      1,
      false,
      false,
      false,
      false,
      true,
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Multiply 4 by 5 with independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    expect(JSON.stringify({ deltas: c.deltas, messages: c.messages })).not.toContain(
      "ａｒｔｉｆａｃｔＤｉｇｅｓｔｓ",
    );
  }, 30000);

  it("rejects a cross-script confusable structured control key after typed submission", async () => {
    const provider = new SupportedCandidateResolutionProvider(
      false,
      true,
      1,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome(), OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "1" },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Multiply 4 by 5 with independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    const visibleText = JSON.stringify({ deltas: c.deltas, messages: c.messages });
    expect(visibleText).not.toContain("\u0430rt\u0456f\u0430\u0441tdig\u0435sts");
    expect(visibleText).not.toContain("private provider control");
  }, 30000);

  it("rejects a zero-width-disguised runtime marker after typed submission", async () => {
    const provider = new SupportedCandidateResolutionProvider(
      false,
      true,
      1,
      false,
      false,
      false,
      false,
      false,
      true,
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Multiply 4 by 5 with independent calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(provider.typedSubmissionCalls).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    expect(JSON.stringify({ deltas: c.deltas, messages: c.messages })).not.toContain(
      "OMEGA\u200B_CANDIDATE_RESOLUTION",
    );
  }, 30000);

  it("keeps ordinary low-risk provider reasoning visible", async () => {
    const c = collector();
    const thinking: string[] = [];
    c.handlers.onThinking = (state) => {
      thinking.push(state.text);
    };
    const controller = createLiveTuiController({
      io: {
        provider: new ReasoningSurfaceProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("Say hello.");

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(thinking.join("\n")).toContain("ORDINARY_REASONING_VISIBLE");
    const settled = c.messages.filter((message) => message.role === "assistant").at(-1);
    expect(settled?.text).toBe("ordinary answer");
    expect(settled?.reasoning).toBe("ORDINARY_REASONING_VISIBLE");
    expect(settled?.reasoningDurationMs).toBeGreaterThanOrEqual(0);
  }, 30000);

  it("does not present a supported candidate when its terminal workflow receipt is not durable", async () => {
    const provider = new SupportedCandidateResolutionProvider();
    const sessionStore = new RejectFinalCandidateWorkflowReceiptStore();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "candidate-resolution-persistence-failure",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Compare independent calculations of 4 multiplied by 5, then join them into one short answer.",
    );

    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" &&
              message.text.includes("Final workflow receipt could not be persisted"),
          ),
        ).toBe(true);
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    expect(sessionStore.provisionalWrites).toBeGreaterThan(0);
    expect(sessionStore.rejectedFinalWrites).toBe(1);
    expect(c.deltas.join("")).not.toContain("FINAL ANSWER: 20");
    expect(c.messages.some((message) => message.role === "assistant")).toBe(false);
    expect(
      c.status.some(
        (status) => status.workflowReceipt?.execution.candidateResolution?.status === "supported",
      ),
    ).toBe(false);
    const persisted = (await sessionStore.list()).find(
      (record) => record.metadata?.chatSessionId === "candidate-resolution-persistence-failure",
    );
    expect(persisted?.metadata?.workflowReceipt).not.toMatchObject({
      execution: {
        candidateResolution: { status: "supported" },
      },
    });
  }, 30000);

  it("replaces prior supported authority with the current pending receipt before a direct high-risk turn", async () => {
    const provider = new PreExecutionResolutionProvider();
    const sessionStore = new RejectSecondSupportedCandidateWorkflowReceiptStore();
    const c = collector();
    const quote = "The publisher displayed the unadjusted series crossing in year 2040.";
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(quote, {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "1",
          OMEGA_ANSWER_CONTRACT_AUDIT: "0",
          OMEGA_SOURCE_DIVERSITY_GATE: "0",
        },
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "candidate-resolution-current-turn-authority",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    const prompt =
      "According to the publisher, when did the displayed series cross the threshold without adjusting it?";

    controller.submit(prompt);
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 2040",
    );
    expect(sessionStore.supportedWrites).toBe(1);

    controller.submit(prompt);
    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(2);
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" &&
              message.text.includes("Final workflow receipt could not be persisted"),
          ),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );

    expect(sessionStore.rejectedSupportedWrites).toBe(1);
    expect(c.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution).toMatchObject({
      status: "unresolved",
      reason: "candidate resolution pending",
    });
    const persisted = (await sessionStore.list()).find(
      (record) => record.metadata?.chatSessionId === "candidate-resolution-current-turn-authority",
    );
    expect(persisted?.metadata?.workflowReceipt).toMatchObject({
      execution: {
        candidateResolution: {
          status: "unresolved",
          reason: "candidate resolution pending",
        },
      },
    });
  }, 30000);

  it("disarms live authority and preserves the last coherent checkpoint when the current pending write fails", async () => {
    const provider = new PreExecutionResolutionProvider();
    const sessionStore = new RejectPendingCandidateAfterSupportedStore();
    const c = collector();
    const quote = "The publisher displayed the unadjusted series crossing in year 2040.";
    const sessionId = "candidate-resolution-pending-write-failure";
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(quote, {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "1",
          OMEGA_ANSWER_CONTRACT_AUDIT: "0",
          OMEGA_SOURCE_DIVERSITY_GATE: "0",
        },
      },
      args: [
        "--model",
        "fixture",
        "--session",
        sessionId,
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    const firstPrompt =
      "According to the publisher, when did the displayed series cross the threshold without adjusting it?";

    controller.submit(firstPrompt);
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    const coherentTranscript = await controller.loadSessionTranscript!(sessionId);
    expect(coherentTranscript.map((message) => message.text).join("\n")).toContain(firstPrompt);

    const secondPrompt =
      "According to the publisher, verify the displayed crossing again without adjusting it.";
    controller.submit(secondPrompt);
    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(2);
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" &&
              message.text.includes("Final workflow receipt could not be persisted"),
          ),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );

    expect(sessionStore.rejectedPendingWrites).toBe(1);
    expect(c.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution).toMatchObject({
      status: "unresolved",
      reason: "candidate resolution pending",
    });
    // The write failed before the model was asked, so the chat stays as the last whole turn left it.
    expect(await controller.loadSessionTranscript!(sessionId)).toEqual(coherentTranscript);
    const persisted = (await sessionStore.list()).find(
      (record) => record.metadata?.chatSessionId === sessionId,
    );
    expect(persisted?.metadata?.workflowReceipt).toMatchObject({
      execution: { candidateResolution: { status: "supported", selectedCandidate: "2040" } },
    });
  }, 30000);

  it("does not resume a superseded high-risk turn after its pending receipt write settles", async () => {
    const provider = new PreExecutionResolutionProvider();
    const sessionStore = new DelayFirstPendingCandidateWorkflowReceiptStore();
    const c = collector();
    const quote = "The publisher displayed the unadjusted series crossing in year 2040.";
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(quote, {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "1",
          OMEGA_ANSWER_CONTRACT_AUDIT: "0",
          OMEGA_SOURCE_DIVERSITY_GATE: "0",
        },
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "candidate-resolution-superseded-pending-write",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");

    controller.submit(
      "According to the publisher, inspect the displayed crossing without adjusting the first request.",
    );
    await sessionStore.firstPendingWriteEntered;
    controller.submit(
      "According to the publisher, inspect the displayed crossing without adjusting the current request.",
    );
    sessionStore.release();

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    expect(provider.sourceRequests).toBe(1);
    expect(
      c.messages.filter((message) => message.role === "assistant").map((message) => message.text),
    ).toEqual(["FINAL ANSWER: 2040"]);
    const persisted = (await sessionStore.list()).find(
      (record) =>
        record.metadata?.chatSessionId === "candidate-resolution-superseded-pending-write",
    );
    expect(persisted?.metadata?.workflowReceipt).toMatchObject({
      execution: { candidateResolution: { status: "supported", selectedCandidate: "2040" } },
    });
  }, 30000);

  it("does not present a superseded high-risk answer after its terminal receipt write settles", async () => {
    const provider = new PreExecutionResolutionProvider();
    const sessionStore = new DelayFirstSupportedCandidateWorkflowReceiptStore();
    const c = collector();
    const quote = "The publisher displayed the unadjusted series crossing in year 2040.";
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(quote, {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "1",
          OMEGA_ANSWER_CONTRACT_AUDIT: "0",
          OMEGA_SOURCE_DIVERSITY_GATE: "0",
        },
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "candidate-resolution-superseded-final-write",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");

    controller.submit(
      "According to the publisher, inspect the displayed crossing without adjusting the first request.",
    );
    await sessionStore.firstSupportedWriteEntered;
    controller.submit(
      "According to the publisher, inspect the displayed crossing without adjusting the current request.",
    );
    sessionStore.release();

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    expect(provider.sourceRequests).toBe(2);
    expect(
      c.messages.filter((message) => message.role === "assistant").map((message) => message.text),
    ).toEqual(["FINAL ANSWER: 2040"]);
    const persisted = (await sessionStore.list()).find(
      (record) => record.metadata?.chatSessionId === "candidate-resolution-superseded-final-write",
    );
    expect(persisted?.metadata?.workflowReceipt).toMatchObject({
      execution: { candidateResolution: { status: "supported", selectedCandidate: "2040" } },
    });
  }, 30000);

  it("does not let a turn paused before receipt invocation overwrite its settled successor", async () => {
    const provider = new PreExecutionResolutionProvider();
    const memory = new DelayFirstMemoryRecallStore();
    const sessionStore = new InMemoryDurableRunStore();
    const c = collector();
    const quote = "The publisher displayed the unadjusted series crossing in year 2040.";
    const sessionId = "candidate-resolution-prewrite-supersession";
    const controller = createLiveTuiController({
      io: {
        provider,
        memory,
        sessionStore,
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(quote, {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "1",
          OMEGA_ANSWER_CONTRACT_AUDIT: "0",
          OMEGA_SOURCE_DIVERSITY_GATE: "0",
        },
      },
      args: [
        "--model",
        "fixture",
        "--session",
        sessionId,
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");

    controller.submit(
      "According to the publisher, inspect the displayed crossing without adjusting the paused request.",
    );
    await memory.firstSearchEntered;
    controller.submit(
      "According to the publisher, inspect the displayed crossing without adjusting the current request.",
    );
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    expect(provider.sourceRequests).toBe(1);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution).toMatchObject({
      status: "supported",
      selectedCandidate: "2040",
    });

    memory.release();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(provider.sourceRequests).toBe(1);
    expect(
      c.messages.filter((message) => message.role === "assistant").map((message) => message.text),
    ).toEqual(["FINAL ANSWER: 2040"]);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution).toMatchObject({
      status: "supported",
      selectedCandidate: "2040",
    });
    const persisted = (await sessionStore.list()).find(
      (record) => record.metadata?.chatSessionId === sessionId,
    );
    expect(persisted?.metadata?.workflowReceipt).toMatchObject({
      execution: { candidateResolution: { status: "supported", selectedCandidate: "2040" } },
    });
  }, 30000);

  it("rejects duplicate runtime envelopes without leaking either block to the terminal", async () => {
    const provider = new SupportedCandidateResolutionProvider(true);
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    controller.submit(
      "Use the team. Compare two independent numeric calculations, then join them into one short answer.",
    );

    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: unresolved",
    );
    expect(c.deltas.join("")).not.toContain("OMEGA_CANDIDATE_RESOLUTION");
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution?.status).toBe(
      "unresolved",
    );
  }, 30000);

  it("runs no candidate-verification pass when OMEGA_CANDIDATE_VERIFY is unset", async () => {
    const provider = new CandidateVerifyProvider();
    const c = collector();
    const fixtureFetch = (async () =>
      new Response(
        "The municipal audit reported that the bridge rehabilitation cost 4.2 million dollars in 2021.",
        { status: 200, headers: { "content-type": "text/plain" } },
      )) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "1" },
      },
      args: [
        "--model",
        "fixture",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("research this claim and answer with support");

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    expect(provider.candidateVerifyRequests).toBe(0);
    expect(
      c.messages.some(
        (message) => message.role === "system" && message.text.includes("Candidate verification"),
      ),
    ).toBe(false);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 9.7 million euros",
    );
  }, 30000);

  it("ships the settled answer — never the audit block — when the verification reply has no parseable candidates", async () => {
    // REGRESSION (GAIA lane-19 post-mortem): the candidate-verify continuation replaces
    // `out.content` with the model's audit reply before the selector runs. If the model answers
    // with prose instead of the labeled block, the shipped content must STILL be the settled
    // answer — the audit/selection text is never an answer.
    const provider = new CandidateVerifyProvider({
      auditBlock:
        "I re-checked the collected evidence and the current answer is consistent with it. No changes needed.",
    });
    const c = collector();
    const fixtureFetch = (async () =>
      new Response(
        "The municipal audit reported that the bridge rehabilitation cost 4.2 million dollars in 2021.",
        { status: 200, headers: { "content-type": "text/plain" } },
      )) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "1", OMEGA_CANDIDATE_VERIFY: "1" },
      },
      args: [
        "--model",
        "fixture",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("research this claim and answer with support");

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    // The verification pass ran, its unlabeled prose was NOT the shipped content, and the final
    // assistant message is exactly the answer the research turn settled.
    expect(provider.candidateVerifyRequests).toBe(1);
    const finalAssistant = c.messages
      .filter((message) => message.role === "assistant")
      .at(-1)?.text;
    expect(finalAssistant).toBe("FINAL ANSWER: 9.7 million euros");
    expect(finalAssistant).not.toContain("re-checked the collected evidence");
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" && message.text.includes("best-evidence answer unchanged"),
      ),
    ).toBe(true);
  }, 30000);

  it("a society run whose members all fail falls back to the direct lane instead of settling on the honest close", async () => {
    // REGRESSION (GAIA lane-19): OMEGA_BENCH_SOCIETY=1 fanned research turns out to the elastic
    // society; a provider brownout failed every member, and the turn settled on the engine's
    // honest-close receipt ("I stopped before producing an answer…") as the GRADED answer. The
    // society's non-deliverable close must hand the turn to the direct single-agent lane so a
    // real answer still commits.
    const provider = new SocietyCollapseProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome(), OMEGA_BENCH_SOCIETY: "1" },
      },
      args: ["--model", "fixture", "--max-retries", "0"], // else each member waits a minute before it gives up
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit(
      "research the published population figures for the three largest cities and compare them",
    );

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    // The elastic lane engaged (its prompts hit the provider) and its collapse is on the record…
    expect(provider.seen.join(" ")).toContain("tool-capable member of an elastic society");
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          // No member finished: the note does not claim completed work.
          message.text.includes("no member finished its work — answering directly instead"),
      ),
    ).toBe(true);
    expect(provider.seen.join(" ")).toContain("[automatic continuation context]");
    expect(provider.seen.join(" ")).toContain("Current candidate answer:");
    // …but the shipped final answer came from the direct lane — never the honest close.
    const finalAssistant = c.messages
      .filter((message) => message.role === "assistant")
      .at(-1)?.text;
    expect(finalAssistant).toBe("FINAL ANSWER: direct lane recovered");
    expect(finalAssistant ?? "").not.toContain("stopped before producing an answer");
  }, 30_000);

  it("hydrates a required strict pass from registered tools omitted by the lazy base agent", () => {
    expect(
      dispatchToolNamesForPass({
        baseToolNames: ["web_search", "tool_search"],
        allowedToolNames: new Set(["terminal_exec", "shell"]),
        registeredToolNames: ["web_search", "terminal_exec", "shell", "file_read"],
        initialToolChoice: "required",
        toolsDisabled: false,
      }),
    ).toEqual(["terminal_exec", "shell"]);
    expect(
      dispatchToolNamesForPass({
        baseToolNames: ["web_search", "tool_search"],
        allowedToolNames: new Set(["terminal_exec", "shell"]),
        registeredToolNames: ["web_search", "terminal_exec", "shell", "file_read"],
        initialToolChoice: undefined,
        toolsDisabled: false,
      }),
    ).toEqual([]);
    expect(
      dispatchToolNamesForPass({
        baseToolNames: [],
        allowedToolNames: new Set(["terminal_exec", "shell"]),
        registeredToolNames: ["terminal_exec", "shell"],
        initialToolChoice: "required",
        toolsDisabled: true,
      }),
    ).toEqual([]);
  });

  it("requires local execution before shipping a deterministic society draft", async () => {
    const provider = new DeterministicSocietyDraftProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("elastic");
    const unseen = path.join(workspaceRoot, "report.pdf");
    await writeFile(unseen, "%PDF-1.4 fixture");
    controller.submit(
      `Independently determine how many minutes are in seven six-minute intervals, then calculate exactly. @${unseen}`,
    );

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    expect(provider.terminalCalls).toBe(1);
    for (const prompt of provider.directPrompts) expect(prompt).toContain("Not sent to you: ");
    expect(provider.directPrompts.join(" ")).toContain("extract the answer contract");
    expect(provider.directPrompts.join(" ")).toContain("executor's printed value");
    expect(provider.directToolChoices).toEqual(["required", undefined]);
    expect(provider.directToolNames.length).toBeGreaterThanOrEqual(2);
    for (const toolNames of provider.directToolNames) {
      expect(toolNames).toContain("terminal_exec");
      expect(toolNames.every((name) => name === "terminal_exec" || name === "shell")).toBe(true);
      expect(toolNames).not.toContain("tool_search");
      expect(toolNames).not.toContain("web_search");
      expect(toolNames).not.toContain("web_fetch");
      expect(toolNames).not.toContain("file_read");
      expect(toolNames).not.toContain("file_write");
    }
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("synthesizing its completed work directly instead"),
      ),
    ).toBe(true);
    expect(
      c.tools.some((tool) => tool.id === "deterministic-synthesis-terminal" && tool.state === "ok"),
    ).toBe(true);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 42",
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).not.toBe(
      "FINAL ANSWER: 41",
    );
  }, 30000);

  it("requires local execution before shipping a direct deterministic draft", async () => {
    const provider = new DirectDeterministicDraftProvider();
    const unseen = path.join(workspaceRoot, "report.pdf");
    await writeFile(unseen, "%PDF-1.4 fixture");
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(
      `For this task, use current external facts when needed, verify them, then inspect all local files only when provided. How many minutes are in seven six-minute intervals? Calculate exactly. @${unseen}`,
    );

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    expect(provider.terminalCalls).toBe(1);
    for (const prompt of provider.auditPrompts) expect(prompt).toContain("Not sent to you: ");
    expect(provider.auditToolChoices).toEqual(["required", undefined]);
    expect(provider.auditToolNames.length).toBeGreaterThanOrEqual(2);
    for (const toolNames of provider.auditToolNames) {
      expect(toolNames).toContain("terminal_exec");
      expect(toolNames.every((name) => name === "terminal_exec" || name === "shell")).toBe(true);
    }
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("no successful local-executor evidence"),
      ),
    ).toBe(true);
    expect(
      c.tools.some((tool) => tool.id === "direct-deterministic-terminal" && tool.state === "ok"),
    ).toBe(true);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 42",
    );
  }, 30000);

  it("withholds an exact-answer draft the evidence gate refuses: no settled bubble, not in model history", async () => {
    // A draft the HOST refused must not settle as an answer anywhere. The error card explains why,
    // because the gate receipts are /verbose-only.
    const provider = new DeterministicDraftNoExecutorProvider(
      "FINAL ANSWER: 41 REJECTED_DRAFT_TOKEN",
    );
    const events: TuiEvent[] = [];
    const c = collector();
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onMessage: (message) => {
        c.handlers.onMessage(message);
        events.push({ type: "message", message });
      },
      onStreamDelta: (text) => {
        c.handlers.onStreamDelta(text);
        events.push({ type: "streamDelta", text });
      },
      onStreamEnd: () => events.push({ type: "streamEnd" }),
    };
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(handlers);
    controller.submit(
      "For this task, use current external facts when needed, verify them, then inspect all local files only when provided. How many minutes are in seven six-minute intervals? Calculate exactly.",
    );
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    expect(c.deltas.join("")).toContain("REJECTED_DRAFT_TOKEN"); // it DID stream live
    const card = c.messages.find((m) => m.text.includes("TUI-TURN-001"))?.text ?? "";
    expect(card).toContain("withheld");
    expect(card).toContain("comes only from a calculation that ran");
    let state = initialTuiState(
      {
        model: "fixture",
        sandbox: true,
        turn: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        costPriced: false,
        bgTasks: 0,
        busy: false,
        statusLabel: "ready",
      },
      false,
    );
    for (const event of events) state = applyTuiEvent(state, event);
    expect(
      state.messages.some((m) => m.role === "assistant" && m.text.includes("REJECTED_DRAFT_TOKEN")),
    ).toBe(false);
    expect(state.streaming).toBe("");

    const seenBefore = provider.seen.length;
    controller.submit("SUCCESSOR_TURN say hi");
    await vi.waitFor(
      () =>
        expect(provider.seen.slice(seenBefore).some((r) => r.includes("SUCCESSOR_TURN"))).toBe(
          true,
        ),
      { timeout: 15_000 },
    );
    const successor = JSON.parse(
      provider.seen.slice(seenBefore).find((r) => r.includes("SUCCESSOR_TURN"))!,
    ) as Message[];
    // Conversation history carries no assistant row for the refused draft. (Core's embodied memory
    // loop still recalls the run's terminal content as a system "[MEMORY CONTEXT]" note — runtime.ts
    // records it before the host gate runs; that is core's contract, not this transcript's.)
    expect(
      successor
        .filter((m) => m.role === "assistant")
        .some((m) => JSON.stringify(m.content).includes("REJECTED_DRAFT_TOKEN")),
    ).toBe(false);
  }, 30000);

  it("keeps a refused draft out of durable history and retains its failure card", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const provider = new RejectThenSucceedProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "rejected-draft-session",
        "--project",
        "workspace",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.submit(
      "For this task, use current external facts when needed, verify them, then inspect all local files only when provided. How many minutes are in seven six-minute intervals? Calculate exactly.",
    );
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });

    const sessionRecord = async () =>
      (await sessionStore.list()).find(
        (record) => record.metadata?.chatSessionId === "rejected-draft-session",
      );
    await vi.waitFor(
      async () => {
        const record = await sessionRecord();
        expect(record).toBeDefined();
        const transcript = restoreTranscript(record!);
        expect(JSON.stringify(transcript)).not.toContain("REJECTED_DRAFT_TOKEN");
        expect(transcript.some((message) => chatFailedTurnOf(message) !== undefined)).toBe(true);
      },
      { timeout: 10_000 },
    );

    controller.submit("follow up after the failed turn");
    await vi.waitFor(
      () =>
        expect(
          provider.seen.some((request) => request.includes("follow up after the failed turn")),
        ).toBe(true),
      { timeout: 8_000 },
    );
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(2), { timeout: 8_000 });
    await vi.waitFor(
      async () => {
        const record = await sessionRecord();
        expect(record).toBeDefined();
        const transcript = restoreTranscript(record!);
        expect(
          transcript.filter((message) => chatFailedTurnOf(message) !== undefined),
        ).toHaveLength(1);
        expect(JSON.stringify(transcript)).not.toContain("REJECTED_DRAFT_TOKEN");
        expect(transcript.at(-1)?.content).toContain("successor answer");
      },
      { timeout: 10_000 },
    );
  }, 30000);

  it("reconciles a stale exact-answer draft with a conflicting successful executor marker once", async () => {
    const provider = new MismatchedExecutorDraftProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(
      "For this task, use current external facts when needed, verify them, then inspect all local files only when provided. How many pages contain the exact requested phrase? Calculate exactly.",
    );

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );

    expect(provider.terminalCalls).toBe(1);
    expect(provider.reconciliationPrompts).toHaveLength(1);
    expect(provider.reconciliationPrompts[0]).toContain(
      "not proof that the executor value is correct",
    );
    expect(provider.reconciliationPrompts[0]).toContain('<executor-marker-json>\\"0\\"');
    expect(provider.reconciliationToolNames).toEqual([[]]);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("conflicts with a successful local executor marker"),
      ),
    ).toBe(true);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 0",
    );
  }, 30000);

  it("does not turn an ambiguous leading structural row into a seventh output obligation", async () => {
    const rowNames = [
      "Alpha Atlas",
      "Beta Borough",
      "Gamma Gardens",
      "Delta District",
      "Epsilon Estate",
      "Zeta Zone",
    ];
    await writeFile(
      path.join(workspaceRoot, "structured-rows.xlsx"),
      structuredRowsWorkbook([
        ["Schema axis", "External descriptor"],
        ...rowNames.map((name) => [name, "Mapped category"]),
      ]),
    );
    const provider = new StructuredRowEvidenceProvider(
      rowNames,
      "FINAL ANSWER: one, two, three, four, five, six",
    );
    const c = collector();
    const fixtureFetch = (async (input: string | URL | Request) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      const name = decodeURIComponent(new URL(rawUrl).pathname.slice(1));
      return new Response(JSON.stringify({ record: name, supported: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TOOL_REPETITION_GUARD: "enforce",
          OMEGA_MAX_TOOL_CALLS_PER_TURN: "12",
        },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--no-society-auto"],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("map every actual data row in physical order");
    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 15_000 },
    );

    expect(provider.mappingAuditRequests).toBe(0);
    expect(c.messages.some((message) => message.text.includes("7 populated rows"))).toBe(false);
    const rowProgressReceipts = c.messages.filter(
      (message) =>
        message.role === "system" && message.text.startsWith("Structured row retrieval:"),
    );
    expect(rowProgressReceipts).toEqual([]);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: one, two, three, four, five, six",
    );
  }, 30000);

  it("labels a mapping mismatch when the one repair pass leaves it unresolved", async () => {
    const rowNames = ["Alpha Atlas", "Beta Borough"];
    await writeFile(
      path.join(workspaceRoot, "structured-rows.xlsx"),
      structuredRowsWorkbook([
        ["Name", "Category"],
        ...rowNames.map((name) => [name, "Mapped category"]),
      ]),
    );
    const provider = new StructuredRowEvidenceProvider(
      rowNames,
      "FINAL ANSWER: first, second, unexpected-third",
    );
    const c = collector();
    const fixtureFetch = (async (input: string | URL | Request) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      const name = decodeURIComponent(new URL(rawUrl).pathname.slice(1));
      return new Response(JSON.stringify({ record: name, supported: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TOOL_REPETITION_GUARD: "enforce",
          OMEGA_MAX_TOOL_CALLS_PER_TURN: "8",
        },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--no-society-auto"],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("map every data row in physical order");
    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 15_000 },
    );

    expect(provider.mappingAuditRequests).toBe(1);
    const rowProgressReceipts = c.messages.filter(
      (message) =>
        message.role === "system" && message.text.startsWith("Structured row retrieval:"),
    );
    expect(rowProgressReceipts.at(-1)?.text).toContain("2 of 2 row identifiers covered");
    expect(rowProgressReceipts.at(-1)?.text).toContain(
      "Identifier discovery is mechanically complete",
    );
    expect(JSON.stringify(rowProgressReceipts)).not.toContain("Alpha Atlas");
    expect(JSON.stringify(rowProgressReceipts)).not.toContain("Beta Borough");
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("row-to-output mapping remains unresolved"),
      ),
    ).toBe(true);
  }, 30000);

  it("keeps an exhausted tool-call budget across an automatic source-diversity continuation", async () => {
    const provider = new ToolCallBudgetContinuationProvider();
    const c = collector();
    const fixtureFetch = (async () =>
      new Response(JSON.stringify({ source: "fixture" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_TOOL_REPETITION_GUARD: "enforce",
          OMEGA_MAX_TOOL_CALLS_PER_TURN: "1",
          TUI_SIM_MAX_CONTINUATIONS: "0",
          TUI_SIM_CONTINUATIONS: "0",
          TUI_SIM_TURN_FINALIZE: "0",
        },
      },
      args: [
        "--model",
        "fixture",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("collect this web evidence and provide a supported answer");

    await vi.waitFor(
      () => {
        expect(c.deltas.join("")).toContain("BEST EFFORT: one source remained");
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );

    expect(provider.sourceDiversityRequests).toBe(1);
    expect(provider.continuationToolCounts).toEqual([0]);
    expect(
      provider.requests
        .filter((request) => request.agent.id === provider.requests[0]?.agent.id)
        .map((request) => request.toolChoice),
    ).toEqual([undefined, "none", undefined]);
    const continuationRequest = provider.requests.find((request) =>
      JSON.stringify(request.messages).includes("[source-diversity check]"),
    );
    const continuationMessages = JSON.stringify(continuationRequest?.messages);
    expect(continuationMessages).toContain("[automatic continuation context]");
    expect(continuationMessages).toContain(
      "collect this web evidence and provide a supported answer",
    );
    expect(continuationMessages).toContain("DRAFT: one source supports the result.");
    expect(continuationMessages).toContain("web_fetch#tool-budget-source-1");
    expect(continuationMessages).toContain("Return one complete replacement answer only");
    const latestCards = new Map<string, TuiTool>();
    for (const card of c.tools) {
      if (card.id.startsWith("tool-budget-")) latestCards.set(card.id, card);
    }
    expect([...latestCards.keys()]).toEqual([
      "tool-budget-source-1",
      "tool-budget-source-2",
      "tool-budget-source-3",
    ]);
    expect([...latestCards.values()].map((card) => card.state)).toEqual(["ok", "failed", "failed"]);
    expect(c.tools.some((card) => card.id === "tool-budget-forbidden-continuation")).toBe(false);
  }, 30000);

  it("preserves the candidate when an automatic continuation returns no replacement answer", async () => {
    const provider = new EmptyAutomaticContinuationProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(JSON.stringify({ supported: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
      args: [
        "--model",
        "fixture",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("return the supported answer using the exact requested final format");

    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 10_000 },
    );
    expect(provider.continuationRequests).toBeGreaterThanOrEqual(1);
    expect(provider.verifierRequests).toBe(0);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: retained supported draft",
    );
  }, 30000);

  it("can disable internal automatic continuations without discarding the completed draft", async () => {
    const provider = new EmptyAutomaticContinuationProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: (async () =>
          new Response(JSON.stringify({ supported: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
        env: { ...fileOmegaHome(), OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS: "0" },
      },
      args: [
        "--model",
        "fixture",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("return the supported answer using the exact requested final format");

    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 10_000 },
    );
    expect(provider.continuationRequests).toBe(0);
    expect(provider.verifierRequests).toBe(0);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: retained supported draft",
    );
    expect(
      c.messages.filter(
        (message) =>
          message.role === "system" &&
          message.text.includes("Post-answer audit budget exhausted for this submitted turn"),
      ),
    ).toHaveLength(1);
  }, 30000);

  it("passes the explicit CLI identity into hard benchmark isolation", async (test) => {
    if (NO_CONTAINER_PROGRAM !== undefined) return test.skip(NO_CONTAINER_PROGRAM);
    const benchmarkControlRoot = await mkdtemp(
      path.join(tmpdir(), "omega-live-benchmark-control-"),
    );
    const receiptPath = path.join(benchmarkControlRoot, "isolation-receipt.json");
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("benchmark ready"),
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: {
          ...process.env,
          OMEGA_HOME: benchmarkControlRoot,
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["tool_search"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath,
        },
      },
      args: [
        "--model",
        "fixture",
        "--solo",
        "--session",
        "stable-benchmark-session",
        "--project",
        "stable-benchmark-project",
      ],
      workspaceRoot,
      hardIsolationPreflight: preflightedDockerIsolation,
    });

    try {
      await controller.start(c.handlers);
      expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
        solo: true,
        sharedBrain: false,
        sessionId: "stable-benchmark-session",
        projectId: "stable-benchmark-project",
      });
      expect(c.status.some((status) => status.statusLabel === "ready")).toBe(true);
    } finally {
      await shutdownTestControllers(workspaceRoot);
      await rm(benchmarkControlRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  }, 30000);

  it("keeps late TUI status tools inside the benchmark isolation allowlist", async (test) => {
    if (NO_CONTAINER_PROGRAM !== undefined) return test.skip(NO_CONTAINER_PROGRAM);
    const benchmarkControlRoot = await mkdtemp(path.join(tmpdir(), "omega-live-benchmark-tools-"));
    const receiptPath = path.join(benchmarkControlRoot, "isolation-receipt.json");
    const allowedTools = ["tooling_status", "organism_status", "framework_status", "memory_status"];
    const provider = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: {
          ...process.env,
          OMEGA_HOME: benchmarkControlRoot,
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(allowedTools),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath,
        },
      },
      args: [
        "--model",
        "fixture",
        "--solo",
        "--session",
        "stable-tool-scope-session",
        "--project",
        "stable-tool-scope-project",
      ],
      workspaceRoot,
      hardIsolationPreflight: preflightedDockerIsolation,
    });

    try {
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("Report the available status tools.");

      await vi.waitFor(() => expect(provider.seen.length).toBeGreaterThan(0), { timeout: 2_000 });
      const request = JSON.parse(provider.seen[0]!) as {
        readonly tools?: readonly { readonly name?: string }[];
      };
      expect(request.tools?.map((tool) => tool.name).sort()).toEqual([...allowedTools].sort());
      expect(request.tools?.some((tool) => tool.name === "workflow_status")).toBe(false);
      expect(JSON.parse(await readFile(receiptPath, "utf8")).toolNames).toEqual(
        [...allowedTools].sort(),
      );
    } finally {
      await shutdownTestControllers(workspaceRoot);
      await rm(benchmarkControlRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  }, 30000);

  it("a failed startup names the vendor and the /login next step (not a bare code)", async () => {
    // No provider injected and an EMPTY omega home: the openrouter backend cannot resolve a
    // credential, so startup fails. The message must carry the guidance, not just TUI-STARTUP-001.
    const emptyHome = path.join(workspaceRoot, "empty-omega-home");
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome(), OMEGA_HOME: emptyHome },
      },
      args: ["--backend", "openrouter"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    const failure = c.messages.find((message) => message.text.includes("TUI-STARTUP-001"));
    expect(failure, "the startup failure message exists").toBeDefined();
    expect(failure!.text).toContain("✗ OpenRouter is not connected yet.");
    expect(failure!.text).toContain("/login");
    expect(failure!.text).toContain("OPENROUTER_API_KEY");
    expect(controller.waitsForService?.(), "the ways to connect open by themselves").toBe(true);
    // Printed ONCE, short: no second copy, no setup-guidance / live-terminal-UX receipt dump.
    expect(c.messages).toHaveLength(1);
    expect(failure!.text.split("\n").length).toBeLessThanOrEqual(6);
    expect(failure!.text).not.toContain("omega-chat-setup-required-guidance");
    expect(failure!.text).not.toContain("live terminal UX");
    expect(c.status.some((status) => status.statusLabel === "no backend")).toBe(true);
  }, 30000);

  it("an unknown --backend at TUI startup is one short card, not the setup receipt wall", async () => {
    // Measured in the real TUI: `--backend bogus` printed ~150 lines (setup-required guidance, the
    // live-terminal-UX receipt, then the same card twice).
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: {
          ...fileOmegaHome(),
          OMEGA_HOME: path.join(workspaceRoot, "empty-omega-home-backend"),
        },
      },
      args: ["--backend", "bogus"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    expect(c.messages).toHaveLength(1);
    const card = c.messages[0]!.text;
    expect(card).toContain("no backend: the backend name given (not shown)"); // "bogus" is near no backend
    expect(card).toContain("openai");
    expect(card).toContain("TUI-STARTUP-001");
    expect(card.split("\n").length).toBeLessThanOrEqual(6);
    expect(card).not.toMatch(/setup required|receipt|--json/u);
  }, 30000);

  it("an unknown --model at TUI startup names the miss and does not tell the user to /login", async () => {
    const home = path.join(workspaceRoot, "catalog-omega-home");
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, "groq.key"), "gsk-test");
    await writeFile(
      path.join(home, "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1,
        api: {
          groq: {
            id: "groq",
            models: { "openai/gpt-oss-20b": { id: "openai/gpt-oss-20b" } },
          },
        },
      }),
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome(), OMEGA_HOME: home } as NodeJS.ProcessEnv,
      },
      args: ["--backend", "groq", "--model", "no-such-model-xyz"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    const failure = c.messages.find((message) => message.text.includes("TUI-STARTUP-001"));
    expect(failure, "the startup failure message exists").toBeDefined();
    expect(failure!.text).toContain('model "no-such-model-xyz" is not available on groq');
    // The session never started, so `/model` cannot switch it: the honest next step is a restart.
    expect(failure!.text).toContain("without --model");
    expect(failure!.text).toContain("omega models");
    expect(failure!.text).not.toMatch(/\/login|sign in|omega connect|GROQ_API_KEY/u);
    expect(failure!.text).not.toContain("setup required");
    // Printed once (it used to be the classified block AND a card that repeated it with sign-in advice).
    expect(c.messages.filter((message) => message.text.includes("no-such-model-xyz"))).toHaveLength(
      1,
    );
    expect(failure!.text.split("\n").length).toBeLessThanOrEqual(6);
    expect(c.status.some((status) => status.statusLabel === "no backend")).toBe(true);
  }, 30000);

  it.skipIf(process.platform === "win32")(
    "recovers a [TUI-STARTUP-001] missing-anthropic session in-place via retryStart('claude-code') and completes a live turn",
    async () => {
      const home = path.join(workspaceRoot, "claude-recovery-home");
      const binDir = path.join(workspaceRoot, "claude-recovery-bin");
      await mkdir(home, { recursive: true });
      await mkdir(binDir, { recursive: true });
      const claudeShim = path.join(binDir, "claude");
      await writeFile(
        claudeShim,
        [
          "#!/usr/bin/env node",
          'let input = "";',
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", (c) => { input += c; });',
          'process.stdin.on("end", () => {',
          '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "recover-1" }) + "\\n");',
          '  process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Recovered: " + input.trim() } } }) + "\\n");',
          '  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Recovered: " + input.trim(), session_id: "recover-1", usage: { input_tokens: 5, output_tokens: 3 } }) + "\\n");',
          "});",
        ].join("\n"),
        "utf8",
      );
      await chmod(claudeShim, 0o755);

      const c = collector();
      const controller = createLiveTuiController({
        io: {
          memory: new InMemoryMemoryStore(),
          workspace: workspaceRoot,
          env: {
            ...fileOmegaHome(),
            OMEGA_HOME: home,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
          } as NodeJS.ProcessEnv,
        },
        args: ["--backend", "anthropic", "--lean"],
        workspaceRoot,
      });
      try {
        await controller.start(c.handlers);
        expect(controller.hasStartupFailure?.()).toBe(true);
        expect(c.messages.some((m) => m.text.includes("TUI-STARTUP-001"))).toBe(true);

        const recovered = await controller.retryStart!("claude-code");
        expect(recovered).toEqual({ ok: true });
        expect(controller.hasStartupFailure?.()).toBe(false);
        expect(c.status.at(-1)?.vendor).toBe("claude-code");

        await controller.submit("Hi");
        await vi.waitFor(() =>
          expect(
            c.messages.some((m) => m.role === "assistant" && m.text.includes("Recovered: Hi")),
          ).toBe(true),
        );
      } finally {
        await controller.shutdown?.();
      }
    },
    30000,
  );

  it("excludes approval wait from a tool's elapsed time (the operator's wait is not tool work)", async () => {
    const provider = new ApprovalWaitToolProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--max-retries", "0"],
      workspaceRoot,
    });
    let approvalRequests = 0;
    c.handlers.onApproval = (request) => {
      approvalRequests += 1;
      // Hold the approval ~1.5s — the card's elapsed must NOT count the operator's think time.
      setTimeout(() => controller.resolveApproval(request.id, "once"), 1500);
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("run one governed command, then answer");

    await vi.waitFor(
      () => {
        expect(c.deltas.join("")).toContain("approval-wait fixture completed.");
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );
    const card = c.tools.find((tool) => tool.id === "approval-wait-tool-1" && tool.state === "ok");
    expect(approvalRequests).toBeGreaterThan(0);
    expect(card, "the settled card exists").toBeDefined();
    expect(card!.elapsedMs, "elapsed excludes the 1.5s approval wait").toBeLessThan(1200);
  }, 30000);

  it("a write inside a slash-driven turn (/plan) asks through the overlay only — no line-mode diff card (f0001)", async () => {
    // f0001 flow-mz-plan-then-stuck: a write during /plan printed the line-mode card
    // '┌ edit · … └ apply this edit? [y]es · [N]o' into the transcript above the real overlay. The
    // gate writes that card to its io's stdout, and a slash command's output buffer IS the transcript;
    // its [y]/[N] keys never worked here. The overlay (with the diff in its body) is the only prompt.
    const provider = new ApprovalWaitToolProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot,
    });
    const approvals: TuiApprovalRequest[] = [];
    c.handlers.onApproval = (request) => {
      approvals.push(request);
      controller.resolveApproval(request.id, "deny");
    };
    await controller.start(c.handlers);
    controller.dispatchSlash?.("/plan rename the retry budget across the chat module");

    await vi.waitFor(() => expect(approvals).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false), { timeout: 15_000 });
    await tick(200);
    const transcript = c.messages.map((message) => message.text).join("\n");
    expect(transcript).not.toContain("apply this edit?");
    expect(transcript).not.toContain("┌ edit · approval-wait.txt");
    // The overlay still carries the reviewable change, and the deny held: nothing was written.
    expect(approvals[0]).toMatchObject({ kind: "file_edit", command: "write approval-wait.txt" });
    expect(approvals[0]!.detail ?? "").toContain("+x");
    await expect(readFile(path.join(workspaceRoot, "approval-wait.txt"), "utf8")).rejects.toThrow();
  }, 30000);

  it("closes the terminal card when the connected editor answers an edit approval, and ignores a later key on it", async () => {
    const provider = new ApprovalWaitToolProvider();
    const c = collector();
    const lifecycle: LiveControllerLifecycleEvent[] = [];
    const approvals: TuiApprovalRequest[] = [];
    const resolved: string[] = [];
    let editorAsked = 0;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        // The editor rejects the edit before anyone presses a key on the terminal card.
        ideBridgeApproval: async () => {
          editorAsked += 1;
          return false;
        },
      },
      args: ["--model", "fixture", "--max-retries", "0"],
      workspaceRoot,
      onLifecycleEvent: (event) => lifecycle.push(event),
    });
    c.handlers.onApproval = (request) => {
      approvals.push(request);
    };
    c.handlers.onApprovalResolved = (id) => {
      resolved.push(id);
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("run one governed write, then answer");

    await vi.waitFor(() => expect(resolved).toHaveLength(1), { timeout: 15_000 });
    expect(editorAsked).toBe(1);
    expect(resolved[0]).toBe(approvals[0]!.id);
    // A key on the card the editor already answered changes nothing: no session scope, no auto-edit.
    controller.resolveApproval(approvals[0]!.id, "session");
    await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false), { timeout: 15_000 });
    expect(lifecycle.filter((event) => event.stage === "approval.resolved")).toHaveLength(1);
    expect(c.messages.some((message) => message.text.includes("Omega now "))).toBe(false);
    await expect(readFile(path.join(workspaceRoot, "approval-wait.txt"), "utf8")).rejects.toThrow();
  }, 30000);

  it("denies a pending approval on interrupt and ignores a stale late approval", async () => {
    const provider = new ApprovalWaitToolProvider();
    const c = collector();
    const lifecycle: LiveControllerLifecycleEvent[] = [];
    const approvals: TuiApprovalRequest[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--max-retries", "0"],
      workspaceRoot,
      onLifecycleEvent: (event) => lifecycle.push(event),
    });
    c.handlers.onApproval = (request) => {
      approvals.push(request);
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("run one governed write, then answer");

    await vi.waitFor(
      () => {
        expect(approvals).toHaveLength(1);
        expect(
          c.tools.some((tool) => tool.id === "approval-wait-tool-1" && tool.state === "queued"),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    const approval = approvals[0]!;
    controller.interrupt();
    // Simulate a stale UI event arriving after Esc. Interrupt removed this approval from the live map,
    // so the late allow must be a no-op rather than a capability that outlives its turn.
    controller.resolveApproval(approval.id, "once");
    await tick(100);

    const toolEvents = c.tools.filter((tool) => tool.id === "approval-wait-tool-1");
    expect(toolEvents.filter((tool) => tool.state === "running")).toHaveLength(0);
    expect(toolEvents.filter((tool) => tool.state === "ok" || tool.state === "failed")).toEqual([
      expect.objectContaining({ id: "approval-wait-tool-1", state: "failed" }),
    ]);
    expect(c.messages.filter((message) => message.text.includes("⊘ interrupted"))).toHaveLength(1);
    expect(lifecycle.filter((event) => event.stage === "approval.resolved")).toEqual([
      expect.objectContaining({ stage: "approval.resolved", detail: "deny" }),
    ]);
    expect(c.deltas.join("")).not.toContain("approval-wait fixture completed.");
    await expect(readFile(path.join(workspaceRoot, "approval-wait.txt"), "utf8")).rejects.toThrow();
  }, 30000);

  it("recovers after settled tools without replaying the completed tool", async () => {
    const provider = new ToolThenProviderFailureProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "1"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    const unseen = path.join(workspaceRoot, "report.pdf");
    await writeFile(unseen, "%PDF-1.4 fixture");
    controller.submit(`inspect @${unseen} with a tool, then answer after provider recovery`);

    await vi.waitFor(
      () => {
        expect(c.deltas.join("")).toContain("recovered after provider failure");
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    expect(
      c.tools.filter((tool) => tool.id === "provider-failure-tool-1" && tool.state === "ok"),
    ).toHaveLength(1);
    expect(
      provider.seen.some(
        (request) =>
          request.includes(
            "previous pass ran tools and then the provider failed before a written answer",
          ) &&
          request.includes("inspected-before-failure") &&
          request.includes("Not sent to you: "),
      ),
    ).toBe(true);
    expect(
      c.messages.some((message) => message.text.includes("recovering from completed tool results")),
    ).toBe(true);
  }, 30000);

  it("keeps failed-pass usage when a settled-tool recovery succeeds", async () => {
    const provider = new ToolThenUsageFailureProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "1"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("inspect with a tool and recover while retaining usage");

    await vi.waitFor(
      () => {
        expect(c.deltas.join("")).toContain("recovered usage answer");
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    expect(
      c.status.some((status) => status.inputTokens === 350 && status.outputTokens === 35),
    ).toBe(true);
  }, 30000);

  it("persists failed-turn evidence after a tool settles and the provider fails", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const provider = new ToolThenFailProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "tui-failed-turn",
        "--project",
        "workspace",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("run the tool, then answer");
    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 8_000 },
    );

    let failure: ReturnType<typeof chatFailedTurnOf>;
    await vi.waitFor(
      async () => {
        const records = await sessionStore.list();
        const record = records.find((item) => item.metadata?.chatSessionId === "tui-failed-turn");
        expect(record).toBeDefined();
        const transcript = restoreTranscript(record!);
        failure = chatFailedTurnOf(transcript.at(-1)!);
        expect(failure).toMatchObject({
          error: "provider failed after tool result",
          toolCalls: [
            expect.objectContaining({ id: "tui-failed-turn-tool", name: "terminal_exec" }),
          ],
          toolResults: [
            expect.objectContaining({ id: "tui-failed-turn-tool", name: "terminal_exec" }),
          ],
          outputs: [
            expect.objectContaining({
              id: "tui-failed-turn-tool",
              stdout: expect.stringContaining("failed-turn-stdout"),
            }),
          ],
        });
      },
      { timeout: 10_000 },
    );
    expect(failure).toBeDefined();
  }, 30000);

  it("rolls back a rejected failover and uses the original provider within the remaining budget", async () => {
    const state = { alternateAttempted: false };
    const provider = new BrownoutThenRecoveredAfterAlternateProvider(state);
    const c = collector();
    const requestedUrls: string[] = [];
    const fixtureFetch = (async (input: string | URL | Request) => {
      state.alternateAttempted = true;
      requestedUrls.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ error: { message: "invalid alternate credential" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_HOME: path.join(workspaceRoot, "failover-rollback-home"),
          OPENROUTER_API_KEY: "stale-fixture-key",
        },
      },
      args: ["--model", "fixture", "--max-retries", "2"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("answer after provider recovery");

    await vi.waitFor(
      () => {
        expect(c.deltas.join("")).toContain("original provider recovered after failed alternate");
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );
    expect(requestedUrls.some((url) => url.includes("openrouter"))).toBe(true);
    expect(provider.mainStreamAttempts).toBeGreaterThan(1);
    expect(c.messages.some((message) => message.text.includes("switched to OpenRouter"))).toBe(
      true,
    );
    expect(
      c.messages.some(
        (message) =>
          message.text.includes("automatic failover") && message.text.includes("restored fixture"),
      ),
    ).toBe(true);
    // The rollback names why the alternate failed (its 401), in one line, and never echoes the key it sent.
    expect(
      c.messages
        .filter((message) => message.text.includes("automatic failover"))
        .map((message) => message.text),
    ).toContain(
      "⇄ automatic failover to OpenRouter did not complete (key rejected); restored fixture",
    );
    expect(c.messages.some((message) => message.text.includes("stale-fixture-key"))).toBe(false);
    expect(provider.recoveredToolNames).toContain("view_image");
    expect(
      c.status.filter((status) => status.model === "fixture" && status.providerId === "fixture")
        .length,
    ).toBeGreaterThanOrEqual(2);
    expect(c.status.at(-1)).toMatchObject({ busy: false });
  }, 30000);

  it("restores the original provider and quarantines a rejected credential for later turns", async () => {
    const state = { alternateAttempted: false };
    const provider = new BrownoutThenRecoveredAfterAlternateProvider(state);
    const c = collector();
    let alternateRequests = 0;
    const fixtureFetch = (async () => {
      state.alternateAttempted = true;
      alternateRequests += 1;
      return new Response(JSON.stringify({ error: { message: "invalid alternate credential" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_HOME: path.join(workspaceRoot, "failover-exhaustion-home"),
          OPENROUTER_API_KEY: "stale-fixture-key",
        },
      },
      args: ["--model", "fixture", "--max-retries", "1"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    const answers = (): number =>
      c.deltas.join("").split("original provider recovered after failed alternate").length - 1;
    const failures = (): number =>
      c.messages.filter((message) => message.text.includes("Message failed")).length;
    controller.submit("first turn reaches a rejected alternate");

    // The refused key does not count as one of the two requests, so the original route gets the second one and answers.
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    expect(answers()).toBe(1);
    expect(failures()).toBe(0);
    expect(alternateRequests).toBe(1);
    expect(provider.mainStreamAttempts).toBe(2);
    expect(
      c.messages.filter(
        (message) =>
          message.text.includes("automatic failover") && message.text.includes("restored fixture"),
      ),
    ).toHaveLength(1);

    controller.submit("second turn must use the restored original route");
    await vi.waitFor(
      () => {
        expect(answers()).toBe(2);
        expect(settledTurnCount(c.status)).toBe(2);
      },
      { timeout: 15_000 },
    );
    expect(alternateRequests).toBe(1);
    expect(provider.mainStreamAttempts).toBe(3);
    expect(provider.recoveredToolNames).toContain("view_image");
    expect(
      c.status.filter((status) => status.model === "fixture" && status.providerId === "fixture")
        .length,
    ).toBeGreaterThanOrEqual(2);

    // Brown out the original again. The deterministic 401 alternate is now session-quarantined, so
    // this turn may spend its same-provider retry budget but must not send the stale key again.
    state.alternateAttempted = false;
    controller.submit("third turn must not retry the rejected alternate credential");
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(3), { timeout: 15_000 });
    expect(alternateRequests).toBe(1);
    expect(provider.mainStreamAttempts).toBe(5);
    expect(answers()).toBe(2);
    expect(failures()).toBe(1);
  }, 30000);

  it("names the alternate that refused its model, not the restored original", async () => {
    const provider = new BrownoutThenRecoveredAfterAlternateProvider({ alternateAttempted: false });
    const c = collector();
    let alternateModel: unknown;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: (async (_url: unknown, init?: RequestInit) => {
          if (init?.body === undefined) return new Response("{}", { status: 404 });
          alternateModel = JSON.parse(String(init.body)).model;
          return Response.json(
            { error: { message: `No endpoints found for ${String(alternateModel)}.`, code: 404 } },
            { status: 404 },
          );
        }) as typeof fetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_HOME: path.join(workspaceRoot, "failover-refused-model-home"),
          OPENROUTER_API_KEY: "fixture-key",
        },
      },
      args: ["--model", "fixture", "--max-retries", "1"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("answer me");
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 15_000 });
    const card = c.messages.find((message) => message.text.includes("Message failed"))?.text;
    expect(card).toContain(`OpenRouter has no model "${String(alternateModel)}"`);
    expect(card).not.toContain("fixture");
  }, 30000);

  it("rolls back an applied automatic failover before a direct-submit successor takes ownership", async () => {
    const state = { alternateAttempted: false };
    const provider = new BrownoutThenRecoveredAfterAlternateProvider(state);
    const c = collector();
    let releaseAlternate: () => void = () => {};
    let markAlternateStarted: () => void = () => {};
    const alternateStarted = new Promise<void>((resolve) => {
      markAlternateStarted = resolve;
    });
    const alternateReleased = new Promise<void>((resolve) => {
      releaseAlternate = resolve;
    });
    let alternateRequests = 0;
    const fixtureFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      state.alternateAttempted = true;
      alternateRequests += 1;
      markAlternateStarted();
      await Promise.race([
        alternateReleased,
        new Promise<void>((resolve) => {
          const signal = init?.signal;
          if (signal?.aborted === true) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
      if (init?.signal?.aborted === true) {
        throw Object.assign(new Error("alternate request aborted"), { name: "AbortError" });
      }
      return new Response(JSON.stringify({ error: { message: "invalid alternate credential" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: {
          ...fileOmegaHome(),
          OMEGA_HOME: path.join(workspaceRoot, "failover-supersede-home"),
          OPENROUTER_API_KEY: "stale-fixture-key",
        },
      },
      args: ["--model", "fixture", "--max-retries", "2"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("first turn reaches an in-flight alternate");
    await alternateStarted;

    controller.submit("successor must start on the committed original route");
    await vi.waitFor(
      () => {
        expect(c.deltas.join("")).toContain("original provider recovered after failed alternate");
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );
    releaseAlternate();
    await tick(50);

    expect(alternateRequests).toBe(1);
    expect(
      c.messages.filter(
        (message) =>
          message.text.includes("automatic failover") && message.text.includes("restored fixture"),
      ),
    ).toHaveLength(1);
    const effectiveStatus = c.status.reduce<Partial<TuiStatus>>(
      (merged, patch) => ({ ...merged, ...patch }),
      {},
    );
    expect(effectiveStatus).toMatchObject({ busy: false, model: "fixture", providerId: "fixture" });
  }, 30000);

  it("injects exactly one coverage checklist after research plus material local-file computation", async () => {
    const scriptPath = path.join(workspaceRoot, "analyze-local-input.mjs");
    const inputPath = path.join(workspaceRoot, "attached-table.json");
    await writeFile(
      scriptPath,
      [
        "import { readFileSync } from 'node:fs';",
        "const rows = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
        "process.stdout.write(`rows=${rows.length}\\n`);",
      ].join("\n"),
    );
    await writeFile(inputPath, JSON.stringify([{ id: 1 }, { id: 2 }, { id: 3 }]));
    const provider = new ResearchLocalComputeCoverageProvider(scriptPath, inputPath);
    const c = collector();
    const fixtureFetch = (async () =>
      new Response(JSON.stringify({ context: "independent web context" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "advisory" },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("research the context and transform every row in the attached local table");

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 10_000 },
    );
    expect(provider.computeCoverageRequests).toBe(1);
    expect(provider.computeCoverageInstructions).toHaveLength(1);
    expect(provider.computeCoverageInstructions[0]).toContain(
      "every requested item, operand, range, threshold, and source linkage was actually processed",
    );
    expect(provider.computeCoverageInstructions[0]).toContain("output count and order");
    expect(provider.computeCoverageInstructions[0]).toContain(
      "transformation invariant for every item",
    );
    expect(provider.computeCoverageInstructions[0]).toContain(
      "not a completeness or verification certificate",
    );
    expect(
      c.messages.filter(
        (message) => message.role === "system" && message.text.includes("Compute coverage guard"),
      ),
    ).toHaveLength(1);
    // The turn-progress receipt loop (completion gate, progress/repetition guards, this one) is
    // model-steering copy: /verbose-only in the TUI.
    expect(
      c.messages.find((message) => message.text.includes("Compute coverage guard"))?.verboseOnly,
    ).toBe(true);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("artifact-backed computation observed"),
      ),
    ).toBe(false);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: 3 transformed rows",
    );
  }, 30000);

  it("does not inject compute coverage for a pure local coding turn", async () => {
    const scriptPath = path.join(workspaceRoot, "local-check.mjs");
    await writeFile(scriptPath, "process.stdout.write('local check complete\\n');\n");
    const provider = new TerminalToolProvider(process.execPath, [scriptPath]);
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "enforce" },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("run the local code check and report completion");

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 10_000 },
    );
    expect(c.messages.some((message) => message.text.includes("Compute coverage guard"))).toBe(
      false,
    );
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe("done");
  }, 30000);

  it("keeps observed artifact computation from arming exact-result fidelity", async () => {
    const provider = new ComputedResultFidelityProvider();
    const c = collector();
    const fixtureFetch = (async () =>
      new Response(
        JSON.stringify({
          entities: ["Alpha Republic", "Beta Federation", "Gamma"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "1" },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(
      "fetch the data, compute the qualifying entities, and return the exact labels",
    );

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 10_000 },
    );
    expect(provider.sourceDiversityRequests).toBe(1);
    expect(provider.fidelityRequests).toBe(0);
    expect(provider.fidelityToolCounts).toEqual([]);
    expect(
      c.tools.filter((tool) => tool.id === "fidelity-fetch-1" && tool.state === "ok"),
    ).toHaveLength(1);
    expect(
      c.tools.filter((tool) => tool.id === "fidelity-compute-1" && tool.state === "ok"),
    ).toHaveLength(1);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" && message.text.includes("Computed-result fidelity guard"),
      ),
    ).toBe(false);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("artifact-backed computation observed without certification"),
      ),
    ).toBe(true);
    expect(
      c.messages.some(
        (message) => message.role === "system" && message.text.includes("Compute coverage guard"),
      ),
    ).toBe(false);
    expect(
      c.messages.some((message) => message.text.includes("exact result fidelity requested")),
    ).toBe(false);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: Alpha, Beta Federation, Gamma",
    );
  }, 30000);

  it("does not manufacture fidelity from counted observed result rows", async () => {
    const provider = new ComputedResultFidelityProvider();
    const c = collector();
    const uiEvents: TuiEvent[] = [];
    const fixtureFetch = (async () =>
      new Response(
        JSON.stringify({
          entities: ["Alpha Republic", "Beta Federation", "Gamma"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "1" },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onMessage: (message) => {
        c.handlers.onMessage(message);
        uiEvents.push({ type: "message", message });
      },
      onStreamDelta: (text) => {
        c.handlers.onStreamDelta(text);
        uiEvents.push({ type: "streamDelta", text });
      },
      onStreamEnd: () => {
        uiEvents.push({ type: "streamEnd" });
      },
      onTool: (tool) => {
        c.handlers.onTool(tool);
        uiEvents.push({ type: "tool", tool });
      },
      onApproval: (request) => {
        controller.resolveApproval(request.id, "once");
      },
    };
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(
      "fetch the data, compute the qualifying entities, and return the exact labels",
    );

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 10_000 },
    );
    expect(provider.sourceDiversityRequests).toBe(1);
    expect(provider.fidelityRequests).toBe(0);
    expect(provider.fidelityToolCounts).toEqual([]);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: Alpha, Beta Federation, Gamma",
    );
    let uiState = initialTuiState({
      model: "fixture",
      sandbox: true,
      turn: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costPriced: false,
      bgTasks: 0,
      busy: false,
      statusLabel: "ready",
    });
    // A post-answer audit receipt that lands while the draft is on screen must not erase it.
    const erasedByNotice: string[] = [];
    for (const event of uiEvents) {
      const before = uiState.streaming;
      uiState = applyTuiEvent(uiState, event);
      if (
        event.type === "message" &&
        event.message.role === "system" &&
        before.trim().length > 0 &&
        uiState.streaming.length === 0
      ) {
        erasedByNotice.push(event.message.text);
      }
    }
    expect(
      uiEvents.some((event) => event.type === "message" && event.message.role === "system"),
    ).toBe(true);
    expect(erasedByNotice).toEqual([]);
    expect(uiState.streaming).toBe("");
    expect(uiState.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "FINAL ANSWER: Alpha, Beta Federation, Gamma",
    );
    expect(
      uiState.messages.filter(
        (message) => message.role === "assistant" && message.text.includes("FINAL ANSWER"),
      ),
    ).toHaveLength(1);
  }, 30000);

  it("does not reopen tools for source diversity after the retrieval deadline", async () => {
    const provider = new RetrievalDeadlineDiversityProvider();
    const c = collector();
    const fixtureFetch = (async () =>
      new Response(JSON.stringify({ values: [1, 2, 3] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        fetch: fixtureFetch,
        env: { ...fileOmegaHome(), OMEGA_TOOL_REPETITION_GUARD: "1" },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("collect material and provide the best supported response");

    await vi.waitFor(
      () => {
        expect(settledTurnCount(c.status)).toBe(1);
      },
      { timeout: 15_000 },
    );
    expect(provider.finalizationRequests).toBe(1);
    expect(provider.sourceDiversityRequests).toBe(0);
    expect(
      c.tools.filter(
        (tool) =>
          tool.id.startsWith("deadline-read-") && (tool.state === "ok" || tool.state === "failed"),
      ),
    ).toHaveLength(8);
    expect([
      ...new Set(
        c.tools.filter((tool) => tool.id.startsWith("deadline-read-")).map((tool) => tool.id),
      ),
    ]).toHaveLength(8);
    expect(c.tools.some((tool) => tool.id === "deadline-forbidden-reopen")).toBe(false);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" &&
          message.text.includes("no tools-enabled continuation was opened"),
      ),
    ).toBe(true);
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "BEST EFFORT: retained material; independent confirmation remains unresolved.",
    );
  }, 30000);

  it("does not credit a pre-failure tool result as output from the recovered current pass", () => {
    const completedBeforeFailure: ToolResult = {
      id: "mutating-tool-result",
      name: "terminal_exec",
      ok: true,
      content: { changed: true },
    };
    const recoveredPassResult: ToolResult = {
      id: "recovery-read-result",
      name: "file_read",
      ok: true,
      content: { observed: true },
    };

    expect(mergeRecoveredToolResults([completedBeforeFailure], [recoveredPassResult])).toEqual([
      recoveredPassResult,
    ]);
    expect(mergeRecoveredToolResults([completedBeforeFailure], [])).toEqual([]);
  });

  it("makes post-tool provider recovery structurally no-tool when a hostile provider requests the same mutation", async () => {
    const sideEffectFile = path.join(workspaceRoot, "hostile-recovery-side-effect.txt");
    const provider = new HostileToolReplayRecoveryProvider(sideEffectFile);
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "1"],
      workspaceRoot,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("perform one mutation, then recover from a provider failure");

    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 8_000 },
    );
    expect(await readFile(sideEffectFile, "utf8")).toBe("x");
    expect(
      c.tools.filter((tool) => tool.id === "hostile-replay-tool-1" && tool.state === "ok"),
    ).toHaveLength(1);
    expect(provider.recoveryToolCounts).toEqual([0]);
  }, 30000);

  it("publishes a fast read-only sibling at physical settlement and does not repaint it on interrupt", async () => {
    await writeFile(path.join(workspaceRoot, "fast-read.txt"), "settled before the slow sibling\n");
    let releaseSearch = (): void => {};
    const searchRelease = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });
    // Both may run beside other reads. `file_read` runs alone in a chat.
    const memory = new InMemoryMemoryStore();
    const search = memory.search.bind(memory);
    const slowSearch = vi.fn();
    vi.spyOn(memory, "search").mockImplementation(async (query) => {
      if (query.text !== "controlled slow fixture") return search(query);
      slowSearch();
      await searchRelease;
      return [];
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new ParallelReadOnlySettlementProvider(),
        memory,
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("run the controlled parallel reads");

    await vi.waitFor(() => expect(slowSearch).toHaveBeenCalled(), { timeout: 5_000 });
    await vi.waitFor(
      () =>
        expect(c.tools.some((tool) => tool.id === "fast-read" && tool.state === "ok")).toBe(true),
      { timeout: 5_000 },
    );
    expect(
      c.tools.some(
        (tool) => tool.id === "slow-search" && (tool.state === "ok" || tool.state === "failed"),
      ),
    ).toBe(false);
    expect(settledTurnCount(c.status)).toBe(0);

    controller.interrupt();
    await tick(80);
    releaseSearch();
    await tick(80);

    const fastTerminalEvents = c.tools.filter(
      (tool) => tool.id === "fast-read" && (tool.state === "ok" || tool.state === "failed"),
    );
    expect(fastTerminalEvents).toEqual([expect.objectContaining({ id: "fast-read", state: "ok" })]);
    expect(
      c.messages.some(
        (message) =>
          message.text.includes("stopped 1 running tool call") &&
          message.text.includes("dropped 1 result that came too late") &&
          !message.text.includes("kept"),
      ),
    ).toBe(true);
  }, 30000);

  it("settles a streamed but unexecuted tool exactly once when the provider fails", async () => {
    const sideEffectFile = path.join(workspaceRoot, "unsettled-tool-must-not-run.txt");
    const provider = new UnsettledToolThenProviderFailureProvider(sideEffectFile);
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("start a tool, then fail before it settles");

    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 8_000 },
    );
    expect(provider.recoveryRequests).toBe(0);
    expect(c.deltas.join("")).not.toContain("unsafe recovery");
    const toolEvents = c.tools.filter((tool) => tool.id === "unsettled-tool-1");
    expect(toolEvents.filter((tool) => tool.state === "queued")).toHaveLength(1);
    expect(toolEvents.filter((tool) => tool.state === "running")).toHaveLength(0);
    expect(toolEvents.filter((tool) => tool.state === "ok" || tool.state === "failed")).toEqual([
      expect.objectContaining({ id: "unsettled-tool-1", state: "failed" }),
    ]);
    await expect(readFile(sideEffectFile, "utf8")).rejects.toThrow();
  }, 30000);

  it("settles a streamed but unexecuted tool exactly once when the turn is interrupted", async () => {
    const sideEffectFile = path.join(workspaceRoot, "interrupted-tool-must-not-run.txt");
    const provider = new StreamedToolUntilAbortProvider(sideEffectFile);
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("stream a tool plan and wait");

    await provider.planned;
    await vi.waitFor(
      () =>
        expect(
          c.tools.some(
            (tool) => tool.id === "abort-before-execution-tool-1" && tool.state === "queued",
          ),
        ).toBe(true),
      { timeout: 5_000 },
    );
    controller.interrupt();
    await tick(80);

    const toolEvents = c.tools.filter((tool) => tool.id === "abort-before-execution-tool-1");
    expect(toolEvents.filter((tool) => tool.state === "running")).toHaveLength(0);
    expect(toolEvents.filter((tool) => tool.state === "ok" || tool.state === "failed")).toEqual([
      expect.objectContaining({ id: "abort-before-execution-tool-1", state: "failed" }),
    ]);
    expect(
      c.messages.some(
        (message) =>
          message.text.includes("stopped 1 running tool call") && !message.text.includes("kept"),
      ),
    ).toBe(true);
    await expect(readFile(sideEffectFile, "utf8")).rejects.toThrow();
  }, 30000);

  it("recovers a transient provider stream failure in place without a whole-turn retry", async () => {
    const provider = new TransientThenReplyProvider();
    const c = collector();
    // How many status frames had landed when the recovered answer began to stream.
    let framesAtFirstDelta = -1;
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onStreamDelta: (text) => {
        if (framesAtFirstDelta < 0) framesAtFirstDelta = c.status.length;
        c.handlers.onStreamDelta(text);
      },
    };
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto", "--max-retries", "1"],
      workspaceRoot,
    });

    await controller.start(handlers);
    controller.submit("recover this provider call");

    await vi.waitFor(() => expect(c.deltas.join("")).toContain("provider retry recovered"), {
      timeout: 5_000,
    });
    expect(provider.mainStreamAttempts).toBe(2);
    // The in-place recovery is a TRANSPORT retry (nothing re-runs), so it is named as a reconnect —
    // never with the whole-turn "↻ retrying" label, which means tools may run again.
    expect(c.status.some((status) => status.statusLabel?.startsWith("↻ retrying"))).toBe(false);
    const labelsBeforeAnswer = c.status
      .slice(0, framesAtFirstDelta)
      .map((status) => status.statusLabel)
      .filter((label): label is string => typeof label === "string");
    expect(
      labelsBeforeAnswer.some((label) =>
        label.startsWith("↻ reconnecting 1/1 — network error, waiting"),
      ),
    ).toBe(true);
    // ...and the backoff line is taken down before the recovered answer streams under it.
    expect(labelsBeforeAnswer.at(-1)).not.toMatch(/^↻ reconnecting/);
  }, 30000);

  it("does not retry an authentication failure at the provider boundary", async () => {
    const provider = new AuthFailureProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto", "--max-retries", "2"],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.submit("fail authentication");

    await vi.waitFor(
      () => expect(c.messages.some((message) => message.text.includes("TUI-TURN-001"))).toBe(true),
      {
        timeout: 5_000,
      },
    );
    expect(provider.mainStreamAttempts).toBe(1);
    expect(c.status.some((status) => status.statusLabel?.startsWith("↻ retrying"))).toBe(false);
  }, 30000);

  it("never replays a TUI stream after model-visible output", async () => {
    const provider = new OutputThenTransportFailureProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto", "--max-retries", "1"],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    controller.submit("do not replay output");

    await vi.waitFor(() => expect(provider.visibleOutputEmitted).toBe(true), { timeout: 5_000 });
    await vi.waitFor(() => expect(provider.mainStreamAttempts).toBe(1), { timeout: 5_000 });
  }, 30000);

  it("keeps transient retries provider-bound after a live rebind", async () => {
    const providersFile = path.join(workspaceRoot, "providers.json");
    await writeFile(
      providersFile,
      `${JSON.stringify({
        providers: [
          {
            id: "retry-local",
            label: "Retry Local",
            kind: "openai-compatible",
            baseUrl: "https://retry-local.test/v1",
            apiKeyEnv: "RETRY_LOCAL_KEY",
            defaultModel: "retry-local-model",
            models: ["retry-local-model"],
          },
        ],
      })}\n`,
    );
    let reboundStreamAttempts = 0;
    let reboundMessages = "";
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        readonly stream?: boolean;
        readonly messages?: readonly { readonly content?: unknown }[];
      };
      const serialized = JSON.stringify(body.messages ?? []);
      const verifier =
        serialized.includes("verification-contract extractor") ||
        serialized.includes("ADVERSARIAL VERIFIER");
      if (!verifier) {
        reboundMessages = serialized;
        reboundStreamAttempts += 1;
        if (reboundStreamAttempts === 1) {
          throw Object.assign(new Error("connection refused"), {
            code: "ECONNREFUSED",
            replaySafe: true,
          });
        }
      }
      const content = verifier ? HARNESS_SKEPTIC_RESPONSE.content : "rebound provider recovered";
      if (body.stream === true) {
        const event = {
          id: "chatcmpl-rebind",
          model: "retry-local-model",
          choices: [{ index: 0, delta: { content }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ choices: [{ message: { content } }] });
    }) as typeof fetch;
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("initial provider"),
        env: {
          ...process.env,
          OMEGA_PROVIDERS_FILE: providersFile,
          RETRY_LOCAL_KEY: "retry-local-test-key",
        } as NodeJS.ProcessEnv,
        fetch: fetchImpl,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--no-society-auto", "--max-retries", "1"],
      workspaceRoot,
    });

    await controller.start(c.handlers);
    const switched = await controller.switchModel?.("retry-local", "retry-local-model");
    expect(switched).toMatchObject({
      ok: true,
      liveRebound: true,
    });
    controller.submit("use the rebound provider");

    await vi.waitFor(() => expect(c.deltas.join("")).toContain("rebound provider recovered"), {
      timeout: 5_000,
    });
    expect(reboundStreamAttempts).toBe(2);
    // The guidance goes out in its short form (deferred-tools-provider.ts), once.
    expect(reboundMessages.split(JSON.stringify(SHORT_COMPLETION_GUIDANCE).slice(1, -1))).toHaveLength(2);
    expect(reboundMessages).not.toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
    // Retried in place by the REBOUND provider's own transport wrapper: a reconnect, not a turn retry.
    expect(c.status.some((status) => status.statusLabel?.startsWith("↻ retrying"))).toBe(false);
    expect(
      c.status.some((status) =>
        status.statusLabel?.startsWith("↻ reconnecting 1/1 — network error"),
      ),
    ).toBe(true);
  }, 30000);

  it("downgrades view_image inventory and prior pixel history on a live Chat Completions rebind", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-view-image-rebind-down-"));
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      await writeFile(path.join(dir, "pixel.png"), png);
      const providersFile = path.join(dir, "providers.json");
      await writeFile(
        providersFile,
        `${JSON.stringify({
          providers: [
            {
              id: "text-only-local",
              label: "Text Only Local",
              kind: "openai-compatible",
              baseUrl: "https://text-only-local.test/v1",
              apiKeyEnv: "TEXT_ONLY_LOCAL_KEY",
              defaultModel: "text-only-model",
              models: ["text-only-model"],
            },
          ],
        })}\n`,
      );
      type DowngradedBody = {
        readonly messages?: readonly Record<string, unknown>[];
        readonly tools?: readonly { readonly function?: { readonly name?: string } }[];
        readonly stream?: boolean;
      };
      const downgradedBodies: DowngradedBody[] = [];
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as DowngradedBody;
        const serialized = JSON.stringify(body.messages ?? []);
        const verifier =
          serialized.includes("verification-contract extractor") ||
          serialized.includes("ADVERSARIAL VERIFIER");
        if (!verifier) downgradedBodies.push(body);
        const content = verifier
          ? HARNESS_SKEPTIC_RESPONSE.content
          : "DOWNGRADED_IMAGE_HISTORY_SAFE";
        if (body.stream === true) {
          const event = {
            id: "chatcmpl-image-downgrade",
            model: "text-only-model",
            choices: [{ index: 0, delta: { content }, finish_reason: "stop" }],
          };
          return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({ choices: [{ message: { content } }] });
      }) as typeof fetch;
      const initialProvider = new ViewImageRoundTripProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: initialProvider,
          env: {
            ...process.env,
            OMEGA_PROVIDERS_FILE: providersFile,
            TEXT_ONLY_LOCAL_KEY: "text-only-local-test-key",
          } as NodeJS.ProcessEnv,
          fetch: fetchImpl,
          memory: new InMemoryMemoryStore(),
          workspace: dir,
        },
        args: ["--model", "fixture", "--no-society-auto"],
        workspaceRoot: dir,
      });

      await controller.start(c.handlers);
      controller.submit("Inspect pixel.png first.");
      await vi.waitFor(() => expect(c.deltas.join("")).toContain("LOCAL_IMAGE_PIXELS_VISIBLE"), {
        timeout: 8_000,
      });
      expect(initialProvider.toolWasExposed).toBe(true);
      // Streamed pixels arrive before the owning turn settles; rebind only after its ready frame.
      await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 8_000 });

      await expect(
        controller.switchModel?.("text-only-local", "text-only-model"),
      ).resolves.toMatchObject({
        ok: true,
        liveRebound: true,
      });
      controller.submit("Continue after the provider downgrade.");
      await vi.waitFor(() => expect(c.deltas.join("")).toContain("DOWNGRADED_IMAGE_HISTORY_SAFE"), {
        timeout: 8_000,
      });
      await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(2), { timeout: 8_000 });

      expect(downgradedBodies.length).toBeGreaterThan(0);
      expect(
        downgradedBodies.every(
          (body) => !body.tools?.some((tool) => tool.function?.name === "view_image"),
        ),
      ).toBe(true);
      const bodyWithPriorImage = downgradedBodies.find((body) =>
        body.messages?.some(
          (message) => message.role === "tool" && message.tool_call_id === "view-image-round-trip",
        ),
      );
      const priorImageResult = bodyWithPriorImage?.messages?.find(
        (message) => message.role === "tool" && message.tool_call_id === "view-image-round-trip",
      );
      // Completed TUI turns retain the accepted user/assistant conversation, not internal tool
      // turns. If a transport path does replay that tool result, it must be projected to text;
      // otherwise absence itself proves the prior pixels never crossed the rebind boundary.
      if (priorImageResult !== undefined) {
        expect(typeof priorImageResult.content).toBe("string");
        expect(priorImageResult.content).toContain(
          "[image:image/png omitted: unsupported transport]",
        );
      }
      expect(
        downgradedBodies.every(
          (body) =>
            body.messages?.every(
              (message) => message.role !== "tool" || typeof message.content === "string",
            ) ?? true,
        ),
      ).toBe(true);
      expect(
        downgradedBodies.every((body) => !JSON.stringify(body).includes(png.toString("base64"))),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);

  it("rejects mocked transport and isolation authority before writing a release witness", async () => {
    const runtimeWitness = path.join(workspaceRoot, "runtime-limits.json");
    stubTerminalBenchReleaseHostEnv({
      TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH: runtimeWitness,
    });

    expect(() =>
      createLiveTuiController({
        io: {
          fetch: async () => Response.json({}),
          memory: new InMemoryMemoryStore(),
          workspace: workspaceRoot,
        },
        args: ["--backend", "openai", "--model", "gpt-5.6-terra"],
        workspaceRoot,
        hardIsolationPreflight: preflightedDockerIsolation,
      }),
    ).toThrow("rejects caller-injected environment, provider, transport, or isolation authority");
    await expect(readFile(runtimeWitness, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("refuses an API-key OpenAI route before an exact-release provider request", async () => {
    const controlRoot = await mkdtemp(path.join(tmpdir(), "omega-terra-api-key-refusal-"));
    const witness = path.join(controlRoot, "runtime-limits.json");
    const apiKey = "sk-release-api-key-must-not-run";
    stubTerminalBenchReleaseHostEnv({
      OMEGA_HOME: path.join(controlRoot, "omega-home"),
      TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH: witness,
    });
    await new OmegaConnectStore({ env: process.env }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(apiKey, "test-openai-api-key"),
      source: "login",
    });
    let fetchCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls += 1;
      return Response.json({});
    });
    const c = collector();
    const lifecycle: LiveControllerLifecycleEvent[] = [];
    const controller = createLiveTuiController({
      io: {
        workspace: workspaceRoot,
        memory: new InMemoryMemoryStore(),
      },
      args: [
        "--backend",
        "openai",
        "--model",
        "gpt-5.6-terra",
        "--solo",
        "--session",
        "terra-api-key-session",
        "--project",
        "terra-api-key-project",
      ],
      workspaceRoot,
      onLifecycleEvent: (event) => lifecycle.push(event),
    });
    try {
      await controller.start(c.handlers);
      expect(c.status.some((status) => status.statusLabel === "error")).toBe(true);
      await expect(readFile(witness, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(fetchCalls).toBe(0);
      expect(c.messages.some((message) => message.text.includes("TUI-STARTUP-002"))).toBe(true);
      expect(lifecycle).toContainEqual(
        expect.objectContaining({
          stage: "startup.error",
          detail: expect.stringContaining("requires active OpenAI OAuth"),
        }),
      );
      expect(c.messages.map((message) => message.text).join("\n")).not.toContain(apiKey);
    } finally {
      await controller.shutdown?.();
      fetchSpy.mockRestore();
      await rm(controlRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);
  it("does not write parity evidence when the controller run fails", async () => {
    const evidenceOut = path.join(workspaceRoot, "parity", "failed.json");
    const failingProvider: ModelProvider = {
      id: "failing-provider",
      supports: ["text"],
      async generate() {
        throw new Error("401 provider failure");
      },
      async *stream() {
        throw new Error("401 provider failure");
      },
    };
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: failingProvider,
        env: { ...process.env, OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: evidenceOut },
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "failing-provider"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("fail before completion");
    await vi.waitFor(
      () => expect(c.messages.some((message) => message.text.includes("TUI-TURN-001"))).toBe(true),
      {
        timeout: 5_000,
      },
    );
    await expect(readFile(evidenceOut, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  }, 30000);

  it("names the cause of a failed turn on screen with no lifecycle observer configured", async () => {
    // Regression: TUI-TURN-001 used to render a fixed, cause-free sentence and DROP the exception.
    // `onLifecycleEvent` is an optional embedding hook, so a normal launch recorded nothing at all
    // and no operator could diagnose any TUI failure.
    const secret = "sk-ant-turn-cause-secret-424242";
    const failingProvider: ModelProvider = {
      id: "cause-provider",
      supports: ["text"],
      async generate() {
        throw new Error(`upstream refused: Bearer ${secret} at /Users/alice/.omega/connect.json`);
      },
      async *stream() {
        throw new Error(`upstream refused: Bearer ${secret} at /Users/alice/.omega/connect.json`);
      },
    };
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: failingProvider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "cause-provider"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("surface the real cause");

    await vi.waitFor(
      () => expect(c.messages.some((message) => message.text.includes("TUI-TURN-001"))).toBe(true),
      {
        timeout: 5_000,
      },
    );
    const failure = c.messages.find((message) => message.text.includes("TUI-TURN-001"))!.text;
    expect(failure).toContain("Details withheld.");
    expect(failure).not.toContain("upstream refused");
    expect(failure).not.toContain(secret);
    expect(failure).not.toContain("/Users/alice/.omega/connect.json");
  }, 30000);

  it("a 401 turn failure names the credential miss and points at /login", async () => {
    const failingProvider: ModelProvider = {
      id: "auth-provider",
      supports: ["text"],
      async generate() {
        throw new Error("401 Unauthorized: invalid api key");
      },
      async *stream() {
        throw new Error("401 Unauthorized: invalid api key");
      },
    };
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: failingProvider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "auth-provider"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("need a real next step");

    await vi.waitFor(
      () => expect(c.messages.some((message) => message.text.includes("TUI-TURN-001"))).toBe(true),
      {
        timeout: 5_000,
      },
    );
    const failure = c.messages.find((message) => message.text.includes("TUI-TURN-001"))!.text;
    expect(failure).toContain("rejected the current credential");
    expect(failure).toContain("/login");
    expect(failure).not.toContain("Check the connection and configuration");
  }, 30000);

  it("queues a late steer as a follow-up instead of leaking it into a later turn", async () => {
    const provider = new LateSteerProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("finish without tools while I steer late");
    await provider.firstDeltaReached;

    const steerable = controller as typeof controller & {
      steer: (text: string, display?: string) => { registered: boolean; receipt: string };
      turnQueue: {
        snapshot: () => { items: readonly { input: string }[] };
        shiftNext: () => { payload: string; display: string; echoOnDrain?: false } | undefined;
      };
    };
    expect(steerable.steer("LATE_STEER_CORRECTION")).toMatchObject({ registered: true });
    provider.releaseFirstTurn();

    await vi.waitFor(
      () =>
        expect(
          c.messages.some(
            (message) =>
              message.text ===
              "The answer was done before Omega read this. It goes as a message of its own.",
          ),
        ).toBe(true),
      { timeout: 4_000 },
    );
    expect(steerable.turnQueue.snapshot().items.map((item) => item.input)).toEqual([
      "LATE_STEER_CORRECTION",
    ]);

    const next = steerable.turnQueue.shiftNext();
    expect(next).toMatchObject({ payload: "LATE_STEER_CORRECTION", echoOnDrain: false });
    controller.submit(next!.payload);
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("LATE_STEER_FOLLOWUP_DONE"), {
      timeout: 4_000,
    });

    expect(provider.seen).toHaveLength(2);
    expect(provider.seen[1]).toContain("LATE_STEER_CORRECTION");
    expect(provider.seen[1]).not.toContain("[steering]");
  }, 30000);

  it("exposes framework_status to the live model tool list on the full surface, and defers it by default", async () => {
    // Default core surface: the status organs stay registered and executable but are loaded on demand.
    const lean = new CapturingProvider();
    const leanCollector = collector();
    const leanController = createLiveTuiController({
      io: { provider: lean, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    await leanController.start(leanCollector.handlers);
    leanController.submit("hi");
    await vi.waitFor(() => expect(lean.seen.length).toBeGreaterThan(0), { timeout: 2_000 });
    const leanRequest = JSON.parse(lean.seen[0]!) as {
      readonly agent: { readonly tools?: readonly string[] };
      readonly tools?: readonly { readonly name?: string }[];
    };
    expect(leanRequest.tools?.map((tool) => tool.name)).not.toContain("framework_status");
    expect(leanRequest.agent.tools).toEqual(
      expect.arrayContaining(["framework_status", "workflow_status"]),
    );
    await shutdownTestControllers(workspaceRoot);

    // The opt-out is unstubbed in `finally`: a failed assertion must not leak the full surface into
    // every later test in this file and hide a default-surface regression.
    vi.stubEnv("OMEGA_CHAT_TOOL_SURFACE", "full");
    try {
      const provider = new CapturingProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
        args: ["--model", "fixture", "--no-society-auto"],
        workspaceRoot,
      });
      await controller.start(c.handlers);
      controller.submit("hi");

      await vi.waitFor(() => expect(provider.seen.length).toBeGreaterThan(0), { timeout: 2_000 });
      const request = JSON.parse(provider.seen[0]!) as {
        readonly tools?: readonly { readonly name?: string }[];
      };
      expect(request.tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "organism_status",
          "framework_status",
          "harness_status",
          "workflow_status",
          "society_status",
          "tooling_status",
        ]),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30000);

  // X-6 (b) — END-TO-END: the per-run tool accumulator reaches the MODEL. Turn 1 runs a tool; turn 2
  // asks for status, the model calls `harness_status`, and the receipt it gets back carries this
  // session's real run ledger — including the tool the PREVIOUS turn ran, which is exactly what the
  // core runtime's own accumulator could never tell it.
  it("offers this session's run ledger to the model when it asks for status on a later turn", async () => {
    const provider = new StatusFollowUpProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: [
        "--model",
        "fixture",
        "--session",
        "live-run-ledger",
        "--project",
        "workspace",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    await controller.start(c.handlers);

    controller.submit("look at the tooling");
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBeGreaterThanOrEqual(1), {
      timeout: 20_000,
    });

    controller.submit("what is the status");
    const request = await vi.waitFor(
      () => {
        // The tool DESCRIPTION mentions `thisRun`, so match on the ledger's own protocol id — that
        // string can only come from an executed `harness_status` result carried back to the model.
        const seen = provider.seen.find((raw) => raw.includes("omega-chat-run-activity/v0"));
        expect(seen, "the model received a request carrying the run ledger").toBeDefined();
        return seen!;
      },
      { timeout: 20_000 },
    );

    // The ledger reached the model, and it describes the REAL run: the previous turn's tool call.
    expect(request).toContain("omega-chat-run-activity/v0");
    expect(request).toContain("tooling_status");
    expect(request).toContain("recentTurns");
    // Not the "this surface does not report live run activity" fallback.
    expect(request).not.toContain("does not report live run activity");
  }, 60000);

  it("keeps a signal-heavy coding turn off the organism task tree by default", async () => {
    const provider = new CapturingProvider();
    const c = collector();
    const approvals: unknown[] = [];
    const prompt =
      "Inspect the memory and MCP tool seams, wire chat runtime modules, and add acceptance tests.";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(prompt);
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt !== undefined &&
              s.workflowReceipt.execution.taskTree.expected === false,
          ),
        ).toBe(true),
      { timeout: 20_000 },
    );

    const receipt = c.status
      .map((s) => s.workflowReceipt)
      .filter((r) => r !== undefined)
      .at(-1)!;
    expect(receipt.routeMode).toBe("auto");
    expect(receipt.routeControl).toBe(false);
    expect(receipt.classifier.route).toBe("direct");
    // The signals are still receipted, with what they would have decided.
    expect(receipt.classifier.signalRoute).toBe("organism");
    expect(receipt.classifier.signals).toEqual(
      expect.arrayContaining(["tests, verification, or review"]),
    );
    expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(false);
    expect(
      c.tools.some((tool) => tool.name === "run_task_tree" || tool.name === "organism_status"),
    ).toBe(false);
    expect(approvals).toHaveLength(0);
    expect(provider.seen.some((request) => request.includes("OMEGA_WORKFLOW_ROUTE_CONTROL"))).toBe(
      false,
    );
  }, 30000);

  it("keeps /workflow organism on the elastic task-tree entry for a signal-heavy turn with signal auto-routing off", async () => {
    // Default env: signal auto-routing is off. The operator's /workflow organism is itself the opt-in,
    // so the turn must take the same elastic task-tree entry as line mode and as base 953e42b1.
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", "0");
    vi.stubEnv("OMEGA_CHAT_VERIFY_RETRIES", "1"); // the route is read from the request of the check
    const provider = new CapturingProvider();
    const c = collector();
    const prompt =
      "Inspect the memory and MCP tool seams, wire chat runtime modules, and add acceptance tests.";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("organism");
    controller.submit(prompt);
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt?.routeMode === "organism" &&
              s.workflowReceipt.execution.taskTree.toolCalled === true,
          ),
        ).toBe(true),
      { timeout: 20_000 },
    );

    // The transient route control the model saw, and the route run_task_tree actually ran with.
    const controlRoutes = provider.seen.flatMap((raw) =>
      [...raw.matchAll(/taskTreeRoute\\":\\"(\w+)/gu)].map((m) => m[1]),
    );
    expect(controlRoutes.length).toBeGreaterThan(0);
    expect(new Set(controlRoutes)).toEqual(new Set(["elastic"]));
    const treeRoutes = c.tools
      .filter((tool) => tool.name === "run_task_tree" && tool.raw !== undefined)
      .flatMap((tool) => [...tool.raw!.matchAll(/"route": "(\w+)"/gu)].map((m) => m[1]));
    expect(treeRoutes.length).toBeGreaterThan(0);
    expect(new Set(treeRoutes)).toEqual(new Set(["elastic"]));
    const receipt = c.status
      .map((s) => s.workflowReceipt)
      .filter((r) => r !== undefined)
      .at(-1)!;
    expect(receipt).toMatchObject({
      routeMode: "organism",
      source: "operator",
      routeControl: true,
    });
    expect(receipt.classifier.route).toBe("organism");
    expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(true);
    expect(c.status.some((s) => s.workflow?.label === "elastic task-tree route")).toBe(true);
  }, 30000);

  it("steers complex turns through the organism workflow with a transient developer run_task_tree instruction when signal auto-routing is opted in", async () => {
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", "1");
    const provider = new CapturingProvider();
    const c = collector();
    const prompt =
      "Inspect the memory and MCP tool seams, wire chat runtime modules, and add acceptance tests.";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    const approvals: unknown[] = [];
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(prompt);
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt?.routeMode === "organism" &&
              s.workflowReceipt.execution.suggestedTool === "run_task_tree" &&
              s.workflowReceipt.execution.taskTree.toolCalled === true,
          ),
        ).toBe(true),
      { timeout: 20_000 },
    );

    const organism = c.status.find((s) => s.workflow?.mode === "organism")?.workflow;
    expect(organism).toMatchObject({
      mode: "organism",
      label: "organism via run_task_tree (auto)",
      suggestedTool: "run_task_tree",
    });
    expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(true);
    expect(organism?.signals).toEqual(
      expect.arrayContaining([
        "multi-file or cross-component implementation",
        "tests, verification, or review",
        "memory, tool, MCP, platform, or society integration",
      ]),
    );
    expect(
      approvals.length,
      "auto organism route should enter the approval-gated run_task_tree path",
    ).toBeGreaterThan(0);
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(true);
    expect(
      c.status.some(
        (s) =>
          s.workflowReceipt?.routeMode === "organism" &&
          s.workflowReceipt.execution.suggestedTool === "run_task_tree" &&
          s.workflowReceipt.execution.taskTree.toolCalled === true,
      ),
    ).toBe(true);
  }, 30000);

  it("keeps progress and pause prompts on a status inspection path where the person lets words choose the way", async () => {
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", "1");
    const provider = new CapturingProvider();
    const c = collector();
    const approvals: unknown[] = [];
    const prompt =
      "What's the progress? Should we wait for the run to complete, or are we continuing a new thing?";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(prompt);

    await vi.waitFor(() => expect(provider.seen.length).toBeGreaterThan(0), { timeout: 2_000 });
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt?.routeMode === "auto" &&
              s.workflowReceipt.routeControl === false &&
              s.workflowReceipt.execution.taskTree.toolCalled === false,
          ),
        ).toBe(true),
      { timeout: 2_000 },
    );

    const request = JSON.parse(provider.seen[0]!) as {
      readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
    };
    const statusControl = request.messages?.find(
      (message) =>
        message.role === "developer" &&
        String(message.content).includes(CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX),
    );
    expect(statusControl?.content).toEqual(
      expect.stringContaining("read-only progress/status/pause turn"),
    );
    expect(statusControl?.content).toEqual(expect.stringContaining("workflow_status first"));
    expect(statusControl?.content).toEqual(expect.stringContaining("Do not call run_task_tree"));
    expect(
      c.status.some((s) => s.workflow?.mode === "direct" && s.workflow.signalCount === 0),
    ).toBe(true);
    expect(approvals).toHaveLength(0);
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(false);
  }, 30000);

  it("inspects receipts first for a failure diagnosis prompt where the person lets words choose the way", async () => {
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", "1");
    const provider = new CapturingProvider();
    const c = collector();
    const approvals: unknown[] = [];
    const prompt = "How to solve for the failure? Or should we wait for the run to complete?";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(prompt);

    await vi.waitFor(() => expect(provider.seen.length).toBeGreaterThan(0), { timeout: 2_000 });
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt?.routeMode === "auto" &&
              s.workflowReceipt.routeControl === false &&
              s.workflowReceipt.execution.taskTree.toolCalled === false,
          ),
        ).toBe(true),
      { timeout: 2_000 },
    );

    const request = JSON.parse(provider.seen[0]!) as {
      readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
    };
    const statusControl = request.messages?.find(
      (message) =>
        message.role === "developer" &&
        String(message.content).includes(CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX),
    );
    expect(statusControl?.content).toEqual(expect.stringContaining('"focus":"failure_diagnosis"'));
    expect(statusControl?.content).toEqual(expect.stringContaining("Failure diagnosis focus"));
    expect(statusControl?.content).toEqual(expect.stringContaining("failed, blocked, or waiting"));
    expect(c.status.some((s) => s.workflow?.mode === "direct")).toBe(true);
    expect(approvals).toHaveLength(0);
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(false);
  }, 30000);

  it("leaves a prompt that names an elastic society to the model on the default route: its words start nothing", async () => {
    const provider = new CapturingProvider();
    const c = collector();
    const approvals: unknown[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(FRONTIER_ORGANISM_PROMPT);

    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), {
      timeout: 20_000,
    });

    expect(provider.seen[0]).toContain("tool_search");
    expect(
      c.status.some(
        (s) => s.workflow?.mode === "organism" || s.workflow?.suggestedTool !== undefined,
      ),
    ).toBe(false);
    expect(latestTaskTreeWorkflowReceipt(c.status)).toBeUndefined();
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(false);
    expect(approvals).toEqual([]);
  }, 30000);

  it("routes frontier chat-OS prompts through organism task-tree from the TUI submit path", async () => {
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", "1"); // the opt-in that lets words choose the route
    const provider = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    const approvals: unknown[] = [];
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit(FRONTIER_ORGANISM_PROMPT);

    await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
      timeout: 20_000,
    });

    const receipt = latestTaskTreeWorkflowReceipt(c.status);
    expect(receipt).toMatchObject({
      routeMode: "organism",
      source: "classifier",
      routeControl: true,
      taskTreeRoute: "auto",
      classifier: {
        route: "organism",
        suggestedTool: "run_task_tree",
        signals: expect.arrayContaining([
          "memory, tool, MCP, platform, or society integration",
          "frontier autonomous chat-system work",
        ]),
      },
      execution: {
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
        },
      },
    });
    expect(
      c.status.some(
        (s) =>
          s.workflow?.mode === "organism" &&
          s.workflow.suggestedTool === "run_task_tree" &&
          s.workflow.signals?.includes("frontier autonomous chat-system work") === true,
      ),
    ).toBe(true);
    expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(true);
    // F3 — the prompt explicitly asks for task distribution + elastic society, so Omega's own
    // orchestration runs without a per-call card (lane edits and shell commands stay gated).
    expect(
      orchestrationCards(approvals),
      "explicitly requested orchestration is not re-asked",
    ).toEqual([]);
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(true);
  }, 30000);

  it("honors explicit organism workflow override with a transient run_task_tree hint", async () => {
    const provider = new CapturingProvider();
    const c = collector();
    const prompt = "Refactor the workflow routing controls into reusable components.";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("organism");
    expect(controller.workflowMode?.()).toBe("organism");
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    controller.submit(prompt);
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt?.routeMode === "organism" &&
              s.workflowReceipt.execution.suggestedTool === "run_task_tree" &&
              s.workflowReceipt.execution.taskTree.toolCalled === true,
          ),
        ).toBe(true),
      { timeout: 20_000 },
    );

    expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(true);
    expect(
      c.status.some(
        (s) => s.workflow?.mode === "organism" && s.workflow.suggestedTool === "run_task_tree",
      ),
    ).toBe(true);
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(true);
    expect(
      c.status.some(
        (s) =>
          s.workflowReceipt?.routeMode === "organism" &&
          s.workflowReceipt.execution.suggestedTool === "run_task_tree" &&
          s.workflowReceipt.execution.taskTree.toolCalled === true,
      ),
    ).toBe(true);
  }, 30000);

  it("routes explicit elastic workflow through task-tree for full-organism work", async () => {
    const provider = new RunTaskTreeToolProvider();
    const c = collector();
    const prompt =
      "According to the publisher's displayed architecture, wire the Omega chat organism through memory, tools, society, and task distribution without adjusting its conversion.";
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    const approvals: unknown[] = [];
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("elastic");
    controller.submit(prompt);
    await vi.waitFor(() => expect(provider.plannerCalls).toBeGreaterThan(0), { timeout: 20_000 });
    await vi.waitFor(
      () =>
        expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
          true,
        ),
      { timeout: 20_000 },
    );

    // F3 — `/workflow elastic` IS the operator asking for orchestration: no per-call card.
    expect(orchestrationCards(approvals), "an operator-pinned route is not re-asked").toEqual([]);
    expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(true);
    await vi.waitFor(
      () =>
        expect(
          c.status.some(
            (s) =>
              s.workflowReceipt?.routeMode === "elastic" &&
              s.workflowReceipt.taskTreeRoute === "elastic" &&
              s.workflowReceipt.execution.suggestedTool === "run_task_tree" &&
              s.workflowReceipt.execution.taskTree.toolCalled === true,
          ),
        ).toBe(true),
      { timeout: 20_000 },
    );
    const liveTrees = c.trees.filter((tree) => tree?.rootId !== undefined);
    expect(liveTrees.length).toBeGreaterThan(0);
    expect(
      [...liveTrees.at(-1)!.nodes.values()]
        .flatMap((node) => node.agents)
        .every((agent) => agent.status !== "running"),
    ).toBe(true);
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 20_000 });
    expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
      "task tree started",
    );
    expect(
      c.messages.some(
        (message) => message.role === "system" && message.text.startsWith("Answer-contract audit:"),
      ),
    ).toBe(false);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" && message.text.startsWith("Candidate-resolution audit:"),
      ),
    ).toBe(false);
    expect(latestWorkflowReceipt(c.status)?.execution.candidateResolution).toBeUndefined();
  }, 30000);

  it("routes explicit society workflow through task-tree and surfaces live task-tree society trees", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), "omega-fixed-society-tools-"));
    trustTestWorkspace(ws); // trusted: in an undecided directory an operator-pinned route still asks for orchestration consent
    try {
      const toolNeedle = "OMEGA_FIXED_SOCIETY_TOOL_NEEDLE";
      await writeFile(path.join(ws, "fixed-society-marker.txt"), `alpha\n${toolNeedle}\nbeta\n`);
      const provider = new RunTaskTreeToolProvider({
        fixedSocietyMemberUsesFileSearch: true,
        toolNeedle,
      });
      const c = collector();
      const prompt =
        "wire omega chat organism through memory, tools, society, and task distribution";
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
        args: ["--model", "fixture", "--no-society-auto"],
        workspaceRoot: ws,
      });
      const approvals: unknown[] = [];
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("society");
      controller.submit(prompt);
      await vi.waitFor(
        () =>
          expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
            true,
          ),
        { timeout: 20_000 },
      );

      // F3 — `/workflow society` IS the operator asking for orchestration: no per-call card.
      expect(orchestrationCards(approvals), "an operator-pinned route is not re-asked").toEqual([]);
      expect(c.status.some((s) => s.statusLabel === "breaking this into tasks")).toBe(true);
      await vi.waitFor(
        () =>
          expect(
            c.status.some(
              (s) =>
                s.workflowReceipt?.routeMode === "society" &&
                s.workflowReceipt.taskTreeRoute === "society" &&
                s.workflowReceipt.execution.suggestedTool === "run_task_tree" &&
                s.workflowReceipt.execution.taskTree.toolCalled === true,
            ),
          ).toBe(true),
        { timeout: 20_000 },
      );
      expect(c.trees.some((tree) => tree?.rootId !== undefined && tree.totalAgents > 0)).toBe(true);
      expect(
        provider.memberSawFileSearchTool,
        "fixed society member should receive the read-only file_search tool",
      ).toBe(true);
      expect(
        provider.memberSawToolResult,
        "fixed society member should receive the real file_search result",
      ).toBe(true);
      expect(
        c.tools.some(
          (tool) =>
            tool.name === "society:file_search" &&
            tool.state === "ok" &&
            (tool.output ?? "").includes(toolNeedle),
        ),
      ).toBe(true);
      expect(
        c.status.some(
          (s) =>
            s.workflowReceipt?.execution.memberTools?.some(
              (tool) =>
                tool.family === "society" && tool.toolName === "file_search" && tool.ok === true,
            ) === true,
        ),
      ).toBe(true);
      const memberSearches = c.tools.filter((tool) => tool.name === "society:file_search");
      expect(memberSearches.every((tool) => tool.state === "ok")).toBe(true);
      // The card target is the member objective's first line, never its whole prompt (parent task
      // context, planning notes) — measured in the real TUI as a multi-screen card title.
      expect(memberSearches.length).toBeGreaterThan(0);
      expect(
        memberSearches.every(
          (tool) => !(tool.detail ?? "").includes("\n") && (tool.detail ?? "").length <= 80,
        ),
      ).toBe(true);
      expect(provider.memberReviewedDependencyCount).toBeGreaterThan(0);
      expect(provider.memberReviewedDependencyCount).toBe(memberSearches.length);
    } finally {
      await removeTestWorkspace(ws);
    }
  }, 30000);

  it("keeps selected Gemini effort through assembled TUI fixed-society member and planner native requests", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), "omega-fixed-member-native-"));
    const requests = new AsyncLocalStorage<ModelRequest>();
    const observed: Array<{
      agentId: string;
      body: Record<string, unknown>;
      startedAt: number;
      settledAt: number;
    }> = [];
    try {
      const toolNeedle = "OMEGA_FIXED_NATIVE_WIRE_NEEDLE";
      await writeFile(path.join(ws, "fixed-society-marker.txt"), `${toolNeedle}\n`);
      const fixture = new RunTaskTreeToolProvider({
        fixedSocietyMemberUsesFileSearch: true,
        toolNeedle,
      });
      const native = createVertexGeminiStreamingProvider({
        serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
        project: "fixture",
        location: "global",
        model: "gemini-3.5-flash",
        tokenSource: async () => "fixture-token",
        fetch: async (url, init) => {
          const request = requests.getStore();
          if (request === undefined) throw new Error("native fixture lost request identity");
          const startedAt = Date.now();
          // This fixture measures request transport, not low-confidence recovery. Give the
          // monitor a valid assessment so generic fixture text cannot create repair loops.
          const response =
            request.agent.id === "chat-metacognition-monitor"
              ? {
                  content: JSON.stringify({
                    confidence: 0.9,
                    rationale: "The fixture has the required source evidence.",
                  }),
                }
              : await fixture.generate(request);
          const chunk = {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    ...(typeof response.content === "string" && response.content.length > 0
                      ? [{ text: response.content }]
                      : []),
                    ...(response.toolCalls ?? []).map((call) => ({
                      id: call.id,
                      functionCall: { name: call.name, args: call.arguments },
                    })),
                  ],
                },
                finishReason: "STOP",
              },
            ],
          };
          observed.push({
            agentId: request.agent.id,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
            startedAt,
            settledAt: Date.now(),
          });
          return String(url).includes(":streamGenerateContent")
            ? new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
                headers: { "content-type": "text/event-stream" },
              })
            : Response.json(chunk);
        },
      });
      // Only fixture response selection needs agent identity; the real native serializer still
      // receives every request after the TUI's own reasoning/retry/deadline wrappers.
      const provider: ModelProvider = {
        id: native.id,
        supports: native.supports,
        generate: (request) => requests.run(request, () => native.generate(request)),
        async *stream(request) {
          const iterator = native.stream!(request)[Symbol.asyncIterator]();
          while (true) {
            const next = await requests.run(request, () => iterator.next());
            if (next.done) return;
            yield next.value;
          }
        },
      };
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
        args: ["--model", "gemini-3.5-flash", "--no-society-auto"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => controller.resolveApproval(request.id, "once");
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("society");
      controller.submit(
        "wire omega chat organism through memory, tools, society, and task distribution",
      );
      // A full fixed-society + planner turn: ~11 s alone, over 20 s in a loaded serial run.
      await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 45_000 });
      const members = observed.filter((row) => row.agentId === "chat-society-member");
      const decomposers = observed.filter((row) => row.agentId === "society-goal-planner");
      expect(members.length).toBeGreaterThan(0);
      expect(decomposers.length).toBeGreaterThan(0);
      expect(fixture.memberSawToolResult).toBe(true);
      expect(fixture.memberReviewedDependencyCount).toBeGreaterThan(0);
      for (const row of [...members, ...decomposers]) {
        expect(row.body["generationConfig"]).toMatchObject({
          thinkingConfig: { thinkingLevel: "MEDIUM" },
        });
      }
      for (const row of decomposers)
        expect(JSON.stringify(row.body["systemInstruction"])).toContain("successCriterion");
    } finally {
      await removeTestWorkspace(ws);
    }
  }, 60000);

  it("emits the approval/patch mode to the status bar (B1)", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    // Phase Y: the HUD mode tag is now the named permission posture (default at startup), not the old
    // "on-request" label derived from approved-command-prefix count.
    expect(
      c.status.some((s) => s.mode === "default"),
      JSON.stringify(c.status),
    ).toBe(true);
  }, 30000);

  it("emits REAL cumulative token usage after a turn (B4)", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new UsageProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("hi");
    await vi.waitFor(
      () => {
        const withTokens = c.status.filter(
          (s) => (s.inputTokens ?? 0) > 0 || (s.outputTokens ?? 0) > 0,
        );
        expect(withTokens.length, JSON.stringify(c.status)).toBeGreaterThan(0);
      },
      { timeout: 2_000 },
    );
  }, 30000);
});

describe("TUI retry-window admission", () => {
  it("uses the exhausted transport classifier and refuses unsafe routes", () => {
    const exhausted = markModelTransportFinal(
      Object.assign(new Error("503 Service Unavailable"), { status: 503 }),
      true,
    );
    expect(
      shouldUseTuiRetryWindow({
        error: exhausted,
        retryWindowMs: 60_000,
        failoverProviderPresent: false,
        attemptLeftNoTrace: true,
      }),
    ).toBe(true);
    expect(
      shouldUseTuiRetryWindow({
        error: exhausted,
        retryWindowMs: 60_000,
        failoverProviderPresent: true,
        attemptLeftNoTrace: true,
      }),
    ).toBe(false);
    expect(
      shouldUseTuiRetryWindow({
        error: exhausted,
        retryWindowMs: 60_000,
        failoverProviderPresent: false,
        attemptLeftNoTrace: false,
      }),
    ).toBe(false);
    expect(
      shouldUseTuiRetryWindow({
        error: markModelTransportFinal(
          Object.assign(new Error("503 Service Unavailable"), { status: 503 }),
        ),
        retryWindowMs: 60_000,
        failoverProviderPresent: false,
        attemptLeftNoTrace: true,
      }),
    ).toBe(false);
  });
});

describe("live TUI controller — conversation order (UXC-8)", () => {
  const STATUS: TuiStatus = {
    model: "fixture",
    sandbox: true,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
  };

  it("narration BEFORE a tool settles as its own block ABOVE the tool card (the turn reads in order)", async () => {
    // Capture the controller's REAL emission order, then replay it through the pure reducer → the settled transcript.
    const events: TuiEvent[] = [];
    let controller: ReturnType<typeof createLiveTuiController>;
    const handlers: TuiEventHandlers = {
      onMessage: (m) => events.push({ type: "message", message: m }),
      onStreamDelta: (t) => events.push({ type: "streamDelta", text: t }),
      onStreamEnd: () => events.push({ type: "streamEnd" }),
      onTool: (t) => events.push({ type: "tool", tool: t }),
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (req) => controller.resolveApproval(req.id, "once"), // auto-approve the echo so the tool runs
      onModelOptions: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: {
        provider: new NarrateToolNarrateProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(handlers);
    controller.submit("build it");
    await vi.waitFor(() => expect(events.some((e) => e.type === "streamEnd")).toBe(true), {
      timeout: 8000,
    });
    await tick(50);

    let state = initialTuiState(STATUS, false);
    for (const ev of events) {
      state = applyTuiEvent(state, ev);
    }
    const rows = state.messages.map((m) =>
      m.role === "tool" ? `TOOL:${m.tool?.name}:${m.tool?.state}` : `${m.role}:${m.text}`,
    );

    const iSeg1 = rows.findIndex((r) => r.includes("Let me run the build."));
    const iTool = rows.findIndex((r) => r.startsWith("TOOL:terminal_exec"));
    const iSeg2 = rows.findIndex((r) => r.includes("Build passed."));
    // All three present, and STRICTLY ordered: pre-tool prose → tool card → post-tool prose.
    expect(iSeg1, `rows: ${rows.join(" | ")}`).toBeGreaterThanOrEqual(0);
    expect(iTool, `rows: ${rows.join(" | ")}`).toBeGreaterThan(iSeg1);
    expect(iSeg2, `rows: ${rows.join(" | ")}`).toBeGreaterThan(iTool);
    const assistantMessages = state.messages.filter((message) => message.role === "assistant");
    expect(assistantMessages.at(-1)?.text).toBe("Build passed.");
    expect(assistantMessages.at(-1)?.text).not.toContain("Let me run the build.");

    controller.dispatchSlash!("/last");
    await vi.waitFor(
      () => {
        expect(
          events.some(
            (event) =>
              event.type === "message" &&
              event.message.role === "system" &&
              event.message.text.includes("Build passed."),
          ),
        ).toBe(true);
      },
      { timeout: 4_000 },
    );
    const lastResponse = [...events]
      .reverse()
      .find(
        (event) =>
          event.type === "message" &&
          event.message.role === "system" &&
          event.message.text.includes("Build passed."),
      );
    expect(lastResponse?.type === "message" ? lastResponse.message.text : "").not.toContain(
      "Let me run the build.",
    );
  }, 30000);
});

describe("live TUI controller — narration ids across a failed turn", () => {
  it("keeps the failed turn's narration when the next turn narrates before its tool", async () => {
    // A folder of its own: the model here answers by the words of the request, and a shared folder has the requests of earlier
    // runs, which are given to it as earlier work.
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-failed-narration-"));
    onTestFinished(() => rm(workspace, { recursive: true, force: true, maxRetries: 5 }));
    const events: TuiEvent[] = [];
    let controller: ReturnType<typeof createLiveTuiController>;
    const handlers: TuiEventHandlers = {
      onMessage: (m) => events.push({ type: "message", message: m }),
      onStreamDelta: (t) => events.push({ type: "streamDelta", text: t }),
      onStreamEnd: () => events.push({ type: "streamEnd" }),
      onTool: (t) => events.push({ type: "tool", tool: t }),
      onThinking: () => {},
      onStatus: (s) => events.push({ type: "status", status: s }),
      onApproval: (req) => controller.resolveApproval(req.id, "once"),
      onModelOptions: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: {
        provider: new NarrateToolThenFailProvider(),
        memory: new InMemoryMemoryStore(),
        workspace,
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("first turn please");
    await vi.waitFor(
      () => expect(events.filter((e) => e.type === "streamEnd").length).toBeGreaterThanOrEqual(1),
      { timeout: 10_000 },
    );
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "status" && e.status.busy === false)).toBe(true),
      { timeout: 10_000 },
    );
    controller.submit("second turn please");
    await vi.waitFor(
      () =>
        expect(
          events.some((e) => e.type === "streamDelta" && e.text.includes("Second turn done.")) ||
            events.some(
              (e) => e.type === "message" && e.message.text.includes("Second turn done."),
            ),
        ).toBe(true),
      { timeout: 10_000 },
    );
    await tick(100);

    let state = initialTuiState(
      {
        model: "fixture",
        sandbox: true,
        turn: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        costPriced: false,
        bgTasks: 0,
        busy: false,
        statusLabel: "ready",
      },
      false,
    );
    for (const ev of events) {
      state = applyTuiEvent(state, ev);
    }
    const texts = state.messages.map((message) => message.text);
    expect(
      texts.some((text) => text.includes("First narration first.")),
      texts.join(" | "),
    ).toBe(true);
    expect(
      texts.some((text) => text.includes("Second narration first.")),
      texts.join(" | "),
    ).toBe(true);
  }, 30000);
});

describe("live TUI controller — runtime-authoritative final answer", () => {
  const STATUS: TuiStatus = {
    model: "fixture",
    sandbox: true,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
  };

  it("keeps an open pre-tool fence provisional and settles only the complete accepted answer", async () => {
    const events: TuiEvent[] = [];
    let controller: ReturnType<typeof createLiveTuiController>;
    const handlers: TuiEventHandlers = {
      onMessage: (m) => events.push({ type: "message", message: m }),
      onStreamDelta: (t) => events.push({ type: "streamDelta", text: t }),
      onStreamEnd: () => events.push({ type: "streamEnd" }),
      onTool: (t) => events.push({ type: "tool", tool: t }),
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (req) => controller.resolveApproval(req.id, "once"),
      onModelOptions: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: {
        provider: new OpenFenceToolProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(handlers);
    controller.submit("show me");
    await vi.waitFor(() => expect(events.some((e) => e.type === "streamEnd")).toBe(true), {
      timeout: 8000,
    });
    await tick(50);

    let state = initialTuiState(STATUS, false);
    for (const ev of events) {
      state = applyTuiEvent(state, ev);
    }
    const assistantMsgs = state.messages.filter((m) => m.role === "assistant");
    expect(
      events.some((event) => event.type === "streamDelta" && event.text.includes("const x = 1;")),
    ).toBe(true);
    expect(
      state.messages.some(
        (message) => message.role === "tool" && message.tool?.name === "terminal_exec",
      ),
    ).toBe(true);
    expect(assistantMsgs).toHaveLength(1);
    expect(assistantMsgs[0]?.text).toBe("Here is the code:\n```js\nconst x = 1;\n```\nDone.");
    for (const message of assistantMsgs) {
      expect((message.text.match(/```/g) ?? []).length % 2).toBe(0);
    }
  }, 30000);

  it("reports a missing final answer instead of completing with pre-tool narration", async () => {
    const events: TuiEvent[] = [];
    let controller: ReturnType<typeof createLiveTuiController>;
    const handlers: TuiEventHandlers = {
      onMessage: (message) => events.push({ type: "message", message }),
      onStreamDelta: (text) => events.push({ type: "streamDelta", text }),
      onStreamEnd: () => events.push({ type: "streamEnd" }),
      onTool: (tool) => events.push({ type: "tool", tool }),
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (request) => controller.resolveApproval(request.id, "once"),
      onModelOptions: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: {
        provider: new NarrateToolEmptyFinalProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(handlers);
    controller.submit("inspect it");
    await vi.waitFor(() => expect(events.some((event) => event.type === "streamEnd")).toBe(true), {
      timeout: 8_000,
    });

    let state = initialTuiState(STATUS, false);
    for (const event of events) state = applyTuiEvent(state, event);
    const rows = state.messages.map((message) =>
      message.role === "tool" ? `tool:${message.tool?.name}` : `${message.role}:${message.text}`,
    );
    const toolIndex = rows.findIndex((row) => row === "tool:terminal_exec");
    expect(toolIndex, `rows: ${rows.join(" | ")}`).toBeGreaterThanOrEqual(0);
    expect(rows.slice(toolIndex + 1).some((row) => row.startsWith("assistant:"))).toBe(false);
    expect(rows.some((row) => row.startsWith("assistant:I'll inspect this first."))).toBe(true);
    expect(rows.some((row) => row.includes("TUI-TURN-001"))).toBe(true);
  }, 30000);
});
