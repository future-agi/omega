import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { keyAlone } from "./tui/prompt-ready.test-helper.js";
import path from "node:path";
import {
  InMemoryMemoryStore, type JsonObject, type LocalSandbox, type ModelProvider, type ModelRequest,
  type ModelResponse, type ModelStreamEvent, type ToolApprovalRequest
} from "@omega/core";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import * as approvals from "./orchestration-script-approval.js";
import * as runs from "./orchestration-script-run.js";
import { ORCHESTRATION_SCRIPT_TOOL_NAME } from "./orchestration-script-tool.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatTuiController, TuiApprovalDecision, TuiApprovalDenyCause, TuiApprovalRequest, TuiStatus } from "./tui/types.js";
import type { ChatCommandIo } from "./types.js";

const REFUSAL = "This script contains text that looks like a secret or a private path; it cannot be approved here.";
const REFUSAL_CODE = "script_display_redaction";
const SECRET = ["sk", "exampleSyntheticKey".repeat(2)].join("-");
const PRIVATE_PATH = "/home/fixture/.ssh/fixture.conf";
const PLAIN_SCRIPT = 'const greeting = "hello  world";\n  return greeting + args.suffix;';
const TOOL_CALL_ID = "orchestration-display-fixture";
const CHAT = { sessionId: "display-fixture", userId: "operator" };
const sandbox = { root: "/work", inspectCommand: () => ({ unresolved: [] }) } as unknown as LocalSandbox;

function makeLineGate() {
  let output = "";
  const read = vi.fn(async () => "o");
  const io: ChatCommandIo = {
    env: {},
    stdout: { write: (text) => { output += text; return true; } },
    readControlLine: read
  };
  const approve = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, () => true);
  return { approve, read, output: () => output };
}

function approvalRequest(args: JsonObject): ToolApprovalRequest {
  return {
    id: "display-approval",
    toolName: ORCHESTRATION_SCRIPT_TOOL_NAME,
    callId: TOOL_CALL_ID,
    arguments: args,
    reason: "high-risk tool",
    risk: "high",
    annotations: { risk: "high", provenance: { kind: "local", source: "@omega/cli/chat/orchestration-script-tool" } }
  };
}

function provider(args: JsonObject): ModelProvider {
  const respond = (request: ModelRequest): ModelResponse => {
    if (["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id)) {
      return { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
    }
    if (request.messages.some((message) => message.role === "tool" && message.toolCallId === TOOL_CALL_ID)) {
      return { content: "The orchestration fixture finished." };
    }
    return { content: "", toolCalls: [{ id: TOOL_CALL_ID, name: ORCHESTRATION_SCRIPT_TOOL_NAME, arguments: args }] };
  };
  return {
    id: "fixture", supports: ["text"],
    generate: async (request) => respond(request),
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const response = respond(request);
      for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
      if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
      yield { kind: "model.stream.completed", response };
    }
  };
}

let controller: ChatTuiController | undefined;
let workspace: string | undefined;
afterEach(async () => {
  cleanup();
  if (controller !== undefined) await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  if (workspace !== undefined) await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  controller = workspace = undefined;
  approvals.takeOrchestrationScriptApproval(TOOL_CALL_ID, approvals.orchestrationApprovalOwner(CHAT));
  vi.restoreAllMocks();
});

const cases = [
  { name: "a secret-shaped script literal", input: { script: `return ${JSON.stringify(SECRET)};` }, hidden: SECRET },
  { name: "a private-path script literal", input: { script: `return ${JSON.stringify(PRIVATE_PATH)};` }, hidden: PRIVATE_PATH },
  { name: "a secret-shaped args value", input: { script: "return args.payload;", args: { payload: SECRET } }, hidden: SECRET }
] as const;

describe("orchestration approval display redaction", () => {
  it.each(cases)("refuses $name in the full-screen approval overlay", async ({ input, hidden }) => {
    // The approval bridge is real; a regression can reach the run launcher spy but cannot start a child.
    const start = vi.spyOn(runs, "startOrchestrationRun").mockRejectedValue(new Error("test must not start a run"));
    const record = vi.spyOn(approvals, "recordOrchestrationScriptApproval");
    const fixtureRoot = path.join(import.meta.dirname, "../../../../.omega");
    await mkdir(fixtureRoot, { recursive: true });
    workspace = await mkdtemp(path.join(fixtureRoot, "orchestration-display-"));
    const live = createLiveTuiController({
      io: { provider: provider(input), memory: new InMemoryMemoryStore(), workspace, env: { OMEGA_HOME: path.join(workspace, ".home") } },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto", "--orchestration-scripts"],
      workspaceRoot: workspace
    });
    controller = live;
    const cards: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    await live.start({
      onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {},
      onThinking: () => {}, onStatus: (frame) => status.push(frame),
      onApproval: (request) => cards.push(request), onExit: () => {}, onModelOptions: () => {}
    });
    live.setWorkflowMode?.("direct");
    live.submit("Run the orchestration fixture.");
    await vi.waitFor(() => expect(cards).toHaveLength(1), { timeout: 15_000 });
    const card = cards[0]!;
    expect(card.kind).toBe("orchestration-script");
    const decide = vi.fn((decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause) =>
      live.resolveApproval(card.id, decision, cause));
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={card}
      onDecide={decide} columns={140} rows={44} />);
    await vi.waitFor(() => expect(lastFrame()).toContain("Omega will not run this orchestration script"));
    expect.soft(lastFrame()).toContain(REFUSAL);
    expect.soft(lastFrame()).not.toContain(hidden);
    expect.soft(lastFrame()).not.toContain("[redacted");
    expect.soft(card.allowedDecisions).toEqual(["deny"]);
    // `1` is the once shortcut after the overlay's arming window.
    await new Promise((resolve) => setTimeout(resolve, 700));
    stdin.write("1"); await keyAlone();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect.soft(decide).not.toHaveBeenCalled();
    if (decide.mock.calls.length === 0) stdin.write("\u001b");
    await vi.waitFor(() => expect(status.some((frame) => frame.settledTurn === true && frame.busy === false)).toBe(true), { timeout: 15_000 });
    expect(record).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  }, 30_000);

  it.each(cases)("refuses $name in line mode without reading an approval", async ({ input, hidden }) => {
    const { approve, read, output } = makeLineGate();
    const decision = await approve(approvalRequest(input), CHAT);
    expect.soft(decision).toMatchObject({ approved: false, reason: expect.stringContaining(REFUSAL), metadata: { refusal: REFUSAL_CODE } });
    expect.soft(output()).toContain(REFUSAL);
    expect.soft(output()).not.toContain(hidden);
    expect.soft(output()).not.toContain("[o] once");
    expect.soft(read).not.toHaveBeenCalled();
    expect(approvals.takeOrchestrationScriptApproval(TOOL_CALL_ID, approvals.orchestrationApprovalOwner(CHAT))).toBeUndefined();
  });

  it("shows each byte of a plain script and its args in line mode and records the approval", async () => {
    const { approve, read, output } = makeLineGate();
    const args = { suffix: " !" };
    expect((await approve(approvalRequest({ script: PLAIN_SCRIPT, args }), CHAT)).approved).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    expect(output()).toContain('   1 │ const greeting = "hello  world";\n');
    expect(output()).toContain("   2 │   return greeting + args.suffix;\n");
    expect(output()).toContain('   2 │   "suffix": " !"\n');
    expect(approvals.takeOrchestrationScriptApproval(TOOL_CALL_ID, approvals.orchestrationApprovalOwner(CHAT))).toMatchObject({
      scriptSha256: approvals.orchestrationScriptSha256(PLAIN_SCRIPT), argsSha256: approvals.orchestrationArgsSha256(args),
      rosterBinding: expect.objectContaining({ fingerprint: expect.any(String) })
    });
  });
});
