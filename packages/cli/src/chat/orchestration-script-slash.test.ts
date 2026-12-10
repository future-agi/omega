/**
 * `/scripts`: list, inspect and cancel orchestration-script runs, from the session's live registry and from the
 * journals under `<workspaceRoot>/.omega/orchestration-scripts/`. Every run here uses the inline host and a fake
 * lane launcher; no model or provider is called.
 */
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, type JsonObject, type JsonValue, type ToolExecutionContext } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { orchestrationScriptSha256, recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { FakeLaneLauncher, RUN_A, RUN_B, RUN_C, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";
import type { OrchestrationLaneOutcome, OrchestrationLaneRequest } from "./orchestration-script-lanes.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createOrchestrationRunRegistry, type OrchestrationRunRegistry } from "./orchestration-script-registry.js";
import * as slashModule from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";

// Static imports: the modules load while the file is collected, so no case pays their first load inside its timeout
// and each case passes when run alone with -t.
const loadSlash = async () => slashModule;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-scripts-slash-"));
  roots.push(root);
  return root;
}

const context = (signal?: AbortSignal): ToolExecutionContext => ({ ...(signal !== undefined ? { signal } : {}) }) as unknown as ToolExecutionContext;

async function buildTool(root: string, launcher: FakeLaneLauncher, runId = RUN_A) {
  const runs = createOrchestrationRunRegistry();
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => launcher,
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, runId)),
    journalPath: (runId) => orchestrationJournalPath(root, runId),
    host: createInlineInterpreterHost(),
    env: {},
    runs,
    newRunId: () => runId,
    now: () => 1_000
  });
  return { tool, runs };
}

function capture() {
  let text = "";
  return {
    io: { stdout: { write: (chunk: string) => { text += chunk; return true; } } } as never,
    text: () => text,
    reset: () => { text = ""; }
  };
}

async function slash(root: string, runs: OrchestrationRunRegistry | undefined, options: { json?: boolean; nowMs?: number } = {}) {
  const { createOrchestrationScriptSlashCommands } = await loadSlash();
  const out = capture();
  const commands = createOrchestrationScriptSlashCommands<{ pendingTurnInput: string | undefined }>({
    io: out.io,
    json: options.json ?? false,
    workspaceRoot: root,
    getRuns: () => runs,
    now: () => options.nowMs ?? 5_000
  });
  const command = commands.find((candidate) => candidate.name === "/scripts");
  if (command === undefined) throw new Error("/scripts is not registered");
  const ctx = { pendingTurnInput: undefined as string | undefined };
  return {
    command,
    out,
    ctx,
    run: async (line: string): Promise<string> => {
      out.reset();
      await command.run(line, ctx);
      return out.text();
    }
  };
}

/** A `/scripts list` row without its leading row number ("2. "). */
const unnumbered = (line: string): string => line.replace(/^\d+\. /u, "");
const TWO_LANES = 'phase("review"); const answers = await parallel(["a", "b"], (p) => agent(p)); return answers;';

describe("/scripts list", () => {
  it("says so when the workspace has no run", async () => {
    const root = workspace();
    const { runs } = await buildTool(root, new FakeLaneLauncher());
    const s = await slash(root, runs);
    const text = "Code scripts are on in this chat: each runs in a sandbox with the network off, after you approve its card (full-access skips the card).\n" +
      "No orchestration script runs in this workspace.\n";
    expect(await s.run("/scripts")).toBe(text);
    expect(await s.run("/scripts list")).toBe(text);
    expect(s.ctx.pendingTurnInput).toBeUndefined();
  });

  it("answers when scripts are off and says how to turn them on", async () => {
    const root = workspace();
    const s = await slash(root, undefined);
    const text = await s.run("/scripts");
    expect(text.split("\n")[0]).toBe("Code scripts are off in this chat. To turn them on, /exit and run omega chat --orchestration-scripts.");
    expect(text).toContain("No orchestration script runs in this workspace.");
  });

  it("does not turn a cancelled lane into a failure after a deferred retry of the step", async () => {
    const root = workspace();
    const cancelled = new FakeLaneLauncher({ respond: () => ({ status: "cancelled", error: "fixture was cancelled" }) });
    const { tool: first } = await buildTool(root, cancelled);
    const script = 'return await agent("Inspect fixture");';
    const owner = { sessionId: "cancel-count-fixture", userId: "operator" } as ToolExecutionContext;
    await first.execute({ script }, owner);
    const deferred = new FakeLaneLauncher({ respond: () => ({ status: "deferred", reason: "tool_budget_exhausted" }) });
    const { tool: retry } = await buildTool(root, deferred);
    expect(await retry.execute({ script, runId: RUN_A }, owner)).toMatchObject({ status: "paused", reason: "tool_budget_exhausted" });
    const journal = new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, RUN_A));
    expect((await journal.list()).filter((r) => r.stepId.startsWith("agent/")).map((r) => r.metadata?.laneStatus))
      .toEqual(["cancelled", "deferred"]);
    const s = await slash(root, undefined);
    expect(await s.run("/scripts list")).toContain("0 done · 0 failed · 1 cancelled");
    expect(JSON.parse(await s.run("/scripts list --json")).scripts.runs[0]).toMatchObject({ runId: RUN_A, done: 0, failed: 0, cancelled: 1 });
    const inspect = JSON.parse(await s.run(`/scripts inspect ${RUN_A} --json`));
    expect(inspect.scripts.run.steps.map((step: { status: string }) => step.status)).toEqual(["cancelled", "deferred"]);
  });

  it("lists live runs first with the chip, then runs on disk newest first", async () => {
    const root = workspace();
    const done = await buildTool(root, new FakeLaneLauncher(), RUN_B);
    const finished = await done.tool.execute({ script: TWO_LANES }, context()) as JsonObject;
    expect(finished.status).toBe("done");
    const failing = await buildTool(root, new FakeLaneLauncher({ respond: (request) => fail(request, "b") }), RUN_C);
    const failed = await failing.tool.execute({ script: TWO_LANES }, context()) as JsonObject;
    expect(failed.status).toBe("failed");

    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool, runs } = await buildTool(root, launcher);
    const abort = new AbortController();
    const pending = tool.execute({ script: TWO_LANES }, context(abort.signal));
    await waitUntil(() => launcher.open.length === 2 && runs.get(RUN_A)?.snapshot.counts.running === 2);
    await waitUntil(() => runs.get(RUN_A)?.phase === "review", 3_000);

    const s = await slash(root, runs, { nowMs: 66_000 });
    const lines = (await s.run("/scripts list")).trimEnd().split("\n");
    const sha = String(finished.scriptHash).slice(0, 12);
    expect(lines[0]).toMatch(/^Code scripts are on in this chat:/u);
    expect(lines[1]).toBe(`1. script ${RUN_A} · phase review · 2 running · 0 done · 0 failed · 1m 05s`);
    // RUN_C was written after RUN_B, so it comes first; the live RUN_A is not listed twice.
    expect(lines[2]).toBe(`2. ${RUN_C} · failed · attempt 1 · lanes: 1 done · 1 failed · script ${sha}`);
    expect(lines[3]).toBe(`3. ${RUN_B} · done · attempt 1 · lanes: 2 done · 0 failed · script ${sha}`);
    expect(lines.filter((line) => line.includes(RUN_A))).toHaveLength(1);

    const json = JSON.parse(await s.run("/scripts --json")) as { scripts: { action: string; enabled: boolean; live: { runId: string }[]; runs: { runId: string; status: string }[] } };
    expect(json.scripts.action).toBe("list");
    expect(json.scripts.enabled).toBe(true);
    expect(json.scripts.live.map((run) => run.runId)).toEqual([RUN_A]);
    expect(json.scripts.runs.map((run) => [run.runId, run.status])).toEqual([[RUN_C, "failed"], [RUN_B, "done"]]);

    abort.abort();
    await pending;
  });
});

describe("/scripts list: journals that do not read as a run", () => {
  it("H7: lists a run whose journal has an orphan final record, with journal_unreadable and the next step", async () => {
    const root = workspace();
    const { tool } = await buildTool(root, new FakeLaneLauncher(), RUN_B);
    expect((await tool.execute({ script: TWO_LANES }, context()) as JsonObject).status).toBe("done");
    const { orchestrationRunFinalRecord } = await import("./orchestration-script-journal.js");
    await new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, RUN_A))
      .save(orchestrationRunFinalRecord({ runId: RUN_A, attempt: 1, status: "done", value: 42 }));

    const s = await slash(root, undefined);
    const lines = (await s.run("/scripts list")).trimEnd().split("\n");
    expect(lines.map(unnumbered).filter((line) => line.startsWith(RUN_A))).toEqual([
      `${RUN_A} · journal_unreadable · its journal could not be read as a run; check .omega/orchestration-scripts/${RUN_A}/journal.json, ` +
        "or move it aside and start a new run without runId"
    ]);
    expect(lines.map(unnumbered).filter((line) => line.startsWith(`${RUN_B} · done ·`))).toHaveLength(1);
    expect(lines).not.toContain("No orchestration script runs in this workspace.");

    const json = JSON.parse(await s.run("/scripts list --json")) as { scripts: { runs: JsonObject[] } };
    expect(json.scripts.runs.find((run) => run.runId === RUN_A)).toMatchObject({ runId: RUN_A, status: "journal_unreadable", reason: "journal_unreadable" });
    expect(json.scripts.runs.find((run) => run.runId === RUN_B)).toMatchObject({ status: "done" });
  });

  it("H7: lists a copied journal with journal_mismatch and the next step", async () => {
    const root = workspace();
    const { tool } = await buildTool(root, new FakeLaneLauncher(), RUN_B);
    expect((await tool.execute({ script: TWO_LANES }, context()) as JsonObject).status).toBe("done");
    const copy = orchestrationJournalPath(root, RUN_C);
    cpSync(path.dirname(orchestrationJournalPath(root, RUN_B)), path.dirname(copy), { recursive: true });

    const s = await slash(root, undefined);
    const line = (await s.run("/scripts list")).split("\n").map(unnumbered).find((entry) => entry.startsWith(RUN_C));
    const inspect = await s.run(`/scripts inspect ${RUN_C}`);
    const json = JSON.parse(await s.run("/scripts list --json")) as { scripts: { runs: JsonObject[] } };
    expect(json.scripts.runs.find((run) => run.runId === RUN_C)).toMatchObject({ status: "journal_mismatch", reason: "journal_binding_mismatch", journalRunIds: [RUN_B] });

    // Taking the copy out of the way does not make that ID usable.
    renameSync(copy, `${copy}.aside`);
    expect(await tool.execute({ script: TWO_LANES, runId: RUN_C }, context())).toMatchObject({ status: "refused", reason: "run_not_found" });
    const guidance = "Find the original matching journal to relaunch, or start a new run without runId.";
    expect(line).toContain("journal_mismatch");
    expect(line).toContain(guidance);
    expect(inspect.trim()).toBe(line);
  });
});

function fail(request: OrchestrationLaneRequest, prompt: string): OrchestrationLaneOutcome {
  return request.prompt === prompt
    ? { status: "failed", error: "lane b broke\u001b[31m", laneTaskId: "bg-9" }
    : { status: "succeeded", text: `answer:${request.prompt}‮`, laneTaskId: "bg-1" };
}

describe("/scripts inspect", () => {
  it("UX-2: distinguishes a malformed journal from a missing run", async () => {
    const root = workspace();
    const { orchestrationJournalPath } = await import("./orchestration-script-journal.js");
    const file = orchestrationJournalPath(root, RUN_A);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, records: "not a record array" }));
    const json = await slash(root, undefined, { json: true });
    const text = await slash(root, undefined);

    expect(JSON.parse(await json.run(`/scripts inspect ${RUN_B}`)).scripts).toMatchObject({ ok: false, reason: "not_found" });
    expect.soft(JSON.parse(await json.run(`/scripts inspect ${RUN_A}`)).scripts).toMatchObject({
      ok: false, action: "inspect", runId: RUN_A, reason: "journal_unreadable"
    });
    expect(await text.run(`/scripts inspect ${RUN_A}`)).toMatch(/journal.*(?:could not be read|unreadable|malformed)/iu);
  });

  it.each([false, true])("UX-2: rejects an orphan final record (other attempt header: %s)", async (withHeader) => {
    const root = workspace();
    const { orchestrationArgsHash, orchestrationJournalPath, orchestrationRunFinalRecord, orchestrationRunHeaderRecord } = await import("./orchestration-script-journal.js");
    const journal = new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, RUN_A));
    if (withHeader) {
      const { resolveOrchestrationScriptLimits } = await import("./orchestration-script-limits.js");
      await journal.save(orchestrationRunHeaderRecord({
        runId: RUN_A, attempt: 1, scriptHash: orchestrationScriptSha256("return 1;"), argsHash: orchestrationArgsHash(null),
        limits: resolveOrchestrationScriptLimits({}), rosterIds: ["researcher"]
      }));
    }
    await journal.save(orchestrationRunFinalRecord({ runId: RUN_A, attempt: withHeader ? 2 : 1, status: "done", value: 42 }));
    const s = await slash(root, undefined);
    expect(JSON.parse(await s.run(`/scripts inspect ${RUN_A} --json`)).scripts).toMatchObject({
      ok: false, action: "inspect", runId: RUN_A, reason: "journal_unreadable"
    });
  });

  it.each(["auto", "operator"] as const)("records the %s approver with the bound hash and displays it", async (approver) => {
    const root = workspace();
    const { tool } = await buildTool(root, new FakeLaneLauncher());
    const script = "return 42;";
    const scriptSha256 = orchestrationScriptSha256(script);
    const toolCallId = `inspect-${approver}-approval`;
    const identity = { sessionId: "scripts-inspect", userId: "fixture-operator" };
    if (approver === "operator") {
      const { buildOrchestrationScriptCard } = await import("./orchestration-script-card.js");
      const card = buildOrchestrationScriptCard({ script }, { env: {} });
      if (!card.ok) throw new Error(card.reason);
      recordOrchestrationScriptApproval(toolCallId, card, { sessionId: identity.sessionId, principalId: `user:${identity.userId}` });
    }
    await expect(tool.execute({ script }, { ...context(), ...identity, toolCallId })).resolves.toMatchObject({ status: "done" });

    const records = await new FileOmegaDurableTaskJournalStore(path.join(root, ".omega", "orchestration-scripts", RUN_A, "journal.json")).list();
    expect(records.find((record) => record.stepId === "run/attempt/1")?.input).toMatchObject({ approvedScriptSha256: scriptSha256, approver });
    const text = await (await slash(root, undefined)).run(`/scripts inspect ${RUN_A}`);
    expect(text).toContain(approver === "operator" ? "approved by you (operator)" : "approved automatically in full-access mode (auto)");
    const json = JSON.parse(await (await slash(root, undefined, { json: true })).run(`/scripts inspect ${RUN_A}`));
    expect(json.scripts.run.attempts).toMatchObject([{ approver }]);
  });
  it("shows the run, its attempts and limits, and one row per step with results and errors, escaped", async () => {
    const root = workspace();
    const { tool } = await buildTool(root, new FakeLaneLauncher({ respond: (request) => fail(request, "b") }), RUN_B);
    const result = await tool.execute({ script: TWO_LANES }, context()) as JsonObject;
    expect(result.status).toBe("failed");
    const s = await slash(root, undefined);
    const text = await s.run(`/scripts inspect ${RUN_B}`);
    expect(text).toContain(`Orchestration script run ${RUN_B}\n`);
    expect(text).toContain(`sha256 ${String(result.scriptHash)}\n`);
    expect(text).toMatch(/Attempt 1 · failed · reason \S+/u);
    expect(text).toContain("Limits: up to 100 lanes in total · 4 at once · 256 items per parallel or pipeline · step timeout");
    const records = await new FileOmegaDurableTaskJournalStore(path.join(root, ".omega", "orchestration-scripts", RUN_B, "journal.json")).list();
    const steps = records.filter((record) => record.stepId.startsWith("agent/"));
    expect(steps).toHaveLength(2);
    for (const step of steps) expect(text).toContain(step.stepId.slice("agent/".length, "agent/".length + 12));
    expect(text).toMatch(/· researcher · succeeded · lane bg-1 · seq \d/u);
    expect(text).toMatch(/· researcher · failed · lane bg-9 · seq \d/u);
    expect(text).toContain("answer:a‹U+202E›");
    expect(text).toContain("error: lane b broke‹U+001B›[31m");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("‮");
    expect(text).toContain("Error: ");

    const json = JSON.parse(await (await slash(root, undefined, { json: true })).run(`/scripts inspect ${RUN_B}`)) as { scripts: { action: string; run: { runId: string; steps: unknown[] } } };
    expect(json.scripts.action).toBe("inspect");
    expect(json.scripts.run.runId).toBe(RUN_B);
    expect(json.scripts.run.steps).toHaveLength(2);
  });

  it("cuts a long result to 200 characters and shows the final result of a done run", async () => {
    const root = workspace();
    const long = "x".repeat(450);
    const { tool } = await buildTool(root, new FakeLaneLauncher({ respond: () => ({ status: "succeeded", text: long, laneTaskId: "bg-1" }) }));
    await tool.execute({ script: 'const a = await agent("one"); return { size: a.length };' }, context());
    const s = await slash(root, undefined);
    const text = await s.run(`/scripts inspect ${RUN_A}`);
    expect(text).toContain(`${"x".repeat(200)} (+250 characters)`);
    expect(text).not.toContain("x".repeat(201));
    expect(text).toContain('Result: {"size":450}');
  });

  it("adds phase and counts for a live run", async () => {
    const root = workspace();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool, runs } = await buildTool(root, launcher);
    const abort = new AbortController();
    const pending = tool.execute({ script: TWO_LANES }, context(abort.signal));
    await waitUntil(() => launcher.open.length === 2 && runs.get(RUN_A)?.phase === "review", 3_000);
    const s = await slash(root, runs);
    const text = await s.run(`/scripts inspect ${RUN_A}`);
    expect(text).toContain("Live: phase review · 2 running · 0 done · 0 failed · 4s");
    expect(text).toMatch(/· researcher · started · lane – · seq –/u);
    abort.abort();
    await pending;
  });

  it("refuses a malformed id and names an unknown one", async () => {
    const root = workspace();
    const s = await slash(root, undefined);
    expect(await s.run("/scripts inspect nope\u001b")).toBe("nope‹U+001B› is not an orchestration script run id (osr- and 16 characters from a-z and 2-7). Use a row number from /scripts list, or last for the newest run.\n");
    expect(await s.run("/scripts inspect")).toContain("Usage: /scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]");
    const jsonUsage = "/scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]";
    expect(JSON.parse(await s.run("/scripts inspect --json")).scripts).toEqual({
      ok: false, reason: "missing-arguments", error: `Usage: ${jsonUsage}`, usage: jsonUsage
    });
    expect(await s.run(`/scripts inspect ${RUN_C}`)).toBe(`No orchestration script run ${RUN_C} in this workspace.\n`);
    expect(await s.run("/scripts bogus")).toContain("Usage: /scripts");
  });
});

describe("/scripts cancel", () => {
  it("stops the lanes in flight and the journal records the stop", async () => {
    const root = workspace();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool, runs } = await buildTool(root, launcher);
    const pending = tool.execute({ script: TWO_LANES }, context());
    await waitUntil(() => launcher.open.length === 2 && runs.get(RUN_A)?.snapshot.counts.running === 2);
    const s = await slash(root, runs);
    const reply = await s.run(`/scripts cancel ${RUN_A}`);
    expect(reply.split("\n")[0]).toBe(`Cancelling ${RUN_A}: 2 lanes stopping.`);
    expect(reply).toContain(`${RUN_A} stopped: paused, reason cancelled.`);
    const result = await pending as JsonObject;
    expect(result).toMatchObject({ status: "paused", reason: "cancelled" });
    expect(launcher.open).toHaveLength(0);
    expect(runs.get(RUN_A)).toBeUndefined();

    const records = await new FileOmegaDurableTaskJournalStore(path.join(root, ".omega", "orchestration-scripts", RUN_A, "journal.json")).list();
    const final = records.find((record) => record.stepId === "run/final/1");
    expect((final?.result as JsonObject | undefined)?.reason as JsonValue).toBe("cancelled");
    const lanes = records.filter((record) => record.stepId.startsWith("agent/"));
    expect(lanes.map((record) => record.metadata?.laneStatus)).toEqual(["cancelled", "cancelled"]);

    const inspect = await s.run(`/scripts inspect ${RUN_A}`);
    expect(inspect).toContain("Attempt 1 · paused · reason cancelled");
    expect(inspect).toMatch(/· researcher · cancelled · lane – · seq \d/u);
    // DEMO-CANCELLED-COUNT: a cancelled lane is counted as cancelled, not as failed.
    expect(await s.run("/scripts list")).toContain(`${RUN_A} · paused · attempt 1 · lanes: 0 done · 0 failed · 2 cancelled · script `);
    const listed = JSON.parse(await s.run("/scripts list --json")) as { scripts: { runs: JsonObject[] } };
    expect(listed.scripts.runs.find((run) => run.runId === RUN_A)).toMatchObject({ status: "paused", done: 0, failed: 0, cancelled: 2 });
  });

  it("says a run is not running in this session", async () => {
    const root = workspace();
    const { runs } = await buildTool(root, new FakeLaneLauncher());
    const s = await slash(root, runs);
    expect(await s.run(`/scripts cancel ${RUN_C}`)).toBe(`${RUN_C} is not running in this session.\n`);
    const off = await slash(root, undefined);
    expect(await off.run(`/scripts cancel ${RUN_C}`)).toBe(`${RUN_C} is not running in this session.\n`);
    expect(await off.run("/scripts cancel bad")).toContain("is not an orchestration script run id");
  });
});

describe("/scripts registration", () => {
  it("is in the palette with its usage, category and command-only effect", async () => {
    const { CHAT_COMMAND_PALETTE, commandPaletteRecords } = await import("./command-palette.js");
    const row = CHAT_COMMAND_PALETTE.find(([name]) => name === "/scripts");
    expect(row?.[1]).toBe("code scripts: on, list, inspect or cancel runs — /scripts [on|list|inspect <runId|row number|last>|cancel <runId>]");
    const record = commandPaletteRecords([], { includeHidden: true }).find((candidate) => candidate.name === "/scripts");
    expect(record).toMatchObject({
      usage: "/scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]",
      category: "team",
      turnEffect: "command-only",
      acceptsArgs: true
    });
  }, 60_000);
});

describe("/scripts inspect by row number or last", () => {
  it("opens a listed row by number or last, and names the row count for a row past the end", async () => {
    const root = workspace();
    const { tool } = await buildTool(root, new FakeLaneLauncher());
    expect(await tool.execute({ script: "return 42;" }, context())).toMatchObject({ status: "done" });
    const s = await slash(root, undefined);
    const list = (await s.run("/scripts list")).trimEnd().split("\n");
    expect(list.find((line) => line.includes(RUN_A))).toMatch(new RegExp(`^1\\. ${RUN_A} · done · attempt 1 · 0 lanes · script `, "u"));
    expect(list.at(-1)).toBe("Open a run with /scripts inspect <row number>, /scripts inspect last (the newest run), or /scripts inspect <runId>.");
    expect(await s.run("/scripts inspect 1")).toBe(await s.run(`/scripts inspect ${RUN_A}`));
    expect(await s.run("/scripts inspect LAST")).toContain(`Orchestration script run ${RUN_A}`);
    expect(await s.run("/scripts inspect 9")).toBe("/scripts list has 1 row, so there is no row 9. Run /scripts list to see the row numbers.\n");
    expect(JSON.parse(await s.run("/scripts inspect 9 --json")).scripts).toMatchObject({ ok: false, reason: "unknown-row" });
    expect(JSON.parse(await s.run("/scripts inspect last --json")).scripts.run).toMatchObject({ runId: RUN_A, status: "done" });
  });

  it("says there is no run to open in an empty workspace", async () => {
    const s = await slash(workspace(), undefined);
    expect(await s.run("/scripts inspect last")).toBe("No orchestration script runs in this workspace, so there is no run to open.\n");
    expect(await s.run("/scripts inspect 1")).toBe("No orchestration script runs in this workspace, so there is no run to open.\n");
  });

  it("keeps /scripts cancel to run ids", async () => {
    const root = workspace();
    const { runs } = await buildTool(root, new FakeLaneLauncher());
    const s = await slash(root, runs);
    for (const ref of ["1", "last"]) {
      expect(await s.run(`/scripts cancel ${ref}`)).toBe(`${ref} is not an orchestration script run id (osr- and 16 characters from a-z and 2-7).\n`);
    }
  });

  it("last is the newest live run; the rows after it are the journals on disk", async () => {
    const root = workspace();
    const done = await buildTool(root, new FakeLaneLauncher(), RUN_B);
    expect(await done.tool.execute({ script: TWO_LANES }, context())).toMatchObject({ status: "done" });
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool, runs } = await buildTool(root, launcher);
    const abort = new AbortController();
    const pending = tool.execute({ script: TWO_LANES }, context(abort.signal));
    await waitUntil(() => launcher.open.length === 2 && runs.get(RUN_A)?.snapshot.counts.running === 2);
    const s = await slash(root, runs);
    const list = (await s.run("/scripts list")).split("\n");
    expect(list[0]).toMatch(/^Code scripts are on in this chat:/u);
    expect(list[1]).toMatch(new RegExp(`^1\\. script ${RUN_A} · `, "u"));
    expect(list[2]).toMatch(new RegExp(`^2\\. ${RUN_B} · done · attempt 1 · lanes: 2 done · 0 failed · `, "u"));
    const last = await s.run("/scripts inspect last");
    expect(last).toContain(`Orchestration script run ${RUN_A}`);
    expect(last).toContain("Live: ");
    expect(await s.run("/scripts inspect 2")).toContain(`Orchestration script run ${RUN_B}`);
    abort.abort();
    await pending;
  });
});
