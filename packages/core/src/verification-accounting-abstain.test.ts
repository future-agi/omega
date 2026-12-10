import { describe, expect, it } from "vitest";
import { OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY } from "./adversarial-verify.js";
import { EvalRunner, evaluateJudge, summarizeEvalSuiteResult } from "./evals.js";
import { ProviderRegistry } from "./models.js";
import { createAgentOnlineEvalObservationFromDurableRun, createAgentOnlineEvalObservationsFromEvalSuiteResult } from "./online-evals.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { SandboxExecutedVerificationInconclusiveError } from "./types.js";
import type { AgentSpec, ModelProvider, RunOutput, Sandbox } from "./types.js";
import type { DurableRunRecord } from "./runs.js";

const TASK = "Run `printf ready` and confirm the output is `ready`.";
const CONTRACT = {
  deliverables: [], statedCheck: { command: "printf ready", expected: { kind: "equals_text", text: "ready" } },
  properties: [], requiredMechanisms: [], mechanismGroundings: [], sizeLimits: []
};
const agent: AgentSpec = {
  id: "verification-accounting", name: "Verification accounting", model: "accounting-scripted",
  instructions: "Complete the requested task.", tools: [], sandbox: { mode: "docker", image: "fixture" }
};
function fixture(status: "abstained" | "deferred_to_official_grader") {
  const state = { answers: 0, checks: 0, attempts: 0 };
  const provider: ModelProvider = {
    id: agent.model, supports: ["text"], async generate(request) {
      if (request.messages.some((m) => typeof m.content === "string" && m.content.includes("verification-contract extractor"))) {
        return { content: JSON.stringify(CONTRACT) };
      }
      state.answers++;
      return { content: "ready" };
    }
  };
  const sandbox: Sandbox = {
    mode: "docker", async readFile() { return ""; }, async writeFile() {}, async listFiles() { return []; },
    async run() { state.checks++; throw new Error("Isolation refusal must not run a command"); },
    async beginExecutedVerificationAttempt() {
      state.attempts++;
      throw new SandboxExecutedVerificationInconclusiveError("source-container-verification-unsupported");
    }
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace,
    autoTracing: false, streaming: "off", maxTurns: 8, sandboxFactory: () => sandbox,
    executedVerifierSandboxFactory: () => sandbox,
    adversarialVerify: {
      mode: "executed_spec", onError: "block", maxRetries: 2,
      isolationUnavailable: status === "abstained" ? "abstain" : "block",
      ...(status === "deferred_to_official_grader"
        ? { officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY } : {})
    }
  });
  return { runtime, trace, state, runner: new EvalRunner({ runtime, agent }) };
}
function output(status?: string): RunOutput {
  return {
    id: "accounting-run", agentId: agent.id, sessionId: "accounting-session", traceId: "accounting-trace",
    content: "ready", messages: [], toolResults: [], learningItems: [], memoriesWritten: [],
    ...(status === undefined ? {} : { metadata: { adversarialVerification: { status } } })
  };
}
function durable(status?: string): DurableRunRecord {
  return {
    id: "durable-accounting", agent, input: { input: TASK }, status: "succeeded",
    sessionId: "accounting-session", traceId: "accounting-trace", checkpoints: [],
    createdAt: "2026-11-06T00:00:00.000Z", updatedAt: "2026-11-06T00:00:01.000Z",
    output: output(status)
  };
}

describe("abstention and deferral are not solves", () => {
  it.each(["abstained", "deferred_to_official_grader"] as const)("preserves the real runtime %s receipt without commands", async (status) => {
    const f = fixture(status);
    const out = await f.runtime.run(agent, { input: TASK });
    expect(out.metadata?.adversarialVerification).toMatchObject({ status });
    expect(f.state).toEqual({ answers: 1, attempts: 1, checks: 0 });
    expect(f.trace.events.find((e) => e.kind === "model.adversarial_verify.accepted")?.data).toMatchObject({ verificationStatus: status });
  });

  it.each(["abstained", "deferred_to_official_grader"] as const)("counts a matching %s run as not-solved, including repeats", async (status) => {
    const f = fixture(status);
    const result = await f.runner.runSuite({
      id: "nonpass-accounting", judges: [{ kind: "output.exact", params: { text: "ready" } }],
      cases: [{ id: "match", input: TASK }]
    }, { repeats: 2 });
    expect(result).toMatchObject({ passed: false, passedCases: 0, failedCases: 1, score: 0 });
    expect(result.caseResults[0]?.repeats).toMatchObject({ passedRuns: 0, passRate: 0 });
    expect(result.caseResults[0]?.output.metadata?.adversarialVerification).toMatchObject({ status });
    expect(summarizeEvalSuiteResult(result)).toMatchObject({ cases: [{ verificationStatus: status, passed: false }] });
    expect(f.trace.events.filter((e) => e.kind === "eval.case.finished").map((e) => e.data)).toEqual([
      expect.objectContaining({ verificationStatus: status, passed: false }),
      expect.objectContaining({ verificationStatus: status, passed: false })
    ]);
  });

  it("does not turn a judge-free abstention into a vacuous pass at threshold zero", async () => {
    const result = await fixture("abstained").runner.runSuite({
      id: "empty-judges", passThreshold: 0, cases: [{ id: "empty", input: TASK }]
    });
    expect(result).toMatchObject({ passed: false, score: 0, passedCases: 0 });
  });

  it.each(["abstained", "deferred_to_official_grader", "deferred"])("rejects a direct judge pass for %s even at threshold zero", (status) => {
    expect(evaluateJudge({ kind: "output.exact", threshold: 0, required: false, params: { text: "ready" } }, output(status), []))
      .toMatchObject({ passed: false, score: 0, metadata: { verificationStatus: status } });
  });

  it.each(["abstained", "deferred_to_official_grader", "deferred"])("does not score succeeded durable lifecycle as a %s solve", (status) => {
    expect(createAgentOnlineEvalObservationFromDurableRun(durable(status)))
      .toMatchObject({ passed: false, score: 0, metadata: { status: "succeeded", verificationStatus: status } });
  });

  it.each([undefined, "verified"])("preserves ordinary judge and durable accounting for %s", (status) => {
    expect(evaluateJudge({ kind: "output.exact", params: { text: "ready" } }, output(status), []))
      .toMatchObject({ passed: true, score: 1 });
    expect(createAgentOnlineEvalObservationFromDurableRun(durable(status)))
      .toMatchObject({ passed: true, score: 1 });
    expect(createAgentOnlineEvalObservationFromDurableRun(durable(status))?.metadata).not.toHaveProperty("verificationStatus");
  });

  it("keeps an externally supplied suite pass from losing its abstained receipt in online observations", () => {
    const release = { id: "release", fingerprint: "fixture", agentId: agent.id, environment: "development" } as Parameters<typeof createAgentOnlineEvalObservationsFromEvalSuiteResult>[0];
    const observations = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, {
      id: "external", passed: true, score: 1, passedCases: 1, failedCases: 0,
      caseResults: [{ id: "case", input: TASK, passed: true, score: 1, runId: "run", traceId: "trace",
        output: output("abstained"), judgeSpecs: [], judgeResults: [], traceEvents: [] }]
    }, { metadata: { verificationStatus: "verified" } });
    expect(observations[0]).toMatchObject({ passed: false, score: 0, metadata: { verificationStatus: "abstained" } });
  });
});
