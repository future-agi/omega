/**
 * A REDUCED run nobody can answer that goes on past a refusal names it (lead ruling 120, Q2).
 *
 * In a reduced directory with nobody to answer, a command, a network tool or a forge tool stops the run
 * (reduced-run-stop.test.ts). Every other call the gate refuses is a refusal: the call does not run, the model reads the
 * reason and the run goes on. That is a `file_write` with no confirmation handler, a `file_delete`, and an orchestration
 * card. Such a run used to end like any other, the turn record listing no refusal and the session line saying only how
 * many turns it had, so a script saw a plain success. Now:
 *
 * - the turn's `--json` record lists every refusal in `refused` (the tool, its call id, the reason the model read);
 * - text mode prints one line after the reply that names the refused calls, and the session's last line names them too;
 * - a slash command whose nested run refused a call (`/delegate`) prints the same record or line after it;
 * - a turn interrupted after a refusal reports it with that turn: in its `--json` record (`interrupted`), or in text
 *   mode on the line after the interrupt notice. It used to wait in the latch for the next turn's record, so a `--json`
 *   session that ended there never printed it;
 * - in plan mode the stop is still checked first, so a command stops the run where plan mode would have refused it, and
 *   a call plan mode refuses is listed as a refusal.
 *
 * Controls: a trusted directory lists nothing, and its records are as before. No network and no model: the provider is
 * scripted, and the gate refuses before any of these tools runs.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./directory-trust.js";
import { PLAN_MODE_REFUSAL_PREFIX } from "./operator-state.js";
import { REDUCED_DIRECTORY_STOPPED_CODE } from "./reduced-run-stop.js";

const cleanup: (() => void)[] = [];

beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  const home = mkdtempSync(path.join(tmpdir(), "omega-refusals-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

function workspaceWith(decision: DirectoryTrustDecision | undefined): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-refusals-ws-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "notes.txt"), "notes\n");
  if (decision !== undefined) recordDirectoryTrustDecision({ workspaceRoot: dir, decision, sessionId: "ceremony", env: process.env });
  return dir;
}

const SIDE_AGENTS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor"]);
const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/** The three refused calls of the ruling: a write with no handler, a delete, and an orchestration card. */
const REFUSED_CALLS: readonly ToolCall[] = [
  { id: "write-1", name: "file_write" as ToolCall["name"], arguments: { path: "summary.txt", content: "summary\n" } },
  { id: "delete-1", name: "file_delete" as ToolCall["name"], arguments: { path: "notes.txt" } },
  { id: "tree-1", name: "run_task_tree" as ToolCall["name"], arguments: { task: "summarise the notes in two lanes" } }
];

/** Each run makes `steps` in order, one model step each, then answers "FINAL ANSWER: done". */
class StepsProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  constructor(readonly id: string, private readonly steps: readonly (readonly ToolCall[])[]) {}
  protected response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    const messages = request.messages as readonly Message[];
    const lastUser = messages.map((message) => message.role).lastIndexOf("user");
    const stepsTaken = messages.slice(lastUser).filter((message) => message.role === "assistant").length;
    const calls = this.steps[stepsTaken];
    return calls !== undefined ? { content: "", toolCalls: [...calls] } : { content: "FINAL ANSWER: done" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/**
 * Turn 1 makes `steps` as {@link StepsProvider} does, then interrupts the turn (the session's own abort, as a barge-in
 * does) in the stream of the step after them. Every later turn answers at once.
 */
class InterruptedAfterStepsProvider extends StepsProvider {
  turn = 0;
  interrupt: (() => void) | undefined;
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.turn === 1 ? this.response(request) : { content: "FINAL ANSWER: hello" };
    const finalStep = request.tools.length > 0 && request.toolChoice !== "none" && !SIDE_AGENTS.has(request.agent.id) && response.toolCalls === undefined;
    if (this.turn === 1 && finalStep) {
      yield { kind: "model.stream.delta", content: "partial " };
      this.interrupt?.();
      yield { kind: "model.stream.delta", content: "LATE " };
    }
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function pipedChat(input: {
  readonly decision: DirectoryTrustDecision | undefined;
  readonly script: readonly string[];
  readonly steps: readonly (readonly ToolCall[])[];
  readonly json?: boolean;
  readonly interruptAfterSteps?: boolean;
}) {
  const workspace = workspaceWith(input.decision);
  const id = `refusals-${input.decision ?? "undecided"}`;
  const interrupting = input.interruptAfterSteps === true ? new InterruptedAfterStepsProvider(id, input.steps) : undefined;
  const provider = interrupting ?? new StepsProvider(id, input.steps);
  const buffer: string[] = [];
  async function* lines(): AsyncIterable<string> {
    for (const line of input.script) yield line;
  }
  const exitCode = await chatCommand([...(input.json === false ? [] : ["--json"]), "--model", provider.id, "--session", "refusals"], {
    stdout: { write: (value: string) => { buffer.push(value); return true; } },
    isTty: false,
    provider,
    workspace,
    env: process.env,
    stdin: lines(),
    ...(interrupting !== undefined ? { onTurnStart: (turn: number, abort: () => void) => { interrupting.turn = turn; interrupting.interrupt = abort; } } : {})
  });
  const out = buffer.join("");
  const records = out.split("\n").filter((line) => line.startsWith("{") && line.includes("\"turn\"")).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { exitCode, out, records, workspace };
}

const refusedTools = (record: Record<string, unknown> | undefined): string[] =>
  ((record?.refused ?? []) as { tool: string }[]).map((refusal) => refusal.tool);

describe("omega chat, REDUCED directory, nobody to answer: a run that goes on past a refusal names it", () => {
  it("--json: the turn record lists the write, the delete and the orchestration card, with each call id and reason", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["tidy the notes", "/exit"], steps: [REFUSED_CALLS] });
    expect(run.exitCode).toBe(0);
    expect(run.records).toHaveLength(1);
    const record = run.records[0]!;
    expect(record).not.toHaveProperty("stopped");
    expect(record.refused).toEqual([
      { tool: "file_write", callId: "write-1", reason: expect.stringContaining("File write to summary.txt requires review") },
      { tool: "file_delete", callId: "delete-1", reason: expect.stringContaining("Delete declined: notes.txt.") },
      { tool: "run_task_tree", callId: "tree-1", reason: expect.stringContaining("task-tree step") }
    ]);
    // Each refusal is also the failed result the model read, and none of the three ran.
    for (const refusal of record.refused as { tool: string; reason: string }[]) {
      expect(JSON.stringify(record.toolResults), refusal.tool).toContain(JSON.stringify(refusal.reason).slice(1, -1));
    }
    expect(existsSync(path.join(run.workspace, "summary.txt"))).toBe(false);
    expect(existsSync(path.join(run.workspace, "notes.txt"))).toBe(true);
  }, 120_000);

  it("text mode: a line after the reply names the refused calls, and so does the session's last line", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["tidy the notes", "/exit"], steps: [REFUSED_CALLS], json: false });
    expect(run.exitCode).toBe(0);
    expect(run.out).toContain(
      "\n  refused, and did not run: file_write, file_delete, run_task_tree. The run went on without them; each refusal's reason is in its tool result.\n"
    );
    expect(run.out).toMatch(/\nsession \S+ ended \(1 turn; refused, and did not run: file_write, file_delete, run_task_tree\)\.\n/);
  }, 120_000);

  it("a slash command whose nested run refused a call: one record after the command lists it", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["/delegate coder write a summary", "/exit"], steps: [[REFUSED_CALLS[0]!]] });
    expect(run.exitCode).toBe(0);
    const listed = run.records.filter((record) => record.refused !== undefined);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ input: "/delegate coder write a summary" });
    expect(refusedTools(listed[0])).toEqual(["file_write"]);
    expect(existsSync(path.join(run.workspace, "summary.txt"))).toBe(false);
  }, 120_000);

  it("--json: a turn interrupted after a refusal lists it in its own record, not the next turn's", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["tidy the notes", "say hello", "/exit"], steps: [[REFUSED_CALLS[1]!]], interruptAfterSteps: true });
    expect(run.exitCode).toBe(0);
    expect(run.records).toHaveLength(2);
    const [interrupted, next] = run.records;
    expect(interrupted).toMatchObject({ turn: 1, input: "tidy the notes", interrupted: true, refused: [{ tool: "file_delete", callId: "delete-1" }] });
    expect(String((interrupted?.refused as { reason: string }[])[0]?.reason)).toContain("Delete declined: notes.txt.");
    expect(next).toMatchObject({ turn: 2, input: "say hello" });
    expect(next).not.toHaveProperty("refused");
    expect(existsSync(path.join(run.workspace, "notes.txt"))).toBe(true);
  }, 120_000);

  it("text mode: a turn interrupted after a refusal names it on the line after the interrupt notice", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["tidy the notes", "/exit"], steps: [[REFUSED_CALLS[1]!]], json: false, interruptAfterSteps: true });
    expect(run.exitCode).toBe(0);
    const notice = run.out.indexOf("⊘ interrupted");
    const line = run.out.indexOf("\n  refused, and did not run: file_delete. The run went on without them; each refusal's reason is in its tool result.\n");
    expect(notice).toBeGreaterThan(-1);
    expect(line).toBeGreaterThan(notice);
    expect(run.out.indexOf("\nsession ")).toBeGreaterThan(line);
    expect(run.out).toMatch(/\nsession \S+ ended \(1 turn; refused, and did not run: file_delete\)\.\n/);
  }, 120_000);

  it("plan mode: the stop is checked first, so a command stops the run; the write plan mode refused is listed before it", async () => {
    const steps = [[REFUSED_CALLS[0]!], [{ id: "ls-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "ls" } }]];
    const run = await pipedChat({ decision: "reduced", script: ["/mode plan", "tidy the notes", "say hello", "/exit"], steps });
    expect(run.exitCode).toBe(1);
    const [refusals, stopped, ...rest] = run.records;
    expect(rest).toEqual([]);
    expect(refusals).toMatchObject({ input: "tidy the notes", refused: [{ tool: "file_write", callId: "write-1" }] });
    expect(String((refusals?.refused as { reason: string }[])[0]?.reason)).toMatch(new RegExp(`^${PLAN_MODE_REFUSAL_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    expect(stopped).toMatchObject({ input: "tidy the notes", stopped: { code: REDUCED_DIRECTORY_STOPPED_CODE, tool: "terminal_exec", kind: "command" } });
  }, 120_000);

  it("control: in a trusted directory the same turn lists nothing, and its record is as before", async () => {
    const run = await pipedChat({ decision: "trusted", script: ["tidy the notes", "/exit"], steps: [REFUSED_CALLS] });
    expect(run.exitCode).toBe(0);
    expect(run.records).toHaveLength(1);
    expect(run.records[0]).not.toHaveProperty("refused");
    const text = await pipedChat({ decision: "trusted", script: ["tidy the notes", "/exit"], steps: [REFUSED_CALLS], json: false });
    expect(text.out).not.toContain("refused, and did not run");
  }, 180_000);
});
