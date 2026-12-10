import { createHash } from "node:crypto";
import { InMemoryOmegaDurableTaskJournalStore, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import type { BackgroundTaskToolStartResult, BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { createBackgroundLaneLauncher } from "./orchestration-script-lanes.js";
import type { OrchestrationRunRegistryWriter } from "./orchestration-script-registry.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";

// Load new modules per test so a missing module on the carried revision does not prevent the other tests from running.
const CARD_MODULE = "./orchestration-script-card.js";
const APPROVAL_MODULE = "./orchestration-script-approval.js";
const REGISTRY_MODULE = "./orchestration-script-registry.js";
type Card = ReturnType<typeof import("./orchestration-script-card.js").buildOrchestrationScriptCard>;
const loadCard = async (): Promise<{
  buildOrchestrationScriptCard: (input: unknown, options: { env: Record<string, string> }) => Card;
}> => await import(/* @vite-ignore */ CARD_MODULE);
const loadApproval = async (): Promise<{
  recordOrchestrationScriptApproval: typeof import("./orchestration-script-approval.js").recordOrchestrationScriptApproval;
}> => await import(/* @vite-ignore */ APPROVAL_MODULE);
const loadRegistry = async (): Promise<{
  createOrchestrationRunRegistry: () => OrchestrationRunRegistryWriter;
}> => await import(/* @vite-ignore */ REGISTRY_MODULE);

const sha256 = (script: string) => createHash("sha256").update(Buffer.from(script, "utf8")).digest("hex");
const context = (toolCallId?: string) => ({ sessionId: "ux-fixture", userId: "fixture-operator", ...(toolCallId !== undefined ? { toolCallId } : {}) }) as ToolExecutionContext;
type GetLauncher = Parameters<typeof createOrchestrationScriptTool>[0]["getLauncher"];

function buildTool(getLauncher: GetLauncher, runs?: OrchestrationRunRegistryWriter) {
  const journals = new Map<string, InMemoryOmegaDurableTaskJournalStore>();
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher,
    getSubagents: () => TEST_ROSTER,
    openJournal(runId) {
      let journal = journals.get(runId);
      if (journal === undefined) {
        journal = new InMemoryOmegaDurableTaskJournalStore();
        journals.set(runId, journal);
      }
      return journal;
    },
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A,
    ...(runs !== undefined ? { runs } : {})
  });
  return { tool, journals };
}

const RAW_CARD_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}]|(?=\p{Zs})[^ ]/u;
const ESCAPE_MARKER = /‹U\+([0-9A-F]{4,6})›/gu;

function decodeCard(text: string, lineCount: number, label: string): string {
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    expect(line, `${label}, card line ${i + 1}`).not.toMatch(RAW_CARD_CONTROL);
  }
  const heading = lines.findIndex((line) => line.startsWith("Script ("));
  expect(heading, label).toBeGreaterThanOrEqual(0);
  const rows = lines.slice(heading + 1);
  if (rows.at(-1) === "") rows.pop();
  expect(rows, label).toHaveLength(lineCount);
  return rows.map((row, i) => {
    const match = /^ *([0-9]+) *│ (.*)$/u.exec(row);
    expect(match, `${label}, script row ${i + 1}`).not.toBeNull();
    expect(Number(match![1]), label).toBe(i + 1);
    const encoded = match![2]!;
    expect(encoded.replace(ESCAPE_MARKER, ""), label).not.toContain("‹");
    // One pass: a decoded marker opener can be part of literal marker-shaped source text.
    return encoded.replace(ESCAPE_MARKER, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
  }).join("\n");
}

function generatedScripts(): string[] {
  const chars = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, i) => String.fromCodePoint(first + i));
  const pieces = [
    "const x = 1;", "  ", "\n", "\r\n", "\t", "\x00", "\x1b[31m", "\x1b]0;title\x07", "\x7f", "\x85", "\x9b2J",
    ...chars(0x202a, 0x202e), ...chars(0x2066, 0x2069), ...chars(0x200b, 0x200f),
    "\u061c", "\u2060", "\ufeff", "\u2028", "\u2029", "\u{1f600}", "e\u0301", "\u00e9", "‹", "‹U+0041›",
    "\u00a0", "\u00ad", "\ufe0f", "\u{e0061}", "\u{100000}", "\u0378"
  ];
  let seed = 0x0a37be51;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 8;
  };
  return Array.from({ length: 300 }, (_, i) => {
    // Place raw samples in a block comment to keep all generated programs syntactically valid.
    const body = [pieces[i % pieces.length]!, ...Array.from({ length: 1 + next() % 30 }, () => pieces[next() % pieces.length]!)];
    return `${i % 2 === 0 ? "\n" : ""}/* ${body.join("")} */\r\n\treturn await agent("case-${i}");${["", "\n", "  \n\n"][i % 3]}`;
  });
}

function fakeBackground() {
  const tasks: ChatBackgroundTask[] = [];
  const starts = new Map<string | undefined, number>();
  const cancelled: string[] = [];
  const finishers = new Map<string, () => void>();
  const running = () => tasks.filter((task) => task.status === "running");
  const runtime = {
    async startBackgroundTaskFromTool(spec: BackgroundTaskToolStartSpec): Promise<BackgroundTaskToolStartResult> {
      const stepId = spec.scriptLane?.stepId;
      starts.set(stepId, (starts.get(stepId) ?? 0) + 1);
      const id = `bg-${tasks.length + 1}`;
      const promise = new Promise<void>((resolve) => { finishers.set(id, resolve); });
      tasks.push({
        id, target: spec.agentId, task: spec.task, status: "running", carriedTurns: 0,
        startedAt: "2026-01-01T00:00:00.000Z", promise,
        ...(spec.scriptLane !== undefined ? { scriptLane: spec.scriptLane } : {})
      });
      return { ok: true, id };
    },
    getBackgroundTasks: () => tasks,
    async cancelBackgroundTask(id: string): Promise<string> {
      const task = tasks.find((candidate) => candidate.id === id);
      if (task?.status === "running") {
        cancelled.push(id);
        task.status = "cancelled";
        finishers.get(id)?.();
      }
      return "cancelled";
    }
  };
  function finish(prompt: string) {
    const task = running().find((candidate) => candidate.task === prompt);
    if (task === undefined) throw new Error(`Expected a running background task for ${prompt}`);
    task.status = "done";
    task.result = `answer:${prompt}`;
    finishers.get(task.id)?.();
  }
  return { runtime, tasks, starts, cancelled, running, finish };
}

describe("orchestration script UX acceptance", () => {
  it("round-trips 300 generated scripts through the card and reports their exact UTF-8 hashes", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    for (const [i, script] of generatedScripts().entries()) {
      const label = `generated script ${i}`;
      const input = { script };
      const card = buildOrchestrationScriptCard(input, { env: {} });
      expect(card.ok, label).toBe(true);
      if (!card.ok) throw new Error(`${label}: ${card.reason}`);
      const originalBytes = Buffer.from(script, "utf8");
      const decoded = decodeCard(card.text, card.lineCount, label);
      expect(decoded === script, `${label}, source equality`).toBe(true);
      expect(Buffer.from(decoded, "utf8").equals(originalBytes), `${label}, UTF-8 byte equality`).toBe(true);
      expect(card.byteCount, label).toBe(originalBytes.length);
      expect(card.scriptSha256, label).toBe(sha256(script));

      const launcher = new FakeLaneLauncher();
      const { tool } = buildTool(() => launcher);
      expect(await tool.execute(input, context()), label).toMatchObject({
        ok: true, sandbox: "inline", status: "done", result: `answer:case-${i}`, scriptHash: card.scriptSha256
      });
    }
  }, 30_000);

  it("accepts all 32768 bytes and refuses 32769 bytes without truncation in both card and tool", async () => {
    const before = "/*";
    const after = '\u{1f600}*/\r\nreturn "end of script";';
    const script = before + "x".repeat(32768 - Buffer.byteLength(before + after, "utf8")) + after;
    const tooLarge = script + " ";
    expect(Buffer.byteLength(script, "utf8")).toBe(32768);
    expect(Buffer.byteLength(tooLarge, "utf8")).toBe(32769);

    const { tool } = buildTool(() => new FakeLaneLauncher());
    expect(await tool.execute({ script }, context())).toMatchObject({
      ok: true, status: "done", result: "end of script", scriptHash: sha256(script)
    });
    expect.soft(await tool.execute({ script: tooLarge }, context())).toMatchObject({
      ok: false, status: "refused", reason: "script_too_large"
    });

    const { buildOrchestrationScriptCard } = await loadCard();
    expect(buildOrchestrationScriptCard({ script: tooLarge }, { env: {} })).toMatchObject({ ok: false, reason: "script_too_large" });
    const card = buildOrchestrationScriptCard({ script }, { env: {} });
    expect(card).toMatchObject({ ok: true, byteCount: 32768, scriptSha256: sha256(script) });
    if (!card.ok) throw new Error(card.reason);
    expect(decodeCard(card.text, card.lineCount, "32768-byte script")).toBe(script);
  });

  it.each([0xd800, 0xdfff])("refuses lone surrogate %i in both card and tool", async (code) => {
    const input = { script: `/*${String.fromCharCode(code)}*/ return 1;` };
    const { tool, journals } = buildTool(() => new FakeLaneLauncher());
    expect.soft(await tool.execute(input, context())).toMatchObject({ ok: false, status: "refused", reason: "script_not_well_formed" });
    expect.soft(journals.size).toBe(0);
    const { buildOrchestrationScriptCard } = await loadCard();
    expect(buildOrchestrationScriptCard(input, { env: {} })).toMatchObject({ ok: false, reason: "script_not_well_formed" });
  });

  it("binds an approval to the displayed script bytes and rejects a changed script before any lane starts", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const { recordOrchestrationScriptApproval } = await loadApproval();
    const approved = buildOrchestrationScriptCard({ script: 'return await agent("reviewed");' }, { env: {} });
    if (!approved.ok) throw new Error(approved.reason);
    const callId = "ux-red-approval";
    recordOrchestrationScriptApproval(callId, approved, { sessionId: context().sessionId, principalId: `user:${context().userId}` });
    const launcher = new FakeLaneLauncher();
    const { tool, journals } = buildTool(() => launcher);
    expect(await tool.execute({ script: 'return await agent("different");' }, context(callId))).toMatchObject({
      ok: false, status: "refused", reason: "script_not_approved"
    });
    expect(launcher.launches).toHaveLength(0);
    expect(journals.size).toBe(0);
  });

  it("adopts detached lanes on relaunch, delivers each answer once, and replays without launching", async () => {
    const fake = fakeBackground();
    const { tool } = buildTool((options) => createBackgroundLaneLauncher(fake.runtime, options));
    const script = `return await parallel(["alpha", "beta"], async (prompt) => {
      const answer = await agent(prompt);
      log(answer);
      return answer;
    });`;
    const waitMs = 5_000;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = tool.execute({ script, waitMs, maxConcurrency: 2 }, context());
      await vi.waitFor(() => expect(fake.running()).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(waitMs * 2);
      expect(await pending).toMatchObject({ ok: false, status: "paused", reason: "wait_elapsed", runId: RUN_A });
    } finally {
      vi.useRealTimers();
    }
    expect(fake.running().map((task) => task.task).sort()).toEqual(["alpha", "beta"]);
    expect(fake.cancelled).toEqual([]);
    expect(fake.starts.has(undefined)).toBe(false);
    const originalStarts = new Map(fake.starts);
    expect([...originalStarts.values()]).toEqual([1, 1]);

    // One answer is ready before relaunch; the other lane is still running when adopted.
    fake.finish("alpha");
    const resumed = tool.execute({ script, runId: RUN_A, maxConcurrency: 2, waitMs }, context());
    // The launcher queries the runtime for existing lanes. Observe that lookup before releasing beta.
    const lookup = vi.spyOn(fake.runtime, "getBackgroundTasks");
    try {
      await vi.waitFor(() => expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(2));
    } finally {
      lookup.mockRestore();
      fake.finish("beta");
    }
    const expected = { ok: true, status: "done", result: ["answer:alpha", "answer:beta"] };
    const resumedResult = await resumed as JsonObject;
    expect(resumedResult).toMatchObject({ ...expected, attempt: 2 });
    expect([...(resumedResult.logs as string[])].sort()).toEqual(expected.result);
    expect(fake.starts).toEqual(originalStarts);
    expect(fake.running()).toEqual([]);

    const replayed = await tool.execute({ script, runId: RUN_A, waitMs }, context()) as JsonObject;
    expect(replayed).toMatchObject({ ...expected, attempt: 3, counts: { launched: 0, replayed: 2 } });
    expect([...(replayed.logs as string[])].sort()).toEqual(expected.result);
    expect(fake.starts).toEqual(originalStarts);
  }, 15_000);

  it("registry cancellation cancels every in-flight lane and settles the attempt as paused", async () => {
    const { createOrchestrationRunRegistry } = await loadRegistry();
    const runs = createOrchestrationRunRegistry();
    const fake = fakeBackground();
    const { tool } = buildTool((options) => createBackgroundLaneLauncher(fake.runtime, options), runs);
    const settled = vi.fn();
    const unsubscribe = runs.subscribe((event) => { if (event.kind === "settled") settled(event.run); });
    const pending = tool.execute({
      script: 'return await parallel(["a", "b", "c"], (prompt) => agent(prompt));', maxConcurrency: 3, waitMs: 3_000
    }, context());
    try {
      await vi.waitFor(() => expect(fake.running()).toHaveLength(3));
      const ids = fake.running().map((task) => task.id).sort();
      expect(runs.cancel(RUN_A)).toBe(true);
      expect(await pending).toMatchObject({ ok: false, status: "paused", reason: "cancelled", runId: RUN_A });
      expect([...fake.cancelled].sort()).toEqual(ids);
      expect(fake.running()).toEqual([]);
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        runId: RUN_A, snapshot: expect.objectContaining({ status: "paused", reason: "cancelled" })
      }));
      expect(runs.get(RUN_A)).toBeUndefined();
    } finally {
      unsubscribe();
      runs.cancel(RUN_A);
      for (const task of fake.running()) fake.finish(task.task);
      await pending;
    }
  }, 12_000);

  it("reports phases in order, strips their markers from logs, and permits a local const phase", async () => {
    const { tool } = buildTool(() => new FakeLaneLauncher());
    const withPhases = 'phase("scan"); log("scanning"); phase("review"); log("reviewing"); return 1;';
    const localPhase = 'const phase = "local"; log(phase); return phase;';
    expect.soft(await tool.execute({ script: withPhases }, context())).toMatchObject({
      ok: true, status: "done", scriptHash: sha256(withPhases), phases: ["scan", "review"], logs: ["scanning", "reviewing"], result: 1
    });
    const localTool = buildTool(() => new FakeLaneLauncher()).tool;
    const local = await localTool.execute({ script: localPhase }, context());
    expect(local).toMatchObject({ ok: true, status: "done", logs: ["local"], result: "local" });
    expect(local).not.toHaveProperty("phases");
  });

  it.each([
    { options: { laneToolCalls: 0 }, reason: "invalid_lane_tool_calls" },
    { options: { laneToolCalls: 201 }, reason: "invalid_lane_tool_calls" },
    { options: { laneToolCalls: 1.5 }, reason: "invalid_lane_tool_calls" },
    { options: { laneToolCalls: "8" }, reason: "invalid_lane_tool_calls" },
    { options: { laneToolCalls: null }, reason: "invalid_lane_tool_calls" },
    { options: { carryHistory: "yes" }, reason: "invalid_carry_history" },
    { options: { carryHistory: null }, reason: "invalid_carry_history" }
  ])("refuses $options with $reason in both card and tool", async ({ options, reason }) => {
    const input: JsonObject = { script: 'return await agent("work");', ...options };
    const launcher = new FakeLaneLauncher();
    const { tool } = buildTool(() => launcher);
    expect.soft(await tool.execute(input, context())).toMatchObject({ ok: false, status: "refused", reason });
    expect.soft(launcher.launches).toHaveLength(0);
    const { buildOrchestrationScriptCard } = await loadCard();
    expect(buildOrchestrationScriptCard(input, { env: {} })).toMatchObject({ ok: false, reason });
  });
});
