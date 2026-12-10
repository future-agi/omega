/**
 * delegate-society-ask.test — society members in omega chat ask each other while they work.
 *
 * Both chat society routes turn core's `askMember` on (`true`: up to 2 asks per member per subtask, each reply
 * waited for up to 60 s and no longer than the subtask has left) and run no peer review rounds
 * (`maxPeerRounds: 0`):
 *  - the cooperative `delegate_to_society` tool (delegate-society-wiring.ts);
 *  - the routed society turn's engine (society/run-society.ts).
 * There a member runs through the tool-capable member runner (a `workerExecutor`), which mounts the society's
 * ask as the `ask_member` tool on the chat runtime's registry for that member's run only. A member that cannot
 * ask is told why in one line; no ask tool is offered that does nothing.
 *
 * Real `OmegaRuntime` for the members, one scripted model for everyone, mock emergence and decomposition. No network.
 */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type JsonValue,
  type ModelRequest,
  type RunOutput,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { createMockEmergenceProvider, functionModel } from "@omega/core/testing";
import { runSociety as runChatSociety } from "../society/run-society.js";
import { createToolCapableSocietyMemberRunner, type ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import { createCooperativeDelegateSocietyTool, createDelegateSocietyWiring } from "./delegate-society-wiring.js";

const CTX = {} as unknown as ToolExecutionContext;
const MODEL_ID = "chat-scripted";
const VERSION_REPLY = "Version 2.4.0 ships next; it adds resumable uploads.";

const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "researcher", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "implementer", dependsOn: [], successCriterion: "a list" },
];

const READ_ONLY_TOOL = {
  name: "file_search",
  description: "read-only search",
  inputSchema: { type: "object" },
  annotations: { readOnly: true },
  execute: async () => ({}) as JsonValue,
} as ToolDefinition;

const BASE_AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "base", model: MODEL_ID, tools: [READ_ONLY_TOOL.name] };

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const userText = (req: ModelRequest): string => req.messages.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
const toolResults = (req: ModelRequest): string[] => req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));

interface Log {
  readonly notesMember: ModelRequest[];
  readonly addressee: ModelRequest[];
  readonly peerReview: ModelRequest[];
}
const freshLog = (): Log => ({ notesMember: [], addressee: [], peerReview: [] });

/**
 * One scripted model for the whole chat: the "notes" member asks the first member `ask_member` offers it and
 * writes the note from the reply; the addressee answers with the version; everyone else answers plainly.
 */
function chatModel(log: Log) {
  return functionModel({
    id: MODEL_ID,
    respond: async (req) => {
      const input = userText(req);
      if (/asks you a question/u.test(req.agent.instructions)) {
        log.addressee.push(req);
        return VERSION_REPLY;
      }
      if (input.includes("validate my approach")) {
        log.peerReview.push(req);
        return "Looks fine.";
      }
      if (input.includes("Write the release note")) {
        log.notesMember.push(req);
        const offered = req.tools.find((tool) => tool.name === "ask_member");
        if (toolResults(req).length === 0 && offered !== undefined) {
          const ids = (offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
          return {
            content: "",
            toolCalls: [{ id: "call-ask-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: "Which version ships next, and what is its headline change?", context: "I am writing the release note." } }],
          };
        }
        const answer = toolResults(req).join(" ");
        return `Release note. ${answer.length > 0 ? `From my colleague: ${answer}` : "Version unknown."}`;
      }
      if (input.includes("List the bugs")) return "BUGS FIXED: the upload timeout (#41).";
      return "ok";
    },
  });
}

function chatRuntime(model: ReturnType<typeof chatModel>, approval: Pick<ConstructorParameters<typeof OmegaRuntime>[0] & object, "approveTool" | "approvalRiskThreshold"> = {}): OmegaRuntime {
  return new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(READ_ONLY_TOOL), ...approval });
}

async function runDelegate(log: Log, runtime: ToolCapableMemberRuntime, model: ReturnType<typeof chatModel>): Promise<Record<string, JsonValue>> {
  const wiring = createDelegateSocietyWiring();
  wiring.attachMemberBinding({ runtime, baseAgent: BASE_AGENT, tools: [READ_ONLY_TOOL], sessionId: "s-ask", workspaceId: "w-ask" });
  const tool = createCooperativeDelegateSocietyTool({
    provider: model,
    wiring,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
  });
  return (await tool.execute({ task: "Ship the release note and the bug list for this month" }, CTX)) as Record<string, JsonValue>;
}

describe("omega chat: society members ask each other (ask_member)", () => {
  it("delegate_to_society: the member is offered ask_member, the other member answers, and the member uses the reply", async () => {
    const log = freshLog();
    const model = chatModel(log);
    const result = await runDelegate(log, chatRuntime(model), model);
    const first = log.notesMember[0]!;
    expect(first.tools.map((tool) => tool.name)).toContain("ask_member");
    expect(first.agent.instructions).toMatch(/call ask_member; their answer comes back as the tool result\.$/u);
    expect(log.addressee).toHaveLength(1);
    expect(userText(log.addressee[0]!)).toContain("Which version ships next");
    const last = log.notesMember[log.notesMember.length - 1]!;
    expect(toolResults(last).join(" ")).toContain("2.4.0");
    expect(JSON.stringify(result)).toContain(`From my colleague: {\\"memberId\\"`);
    expect(JSON.stringify(result)).toContain("2.4.0");
    // chat runs no peer review rounds (maxPeerRounds 0).
    expect(log.peerReview).toHaveLength(0);
  });

  it("the routed society turn's engine (run-society.ts) turns askMember on for its members by default", async () => {
    const log = freshLog();
    const model = chatModel(log);
    const runner = createToolCapableSocietyMemberRunner({ runtime: chatRuntime(model), baseAgent: BASE_AGENT, tools: [READ_ONLY_TOOL], sessionId: "s-turn", workspaceId: "w-turn" });
    const result = await runChatSociety(
      { text: "Ship the release note and the bug list for this month" },
      { provider: model, emergenceProvider: createMockEmergenceProvider(), decompositionProvider: createMockDecompositionProvider(PLAN), workerExecutor: runner },
      () => undefined,
    );
    expect(log.notesMember[0]!.tools.map((tool) => tool.name)).toContain("ask_member");
    expect(log.addressee).toHaveLength(1);
    expect(toolResults(log.notesMember[log.notesMember.length - 1]!).join(" ")).toContain("2.4.0");
    expect(result.text).toContain("2.4.0");
    expect(log.peerReview).toHaveLength(0);
  });

  it("askMember: false on the routed engine: no ask tool, and the member is told in one line that it cannot ask", async () => {
    const log = freshLog();
    const model = chatModel(log);
    const runner = createToolCapableSocietyMemberRunner({ runtime: chatRuntime(model), baseAgent: BASE_AGENT, tools: [READ_ONLY_TOOL], sessionId: "s-off", workspaceId: "w-off" });
    await runChatSociety(
      { text: "Ship the release note and the bug list for this month" },
      { provider: model, emergenceProvider: createMockEmergenceProvider(), decompositionProvider: createMockDecompositionProvider(PLAN), workerExecutor: runner, askMember: false },
      () => undefined,
    );
    expect(log.notesMember[0]!.tools.map((tool) => tool.name)).not.toContain("ask_member");
    expect(log.notesMember[0]!.agent.instructions).toMatch(/ You cannot ask other members in this run: askMember is off\.$/u);
    expect(log.addressee).toHaveLength(0);
  });

  it("a member runtime with no tool registry cannot mount the tool: no ask tool, and the member is told why", async () => {
    const log = freshLog();
    const model = chatModel(log);
    const seen: AgentSpec[] = [];
    const registryless: ToolCapableMemberRuntime = {
      async run(agent, input): Promise<RunOutput> {
        seen.push(agent);
        return { id: "r", agentId: agent.id, sessionId: input.sessionId ?? "s", content: "Release note. Version unknown.", messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "t" };
      },
    };
    await runDelegate(log, registryless, model);
    expect(seen.length).toBeGreaterThan(0);
    for (const agent of seen) {
      expect(agent.tools).not.toContain("ask_member");
      expect(agent.instructions).toMatch(/ You cannot ask other members in this run: this member's runtime has no tool registry to mount the ask_member tool on\.$/u);
    }
  });

  it("the ask runs under the member runtime's approval settings: a refused ask never reaches the addressee", async () => {
    const log = freshLog();
    const model = chatModel(log);
    const asked: string[] = [];
    const runtime = chatRuntime(model, {
      approvalRiskThreshold: "low",
      approveTool: (request: ToolApprovalRequest) => { asked.push(request.toolName); return { approved: false, reason: "not now" }; },
    });
    await runDelegate(log, runtime, model);
    expect(asked).toContain("ask_member");
    expect(log.addressee).toHaveLength(0);
    expect(toolResults(log.notesMember[log.notesMember.length - 1]!).join(" ")).toContain("not now");
  });
});
