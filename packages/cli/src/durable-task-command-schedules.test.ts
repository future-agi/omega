import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { durableTaskCommand, durableTaskSchedulePlanCommand } from "./durable-task-command.js";

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string }> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => ((out += String(c)), true)) as typeof process.stdout.write);
  try {
    return { code: await run(), out };
  } finally {
    spy.mockRestore();
  }
}
afterEach(() => vi.restoreAllMocks());

describe("durable-task schedule-plan: text mode, schedule files, cadence parsing", () => {
  it("prints the human plan (due vs not due) and writes the plan file with --out", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "el-dt-"));
    const out = path.join(dir, "plan.json");
    const due = await capture(() => durableTaskSchedulePlanCommand(["--schedule-id", "s", "--task-id", "t", "--cadence", "daily", "--last-run-at", "2026-06-07T00:00:00.000Z", "--now", "2026-06-09T00:00:00.000Z", "--out", out]));
    expect(due.out).toContain("Durable-task schedule plan: s");
    expect(due.out).toContain("Due: yes (interval_elapsed)");
    expect(due.out).toContain(`Plan written: ${out}`);
    expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ scheduleId: "s", due: true });
    const notDue = await capture(() => durableTaskSchedulePlanCommand(["--schedule-id", "s", "--task-id", "t", "--cadence", "daily", "--last-run-at", "2026-06-08T23:00:00.000Z", "--now", "2026-06-09T00:00:00.000Z"]));
    expect(notDue.out).toContain("Due: no (not_due)");
  });

  it("reads a schedule from a file (object, array and {schedules}), and --force overrides the cadence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "el-dt-"));
    const f = path.join(dir, "s.json");
    await writeFile(f, JSON.stringify({ scheduleId: "weekly-report", taskId: "report", cadence: "weekly", lastRunAt: "2026-06-08T00:00:00.000Z", expectedStepIds: ["a", "a", "b"], metadata: { team: "x" } }));
    const r = await capture(() => durableTaskSchedulePlanCommand(["--schedule-file", f, "--now", "2026-06-09T00:00:00.000Z", "--force", "--json"]));
    const plan = JSON.parse(r.out).plan;
    expect(plan).toMatchObject({ scheduleId: "weekly-report", due: true, dueReason: "forced", cadence: "weekly" });
    await writeFile(f, JSON.stringify([{ scheduleId: "one", taskId: "t" }]));
    expect(JSON.parse((await capture(() => durableTaskSchedulePlanCommand(["--schedule", f, "--json"]))).out).plan.scheduleId).toBe("one");
    await writeFile(f, JSON.stringify({ schedules: [{ scheduleId: "a", taskId: "t" }, { scheduleId: "b", taskId: "t" }] }));
    await expect(durableTaskSchedulePlanCommand(["--schedules", f])).rejects.toThrow("Expected exactly one durable-task schedule, received 2");
  });

  it("rejects bad cadence, bad interval, missing ids, non-object files and unknown subcommands", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "el-dt-"));
    const f = path.join(dir, "s.json");
    await expect(durableTaskSchedulePlanCommand(["--schedule-id", "s", "--task-id", "t", "--cadence", "fortnightly"])).rejects.toThrow(/cadence/i);
    await expect(durableTaskSchedulePlanCommand(["--schedule-id", "s", "--task-id", "t", "--cadence", "interval"])).rejects.toThrow(/intervalMs/);
    await expect(durableTaskSchedulePlanCommand(["--schedule-id", "s", "--task-id", "t", "--interval-ms", "-3"])).rejects.toThrow(/interval/i);
    await expect(durableTaskSchedulePlanCommand(["--task-id", "t"])).rejects.toThrow("Usage: omega durable-task schedule-plan");
    await writeFile(f, JSON.stringify(["not an object"]));
    await expect(durableTaskSchedulePlanCommand(["--schedule-file", f])).rejects.toThrow("must be a JSON object");
    await writeFile(f, JSON.stringify({ taskId: "t" }));
    await expect(durableTaskSchedulePlanCommand(["--schedule-file", f])).rejects.toThrow(/scheduleId/);
    await expect(durableTaskCommand(["bogus"])).rejects.toThrow("Unknown durable-task command: bogus");
    const help = await capture(() => durableTaskCommand(["help"]));
    expect(help.code).toBe(0);
    expect(help.out).toContain("omega durable-task schedule-plan");
    expect((await capture(() => durableTaskCommand(["plan", "--schedule-id", "s", "--task-id", "t", "--json"]))).code).toBe(0);
  });
});
