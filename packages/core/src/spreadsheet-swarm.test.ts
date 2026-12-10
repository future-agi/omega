import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { OmegaAppRunOptions } from "./framework.js";
import type { ModelRequest, ModelResponse, RunOutput } from "./types.js";
import { createSpreadsheetSwarm, parseCsv, SPREADSHEET_SWARM_MAX_CELLS, toCsv } from "./spreadsheet-swarm.js";

// Deterministic local function providers and stub apps only: no external model evidence.
function output(content = "answer", extra: Partial<RunOutput> = {}): RunOutput {
  return { id: "run-test", agentId: "test", sessionId: "session", traceId: "trace", content,
    messages: [], toolResults: [], learningItems: [], memoriesWritten: [], ...extra };
}
function stubApp(respond: (id: string, input: string, options?: OmegaAppRunOptions) => RunOutput | Promise<RunOutput>) {
  return { run: vi.fn(async (id: string, input: string, options?: OmegaAppRunOptions) => respond(id, input, options)) };
}
function userText(request: ModelRequest): string {
  return String(request.messages.filter((message) => message.role === "user").at(-1)?.content);
}

describe("createSpreadsheetSwarm", () => {
  it("runs every agent x task cell through app.run with at most `concurrency` cells in flight", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const ids = ["alpha", "beta", "gamma"];
    const app = createOmega({
      agents: ids.map((id) => agent({ id, name: id, instructions: `You are ${id}`, model: id, sandbox: { mode: "none" } })),
      providers: ids.map((id) => ({ id, supports: ["text" as const], async generate(request: ModelRequest): Promise<ModelResponse> {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return { content: `${id}:${userText(request)}` };
      } }))
    });
    const tasks = ["t1", "t2", "t3", "t4"];
    const result = await createSpreadsheetSwarm({ app, agents: ids, concurrency: 2 }).run(tasks);
    expect(maxInFlight).toBe(2);
    expect(result.rows).toHaveLength(12);
    // Task-major order, agents in configured order, whatever the completion order.
    expect(result.rows.map((row) => [row.task, row.agentId])).toEqual(tasks.flatMap((task) => ids.map((id) => [task, id])));
    for (const row of result.rows) {
      expect(row).toMatchObject({ status: "completed", output: `${row.agentId}:${row.task}` });
      expect(row.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("defaults to four cells in flight", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const app = stubApp(async (id, input) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return output(`${id}/${input}`);
    });
    const result = await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["1", "2", "3", "4", "5"]);
    expect(maxInFlight).toBe(4);
    expect(result.rows.every((row) => row.status === "completed")).toBe(true);
  });

  it("keeps one failing cell from failing the table", async () => {
    const app = stubApp((id, input) => {
      if (id === "b" && input === "2") throw new Error("cell broke");
      if (id === "a" && input === "1") return output("", { handoff: { to: "x" } as never });
      return output(`${id}${input}`);
    });
    const result = await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["1", "2"]);
    expect(result.rows.map((row) => row.status)).toEqual(["failed", "completed", "completed", "failed"]);
    expect(result.rows[3]!.error).toBeInstanceOf(Error);
    expect((result.rows[3]!.error as Error).message).toBe("cell broke");
    expect((result.rows[0]!.error as Error).message).toMatch(/incomplete: handoff/);
    expect(result.rows[1]).toMatchObject({ output: "b1" });
    expect(result.rows[1]).not.toHaveProperty("error");
  });

  it("gives every cell its own session derived from sessionId, shares signal and identity, and refuses resume state", async () => {
    const app = stubApp(() => output());
    const controller = new AbortController();
    await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["x", "y"], {
      signal: controller.signal, sessionId: "s-1", userId: "u-1", orgId: "o-1", workspaceId: "w-1"
    });
    expect(app.run).toHaveBeenCalledTimes(4);
    for (const call of app.run.mock.calls) {
      expect(call[2]).toMatchObject({ signal: controller.signal, userId: "u-1", orgId: "o-1", workspaceId: "w-1" });
      expect(call[2]?.agentId).toBeUndefined();
    }
    expect(app.run.mock.calls.map((call) => call[2]?.sessionId)).toEqual(["s-1/a/0", "s-1/b/0", "s-1/a/1", "s-1/b/1"]);
    app.run.mockClear();
    await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["x"], { userId: "u-1" });
    for (const call of app.run.mock.calls) expect(call[2]?.sessionId).toBeUndefined();
    app.run.mockClear();
    await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["x"], {
      signal: controller.signal, sessionId: "s-1", userId: "u-1", orgId: "o-1", workspaceId: "w-1"
    });
    await expect(createSpreadsheetSwarm({ app, agents: ["a"] }).run(["x"], { journal: {} as never }))
      .rejects.toThrow("Spreadsheet swarm run options do not support journal.");
    expect(app.run).toHaveBeenCalledTimes(2);
  });

  it("stops starting cells on abort and marks the cells it never started aborted", async () => {
    const controller = new AbortController();
    let started = 0;
    const app = stubApp(async (_id, _input, options) => {
      started++;
      if (started === 2) controller.abort(new Error("stop"));
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (options?.signal?.aborted) throw options.signal.reason;
      return output("done");
    });
    const result = await createSpreadsheetSwarm({ app, agents: ["a"], concurrency: 2 }).run(["1", "2", "3", "4", "5"], { signal: controller.signal });
    expect(app.run).toHaveBeenCalledTimes(2);
    expect(result.rows.map((row) => row.status)).toEqual(["aborted", "aborted", "aborted", "aborted", "aborted"]);
    expect(result.rows.slice(2).every((row) => row.durationMs === 0 && row.error === controller.signal.reason)).toBe(true);
  });

  it("runs nothing when the signal is already aborted", async () => {
    const app = stubApp(() => output());
    const result = await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["1"], { signal: AbortSignal.abort() });
    expect(app.run).not.toHaveBeenCalled();
    expect(result.rows.map((row) => row.status)).toEqual(["aborted", "aborted"]);
  });

  it("refuses a table over the cell cap before any run", async () => {
    const app = stubApp(() => output());
    const swarm = createSpreadsheetSwarm({ app, agents: ["a", "b", "c"], maxCells: 5 });
    await expect(swarm.run(["1", "2"])).rejects.toThrow(RangeError);
    await expect(swarm.run(["1", "2"])).rejects.toThrow("6 cells (3 agents x 2 tasks) exceed maxCells 5.");
    expect(app.run).not.toHaveBeenCalled();
    const wide = createSpreadsheetSwarm({ app, agents: ["a", "b"] });
    await expect(wide.run(Array.from({ length: SPREADSHEET_SWARM_MAX_CELLS / 2 + 1 }, (_, index) => `t${index}`))).rejects.toThrow(RangeError);
    expect(app.run).not.toHaveBeenCalled();
    expect(SPREADSHEET_SWARM_MAX_CELLS).toBe(1000);
  });

  it("refuses a huge sparse task array before reading it", async () => {
    const app = stubApp(() => output());
    const started = performance.now();
    await expect(createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(new Array<string>(1e8)))
      .rejects.toThrow("200000000 cells (2 agents x 100000000 tasks) exceed maxCells 1000.");
    expect(performance.now() - started).toBeLessThan(250);
    expect(app.run).not.toHaveBeenCalled();
  });

  it("stops reading a CSV once it holds more tasks than the cell cap allows", async () => {
    const app = stubApp(() => output());
    const swarm = createSpreadsheetSwarm({ app, agents: ["a", "b"], maxCells: 4 });
    // Three tasks already exceed 4 cells: the malformed record after them is never parsed.
    await expect(swarm.run({ csv: 'task\n1\n2\n3\n"bad"x\n' })).rejects.toThrow("at least 6 cells (2 agents x at least 3 tasks) exceed maxCells 4.");
    await expect(createSpreadsheetSwarm({ app, agents: ["a", "b", "c", "d", "e"], maxCells: 3 }).run({ csv: "task\nx\n" }))
      .rejects.toThrow("at least 5 cells (5 agents x at least 1 tasks) exceed maxCells 3.");
    await expect(swarm.run({ csv: "task\n1\n\n2\n" })).resolves.toMatchObject({ rows: [{ task: "1" }, { task: "1" }, { task: "2" }, { task: "2" }] });
    expect(app.run).toHaveBeenCalledTimes(4);
  });

  it("refuses invalid configuration and tasks before any run", async () => {
    const app = stubApp(() => output());
    expect(() => createSpreadsheetSwarm({ app, agents: [] })).toThrow(RangeError);
    expect(() => createSpreadsheetSwarm({ app, agents: ["a", "a"] })).toThrow(/distinct/);
    expect(() => createSpreadsheetSwarm({ app, agents: ["a"], concurrency: 0 })).toThrow(RangeError);
    expect(() => createSpreadsheetSwarm({ app, agents: ["a"], concurrency: 1.5 })).toThrow(RangeError);
    expect(() => createSpreadsheetSwarm({ app, agents: ["a"], maxCells: 1001 })).toThrow(RangeError);
    expect(() => createSpreadsheetSwarm({ app: {} as never, agents: ["a"] })).toThrow(TypeError);
    const swarm = createSpreadsheetSwarm({ app, agents: ["a"] });
    await expect(swarm.run([])).rejects.toThrow(TypeError);
    await expect(swarm.run(["ok", "  "])).rejects.toThrow(TypeError);
    await expect(swarm.run({ csv: "name\nx\n" })).rejects.toThrow('CSV has no "task" column.');
    expect(app.run).not.toHaveBeenCalled();
  });

  it("refuses a native app whose runtime has a constructor journal", () => {
    const app = createOmega({
      agents: [agent({ id: "a", name: "a", instructions: "a", model: "m", sandbox: { mode: "none" } })],
      providers: [{ id: "m", supports: ["text"], async generate() { return { content: "x" }; } }],
      journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "shared-app-journal" }
    });
    expect(() => createSpreadsheetSwarm({ app, agents: ["a"] })).toThrow(/constructor journal/);
  });
});

describe("spreadsheet swarm CSV", () => {
  it("reads the task column of an RFC 4180 table with quotes, commas and newlines", async () => {
    const csv = '﻿id,task,owner\r\n1,"Say ""hi"", then stop",ann\r\n2,"line one\nline two",bob\n3,plain,\n';
    const app = stubApp((id, input) => output(`${id}<${input}>`));
    const result = await createSpreadsheetSwarm({ app, agents: ["a"] }).run({ csv });
    expect(result.rows.map((row) => row.task)).toEqual(['Say "hi", then stop', "line one\nline two", "plain"]);
  });

  it("round-trips quotes, newlines and formula prefixes through toCsv", async () => {
    const tasks = ['quote "x", comma', "two\r\nlines", "=SUM(A1:A2)", "+1", "-2", "@cmd", "plain"];
    const app = stubApp((_id, input) => output(input.startsWith("=") ? "=HYPERLINK(\"http://x\")" : `echo ${input}`));
    const result = await createSpreadsheetSwarm({ app, agents: ["a"] }).run(tasks);
    const csv = result.toCsv();
    expect(csv.split("\r\n")[0]).toBe("agentId,task,status,output,error,durationMs");
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv).toContain("'+1");
    expect(csv).toContain("'-2");
    expect(csv).toContain("'@cmd");
    expect(csv).not.toMatch(/(^|,)[=+\-@]/m);
    const back = parseCsv(csv);
    expect(back[0]).toEqual(["agentId", "task", "status", "output", "error", "durationMs"]);
    const read = back.slice(1).map((row) => row[1]!);
    expect(read).toEqual(tasks.map((task) => /^[=+\-@]/.test(task) ? `'${task}` : task));
    // The task column of the written table is a valid swarm input.
    const again = await createSpreadsheetSwarm({ app, agents: ["a"] }).run({ csv });
    expect(again.rows.map((row) => row.task)).toEqual(read);
  });

  it("writes failed cells' error messages and empty output", async () => {
    const app = stubApp(() => { throw new Error("boom, \"bad\""); });
    const result = await createSpreadsheetSwarm({ app, agents: ["a"] }).run(["t"]);
    const [, row] = parseCsv(result.toCsv());
    expect(row!.slice(0, 5)).toEqual(["a", "t", "failed", "", 'boom, "bad"']);
    expect(Number(row![5])).toBeGreaterThanOrEqual(0);
  });

  it("writes the table even when a cell rejected with a value that has no string form", async () => {
    const hostile = { [Symbol.toPrimitive]() { throw new Error("no string"); } };
    const app = stubApp((id) => { throw id === "a" ? Object.create(null) : hostile; });
    const result = await createSpreadsheetSwarm({ app, agents: ["a", "b"] }).run(["t"]);
    const rows = parseCsv(result.toCsv()).slice(1);
    expect(rows.map((row) => row.slice(0, 5))).toEqual([["a", "t", "failed", "", "[unprintable error]"], ["b", "t", "failed", "", "[unprintable error]"]]);
  });

  it("refuses malformed CSV", () => {
    expect(() => parseCsv('task\n"open')).toThrow(/unterminated/i);
    expect(() => parseCsv('task\n"a"b')).toThrow(/after a closing quote/i);
    expect(() => parseCsv('task\n"a"\rb,c')).toThrow(SyntaxError);
    expect(() => parseCsv("task\na\rb")).toThrow(SyntaxError);
    expect(() => parseCsv("task\na\r")).toThrow(SyntaxError);
    expect(parseCsv('task\r\n"a"\r\nb\r\n')).toEqual([["task"], ["a"], ["b"]]);
    expect(parseCsv('task\n"a\rb"\n')).toEqual([["task"], ["a\rb"]]);
    expect(toCsv([["a", "b,c"], ["=x", ""]])).toBe('a,"b,c"\r\n\'=x,\r\n');
  });
});
