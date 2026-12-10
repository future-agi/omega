// Headless `omega chat "<prompt>"`: a one-shot run that changed files in the workspace is asked to run the workdir's
// own tests before it finishes, up to 3 reminders, and `--verify-gate off` (or the chat config's `"verifyGate": "off"`)
// turns that off. A scripted provider, a temp workspace and an in-memory session store; no network.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  VERIFY_GATE_NUDGE_TEXT,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const EMPTY_EXECUTED_SPEC_CONTRACT = JSON.stringify({
  deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: []
});
// The chat assembly's organs call the same provider; their requests are not the agent's turn.
const ORGAN_AGENT_IDS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor", "chat-forage-relevance", "chat-forge-codegen", "chat-model-skeptic-verifier",
  "harness-metacognition", "harness-forage-relevance", "harness-forge-codegen"
]);

const call = (name: string, args: Record<string, unknown>, id = name): ModelResponse =>
  ({ content: "", toolCalls: [{ id, name, arguments: args as ToolCall["arguments"] }] });
const done: ModelResponse = { content: "Done." };
const write = (id = "write-1"): ModelResponse => call("file_write", { path: "answer.py", content: "ANSWER = 42\n" }, id);

/** Answers the agent's own requests from a script, and every organ or verifier request with a fixed reply. */
class ScriptedChatProvider implements ModelProvider {
  readonly id = "fixture-headless-gate";
  readonly supports = ["text"] as const;
  readonly agentRequests: ModelRequest[] = [];
  constructor(private readonly script: readonly ModelResponse[]) {}
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) {
      return { content: EMPTY_EXECUTED_SPEC_CONTRACT };
    }
    if (ORGAN_AGENT_IDS.has(request.agent.id)) return { content: "ok" };
    this.agentRequests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
    const response = this.script[this.agentRequests.length - 1];
    if (response === undefined) throw new Error(`unexpected agent request ${this.agentRequests.length}`);
    return response;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  /** The gate's reminders in the agent's latest request. */
  reminders(): Message[] {
    return (this.agentRequests.at(-1)?.messages ?? []).filter((message) => message.role === "user" && message.content === VERIFY_GATE_NUDGE_TEXT);
  }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A trusted temp workspace (with `test_x.py` unless `tests` is false) and its own OMEGA_HOME. */
function workspaceWith(options: { readonly tests?: boolean; readonly homeConfig?: Record<string, unknown> } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-ws-"));
  dirs.push(home, workspace);
  if (options.tests !== false) writeFileSync(path.join(workspace, "test_x.py"), "from answer import ANSWER\n\ndef test_answer():\n    assert ANSWER == 42\n", "utf8");
  if (options.homeConfig !== undefined) writeFileSync(path.join(home, "config.json"), JSON.stringify(options.homeConfig), "utf8");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env });
  return { workspace, env };
}

async function runChat(script: readonly ModelResponse[], args: readonly string[], options: { readonly tests?: boolean; readonly homeConfig?: Record<string, unknown>; readonly stdin?: readonly string[] } = {}) {
  const { workspace, env } = workspaceWith(options);
  const provider = new ScriptedChatProvider(script);
  let text = "";
  const code = await chatCommand(["--json", "--model", provider.id, "--session", "headless-gate", ...args], {
    stdout: { write: (value: string) => ((text += value), true) },
    isTty: false,
    env,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    sleep: async () => {},
    confirm: async () => true,
    ...(options.stdin !== undefined ? { stdin: (async function* () { yield* options.stdin!; })() } : {})
  });
  const records = text.split("\n").flatMap((line) => {
    try { const value = JSON.parse(line) as Record<string, unknown>; return typeof value.turn === "number" ? [value] : []; } catch { return []; }
  });
  return { code, text, provider, records, record: records.at(-1) };
}

describe("headless omega chat: the verify gate on a one-shot run", () => {
  it("a one-shot that changed a file in a workdir with tests gets the gate's reminder in its next request after it answers", async () => {
    const run = await runChat([write(), done, done, done, done], ["fix it"]);
    expect(run.code).toBe(0);
    const [first, second] = run.provider.agentRequests;
    expect(first?.messages.some((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(false);
    expect(second?.messages.some((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(false);
    const third = run.provider.agentRequests[2];
    // Chat may add its own system context after the user turn; the reminder is the request's last user message.
    expect(third?.messages.filter((message) => message.role === "user").at(-1)).toMatchObject({ content: VERIFY_GATE_NUDGE_TEXT, metadata: { runtimeContinuation: "verify_before_finish" } });
  });

  it("with the agent running nothing after its change, three reminders, then the next answer ends the turn and counts an override", async () => {
    const run = await runChat([write(), done, done, done, done], ["fix it"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(5);
    expect(run.provider.reminders()).toHaveLength(3);
    expect(run.record?.content).toBe("Done.");
    expect(run.record?.verifyGate).toMatchObject({ nudges: 3, overridden: 1, qualifyingChecks: 0 });
  });

  it("in a workdir without tests, a successful command after the change clears the gate", async () => {
    const run = await runChat([write(), call("terminal_exec", { command: "echo checked" }, "check-1"), done], ["fix it"], { tests: false });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(3);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.verifyGate).toMatchObject({ nudges: 0, overridden: 0, fallback: true });
  });

  it("a read-only one-shot in a workdir with tests gets no reminder: the read and the answer are its only requests", async () => {
    const run = await runChat([call("file_read", { path: "test_x.py" }, "read-1"), { content: "The test checks that ANSWER is 42." }], ["what does the test check?"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.agentRequests.flatMap((request) => request.messages).some((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(false);
    expect(run.record?.verifyGate).toMatchObject({ verifyGateEvaluations: 1, nudges: 0, overridden: 0 });
  });

  it("--verify-gate off ends the changed-file run at its first answer, with no reminder and no gate counters", async () => {
    const run = await runChat([write(), done], ["--verify-gate", "off", "fix it"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.content).toBe("Done.");
    expect(run.record !== undefined && "verifyGate" in run.record).toBe(false);
  });

  it("the chat config's verifyGate off turns the gate off, and --verify-gate on overrides it", async () => {
    const off = await runChat([write(), done], ["fix it"], { homeConfig: { verifyGate: "off" } });
    expect(off.code).toBe(0);
    expect(off.provider.agentRequests).toHaveLength(2);
    expect(off.record !== undefined && "verifyGate" in off.record).toBe(false);
    const on = await runChat([write(), done, done, done, done], ["--verify-gate", "on", "fix it"], { homeConfig: { verifyGate: "off" } });
    expect(on.provider.reminders()).toHaveLength(3);
    expect(on.record?.verifyGate).toMatchObject({ nudges: 3, overridden: 1 });
  });

  it("a --verify-gate value other than on or off is refused before any model request", async () => {
    const run = await runChat([done], ["--verify-gate", "maybe", "fix it"]);
    expect(run.code).toBe(2);
    expect(run.provider.agentRequests).toHaveLength(0);
  });

  it("an interactive line-mode turn is not gated", async () => {
    const run = await runChat([write(), done], [], { stdin: ["fix it", "/exit"] });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record !== undefined && "verifyGate" in run.record).toBe(false);
  });
});
