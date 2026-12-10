import { describe, expect, it } from "vitest";
import type {
  AgentSpec,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  RunInput,
  RunOutput,
  ToolDefinition,
  ToolResult,
} from "@omega/core";
import {
  createToolCapableElasticMemberRunner,
  type ElasticMemberToolEvent,
  type ToolCapableMemberRuntime,
} from "../society/tool-member-runner.js";
import { runElasticSocietyChatTurn } from "../society/elastic-turn.js";
import type { SocietyEvent } from "../society/contract.js";

/**
 * SW-1 chat-seam proof: the GAP was that per-member tool calls did not light up the SocietyTree — the tree
 * showed a fan-out but not WHAT each member was doing. This test exercises the REAL chat wiring end-to-end
 * (`createToolCapableElasticMemberRunner` → `runElasticSocietyChatTurn`), not a hand-rolled fixture runner, to
 * prove: (1) each member's tool results surface as `agent.tool` events → the tree's per-member `⎿ <tool> ·N`
 * badge fields (`toolCount` / `lastTool` / `lastToolOk`) + `totalTools`, AND (2) the pre-existing transcript
 * sink (`onToolResult` → `ElasticMemberToolEvent`) still fires in parallel — the tree badge is ADDITIVE, it
 * does not replace the full-result transcript path.
 */

const baseAgent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "elastic-fixture",
  tools: ["read_file", "write_file"],
};

function tool(name: string, readOnly: boolean): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object" },
    // Tools defined in code: a member takes their read-only claim; a bare claim would not count.
    annotations: { readOnly, risk: readOnly ? "low" : "high", provenance: { kind: "local", source: "elastic-member-tool-events.test" } },
    execute: () => null,
  };
}

function runOutput(agent: AgentSpec, input: RunInput, content: string, toolResults: readonly ToolResult[]): RunOutput {
  return {
    id: "run-1",
    agentId: agent.id,
    sessionId: input.sessionId ?? "session",
    content,
    messages: [],
    toolResults: [...toolResults],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1",
  };
}

/**
 * Drives decompose + join with zero model spend. When a `memberRunner` is supplied the member branch
 * (`elastic-member`) is never reached — members run through the injected tool-capable runtime instead — so
 * this fixture only ever answers the decomposer and the joiner.
 */
class ElasticFixtureProvider implements ModelProvider {
  readonly id = "elastic-fixture";
  readonly supports = ["text"] as const;
  readonly calls: string[] = [];
  constructor(private readonly units: string[]) {}

  private reply(request: ModelRequest): string {
    const id = request.agent.id;
    this.calls.push(id);
    if (id === "elastic-decomposer") return JSON.stringify(this.units);
    if (id === "elastic-joiner") return "MERGED FINAL ANSWER";
    return "unexpected-member-call";
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return { content: this.reply(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: this.reply(request) } };
  }
}

describe("elastic member tool events (chat seam → tree)", () => {
  it("surfaces each real member runner's tool calls onto the tree while the transcript sink still fires", async () => {
    // Per-unit tool evidence. u0 fires two READ-ONLY tools (last = read_file); u1 fires one FAILED tool.
    const toolsByUnit: Record<string, ToolResult[]> = {
      u0: [
        { id: "u0-web_search", name: "web_search", ok: true, content: { ran: "web_search" } },
        { id: "u0-read_file", name: "read_file", ok: true, content: { ran: "read_file" } },
      ],
      u1: [
        { id: "u1-run_command", name: "run_command", ok: false, content: { ran: "run_command" }, error: "boom" },
      ],
    };

    const seenAgents: AgentSpec[] = [];
    // The runtime fires the runtime-level onToolResult sink for EVERY tool. It returns RunOutput.toolResults
    // populated only for u0; u1 leaves them empty so the runner's local-sink FALLBACK
    // (`run.toolResults.length > 0 ? run.toolResults : collected`) is the path that reaches the tree — both
    // branches of the runner's tool-evidence merge are covered in one turn.
    const runtime: ToolCapableMemberRuntime = {
      async run(agent, input, options) {
        seenAgents.push(agent);
        const unitId = String((input.metadata as { unitId?: unknown } | undefined)?.unitId ?? "");
        const trs = toolsByUnit[unitId] ?? [];
        for (const tr of trs) await options?.onToolResult?.(tr);
        const echoed = unitId === "u0" ? trs : [];
        return runOutput(agent, input, `member ${unitId} done`, echoed);
      },
    };

    const transcript: ElasticMemberToolEvent[] = [];
    const memberRunner = createToolCapableElasticMemberRunner({
      runtime,
      baseAgent,
      tools: [tool("read_file", true), tool("web_search", true), tool("run_command", true), tool("write_file", false)],
      sessionId: "sess-elastic",
      workspaceId: "workspace-elastic",
      onToolResult: (event) => { transcript.push(event); },
    });

    const provider = new ElasticFixtureProvider(["scan pricing pages", "read the docs"]);
    const events: SocietyEvent[] = [];
    const result = await runElasticSocietyChatTurn({
      text: "compare pricing and docs",
      provider,
      memberRunner,
      onEvent: (e) => events.push(e),
    });

    // The turn completed through the fork → solve → join with no model member spend.
    expect(result.text).toBe("MERGED FINAL ANSWER");
    expect(provider.calls).not.toContain("elastic-member");
    expect(result.tree.totalAgents).toBe(2);

    // (1) One agent.tool event per member tool call, each pinned to the elastic root node.
    const toolEvents = events.filter((e): e is Extract<SocietyEvent, { kind: "agent.tool" }> => e.kind === "agent.tool");
    expect(toolEvents.length).toBe(3);
    expect(toolEvents.every((e) => e.nodeId === "elastic-root")).toBe(true);

    // (1) The per-member badge fields fold correctly: WHAT each member last did + whether it succeeded.
    const agents = result.tree.nodes.get("elastic-root")!.agents;
    const withTwo = agents.find((a) => a.toolCount === 2)!;
    expect(withTwo.lastTool).toBe("read_file");
    expect(withTwo.lastToolOk).toBe(true);
    const withFail = agents.find((a) => a.lastTool === "run_command")!;
    expect(withFail.toolCount).toBe(1);
    expect(withFail.lastToolOk).toBe(false);
    expect(result.tree.totalTools).toBe(3);

    // (2) ADDITIVE: the transcript sink received the full per-member results in parallel with the tree badges.
    expect(transcript.map((t) => t.result.name).sort()).toEqual(["read_file", "run_command", "web_search"]);
    expect(new Set(transcript.map((t) => t.unitId))).toEqual(new Set(["u0", "u1"]));
    expect(transcript.find((t) => t.result.name === "read_file")?.subtask).toBe("scan pricing pages");
    expect(transcript.find((t) => t.result.name === "run_command")?.subtask).toBe("read the docs");

    // The read-only scoping seam is preserved end-to-end: the mutating tool is dropped from the member agent.
    expect(seenAgents[0]?.tools).toEqual(["read_file", "web_search", "run_command"]);
  });
});
