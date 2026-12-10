import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  closeDefaultTraceEgress,
  defineTool,
  teeWithDefaultTraceEgress,
  type AgentSpec,
  type EvalSuite,
  type EvalSuiteResult,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/**
 * F-014 — trace judges must give the SAME verdict whichever transport is configured.
 *
 * Before the fix, setting `OMEGA_TRACE_FILE` (CLI shape: the caller's sink teed with the file) or
 * `OTEL_EXPORTER_OTLP_ENDPOINT` (SDK shape: the runtime's own default) left the runtime with a sink
 * that had no `list`, so the runner scored an EMPTY trace: `trace.includes` failed and
 * `trace.excludes` / `trace.max_turns` passed regardless of what the agent did. The `excludes` judge
 * below MUST fail in every leg; the empty-trace bug is exactly what flips it to a pass.
 */

class ScriptedToolProvider implements ModelProvider {
  readonly id = "parity-tool-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Checking the account.",
        toolCalls: [{ id: "tool_parity_1", name: "account.lookup", arguments: { id: "acct_1" } }]
      };
    }
    const toolMessage = request.messages.find((message) => message.role === "tool");
    return { content: `Resolved account from ${toolMessage?.name ?? "unknown tool"}.` };
  }
}

const agent: AgentSpec = {
  id: "agent_trace_parity",
  name: "Trace Parity Agent",
  instructions: "Use the lookup tool before answering.",
  model: "parity-tool-model",
  tools: ["account.lookup"],
  sandbox: { mode: "none" }
};

const suite: EvalSuite = {
  id: "trace_parity",
  cases: [
    {
      id: "lookup",
      input: "Look up acct_1.",
      judges: [
        { id: "includes", kind: "trace.includes", params: { kinds: ["run.started", "model.requested", "model.responded", "tool.started", "tool.finished"] } },
        { id: "excludes-must-fail", kind: "trace.excludes", params: { kinds: ["model.requested"] } },
        { id: "turns-must-fail", kind: "trace.max_turns", params: { max: 1 } },
        { id: "tool-called", kind: "tool.called", params: { name: "account.lookup" } }
      ]
    }
  ]
};

type TraceShape = "sdk-default" | "cli-tee";

function tools(): ToolRegistry {
  return new ToolRegistry().register(
    defineTool({
      name: "account.lookup",
      description: "Looks up an account.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute(input) {
        return { accountId: input.id ?? null, tier: "enterprise" };
      }
    })
  );
}

async function runSuite(shape: TraceShape): Promise<EvalSuiteResult> {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new ScriptedToolProvider()),
    tools: tools(),
    // sdk-default: the runtime resolves its own sink from process.env. cli-tee: what every CLI
    // command does — its own InMemoryTraceSink teed with whatever transport is configured.
    ...(shape === "cli-tee" ? { trace: teeWithDefaultTraceEgress(new InMemoryTraceSink()) } : {})
  });
  return new EvalRunner({ runtime, agent }).runSuite(suite);
}

function verdict(result: EvalSuiteResult): unknown {
  return {
    passed: result.passed,
    score: result.score,
    judges: result.caseResults.flatMap((caseResult) =>
      caseResult.judgeResults.map((judge) => ({ id: judge.id, passed: judge.passed, score: judge.score, reason: judge.reason }))
    )
  };
}

const TRACE_ENV_KEYS = ["OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] as const;

describe("EvalRunner trace judges are transport-independent (F-014)", () => {
  const saved = new Map<string, string | undefined>();
  let dir: string;
  let endpointSeq = 0;

  beforeEach(async () => {
    for (const key of TRACE_ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    dir = await mkdtemp(path.join(tmpdir(), "omega-evals-trace-parity-"));
    // Injected collector: the egress sink captures globalThis.fetch when it is constructed.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });

  afterEach(async () => {
    await closeDefaultTraceEgress();
    vi.unstubAllGlobals();
    for (const key of TRACE_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  function setEndpoint(): void {
    endpointSeq += 1;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://evals-trace-parity-${String(endpointSeq)}:4318`;
  }

  async function baseline(): Promise<unknown> {
    const result = await runSuite("sdk-default");
    // Pin the baseline itself, so parity cannot be two equally empty traces agreeing.
    const judges = result.caseResults[0]!.judgeResults;
    expect(judges.find((judge) => judge.id === "includes")?.passed).toBe(true);
    expect(judges.find((judge) => judge.id === "excludes-must-fail")?.passed).toBe(false);
    expect(judges.find((judge) => judge.id === "turns-must-fail")?.passed).toBe(false);
    expect(result.passed).toBe(false);
    return verdict(result);
  }

  it("env unset: the CLI tee shape matches the SDK default", async () => {
    const expected = await baseline();
    expect(verdict(await runSuite("cli-tee"))).toEqual(expected);
  });

  it("OMEGA_TRACE_FILE set: both shapes give the unset verdict", async () => {
    const expected = await baseline();
    process.env.OMEGA_TRACE_FILE = path.join(dir, "trace.json");
    expect(verdict(await runSuite("cli-tee"))).toEqual(expected);
    expect(verdict(await runSuite("sdk-default"))).toEqual(expected);
  });

  it("OTEL_EXPORTER_OTLP_ENDPOINT set: both shapes give the unset verdict", async () => {
    const expected = await baseline();
    setEndpoint();
    expect(verdict(await runSuite("sdk-default"))).toEqual(expected);
    expect(verdict(await runSuite("cli-tee"))).toEqual(expected);
  });

  it("both set: both shapes give the unset verdict", async () => {
    const expected = await baseline();
    setEndpoint();
    process.env.OMEGA_TRACE_FILE = path.join(dir, "both.json");
    expect(verdict(await runSuite("sdk-default"))).toEqual(expected);
    expect(verdict(await runSuite("cli-tee"))).toEqual(expected);
  });
});
