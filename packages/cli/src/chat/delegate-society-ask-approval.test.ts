/**
 * delegate-society-ask-approval.test — lead ruling 261 (3c): an ask from omega chat's read-only member runner runs
 * under the ASKER's memberApproval.
 *
 * The runner mounts the society's `context.askMember` as `ask_member` on the chat runtime's registry, and that
 * runtime keeps its own approval settings (here the default threshold, which lets a low-risk tool run unasked). So
 * the ask itself waits for the society's `memberApproval`: with settings that require approval for it, the
 * addressee does not run and no ask message exists until `approveTool` decides, and a refusal is the member's
 * failed tool result, recorded on the society's trace. Controls: no memberApproval asks nobody, and the chat
 * runtime's own gate still applies (delegate-society-ask.test.ts).
 *
 * Real core `runSociety`, a real `OmegaRuntime` for the members, one scripted model, mock emergence and
 * decomposition. No network.
 */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  OmegaRuntime,
  ProviderRegistry,
  runSociety,
  ToolRegistry,
  type AgentSpec,
  type JsonValue,
  type ModelRequest,
  type SocietyMemberApproval,
  type ToolApprovalDecision,
  type ToolDefinition,
} from "@omega/core";
import { createMockEmergenceProvider, functionModel } from "@omega/core/testing";
import { createToolCapableSocietyMemberRunner } from "../society/tool-member-runner.js";

const MODEL_ID = "chat-ask-approval";
const VERSION_REPLY = "Version 2.4.0 ships next; it adds resumable uploads.";
const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
];
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "cy", name: "Cy", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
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

interface Log { readonly notes: ModelRequest[]; readonly addressee: ModelRequest[] }

/** The "notes" member asks the first member ask_member offers it, then writes the note from the tool result. */
function chatModel(log: Log) {
  return functionModel({
    id: MODEL_ID,
    respond: async (req) => {
      if (/asks you a question/u.test(req.agent.instructions)) {
        log.addressee.push(req);
        return VERSION_REPLY;
      }
      if (userText(req).includes("Write the release note")) {
        log.notes.push(req);
        const offered = req.tools.find((tool) => tool.name === "ask_member");
        if (toolResults(req).length === 0 && offered !== undefined) {
          const ids = (offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
          return { content: "", toolCalls: [{ id: "call-ask-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: "Which version ships next?" } }] };
        }
        return `Release note. ${toolResults(req).join(" ")}`;
      }
      return "BUGS FIXED: the upload timeout (#41).";
    },
  });
}

async function runWithChatRunner(log: Log, memberApproval: SocietyMemberApproval | undefined) {
  const model = chatModel(log);
  // The chat runtime keeps its default approval settings: a low-risk tool such as ask_member runs unasked there.
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(READ_ONLY_TOOL) });
  const runner = createToolCapableSocietyMemberRunner({ runtime, baseAgent: BASE_AGENT, tools: [READ_ONLY_TOOL], sessionId: "s-approval", workspaceId: "w-approval" });
  return runSociety("Ship the release note and the bug list", CANDIDATES, { societyId: "chat-ask-approval" }, {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: model,
    workerExecutor: runner,
    askMember: true,
    ...(memberApproval !== undefined ? { memberApproval } : {}),
  });
}

type Event = { kind: string; message?: { metadata?: Record<string, unknown> }; metadata?: Record<string, unknown> };
const askMessages = (result: Awaited<ReturnType<typeof runSociety>>): Event[] =>
  (result.trace.events as unknown as readonly Event[]).filter((e) => e.kind === "agent.message.sent" && typeof e.message?.metadata?.["askId"] === "string");
const refusals = (result: Awaited<ReturnType<typeof runSociety>>): Record<string, unknown>[] =>
  (result.trace.events as unknown as readonly Event[]).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-ask-member-refused").map((e) => e.metadata!);

describe("omega chat's member runner: an ask runs under the asker's memberApproval", () => {
  it("the ask waits for approveTool: the addressee runs only after it, and the member uses the reply", async () => {
    const log: Log = { notes: [], addressee: [] };
    const pending: number[] = [];
    const asked: string[] = [];
    const result = await runWithChatRunner(log, {
      approvalRiskThreshold: "low",
      approveTool: async (request): Promise<ToolApprovalDecision> => {
        asked.push(request.toolName);
        pending.push(log.addressee.length);
        await new Promise((resolve) => setTimeout(resolve, 30));
        pending.push(log.addressee.length);
        return { approved: true };
      },
    });
    expect(asked).toEqual(["ask_member"]);
    expect(pending).toEqual([0, 0]);
    expect(log.addressee).toHaveLength(1);
    expect(toolResults(log.notes.at(-1)!).join(" ")).toContain("2.4.0");
    expect(askMessages(result)).toHaveLength(2);
    expect(refusals(result)).toEqual([]);
  });

  it("a refusal is the member's failed tool result: the addressee never runs, no ask message, and the refusal is recorded", async () => {
    const log: Log = { notes: [], addressee: [] };
    const result = await runWithChatRunner(log, { approvalRiskThreshold: "low", approveTool: () => ({ approved: false, reason: "not now" }) });
    expect(log.addressee).toHaveLength(0);
    expect(toolResults(log.notes.at(-1)!).join(" ")).toContain("not now");
    expect(askMessages(result)).toEqual([]);
    expect(refusals(result)).toEqual([expect.objectContaining({ reason: "approval", tool: "ask_member", subtaskId: "notes", refusal: "not now" })]);
  });

  it("without memberApproval nobody is asked and the ask runs", async () => {
    const log: Log = { notes: [], addressee: [] };
    const result = await runWithChatRunner(log, undefined);
    expect(log.addressee).toHaveLength(1);
    expect(askMessages(result)).toHaveLength(2);
  });
});
