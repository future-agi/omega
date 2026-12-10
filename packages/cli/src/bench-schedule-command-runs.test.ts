import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { benchSchedulePlanCommand, benchScheduleRunsCommand } from "./bench-schedule-command.js";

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

const planArgs = (tmp: string, id: string, extra: string[] = []) => [
  "--schedule-id", id, "--preset", "public-subset", "--omega-agent", "--model", "futureagi/omega-terminal",
  "--now", "2026-06-04T00:00:00.000Z", "--run-id", `${id}-run`, "--output-dir", path.join(tmp, "runs"),
  "--schedule-run-store", path.join(tmp, "runs.json"), ...extra
];

describe("bench schedule: plan text mode, record, and the runs listing/filters", () => {
  it("text-mode plan records the run, writes plan and manifest, and the runs command lists, filters and rejects bad flags", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "el-bs-"));
    const planPath = path.join(tmp, "p.json");
    const manifestPath = path.join(tmp, "m.json");
    const a = await capture(() => benchSchedulePlanCommand(planArgs(tmp, "alpha", ["--force", "--record", "--out", planPath, "--manifest-out", manifestPath])));
    expect(a.code).toBe(0);
    expect(a.out).toContain(`Plan written: ${planPath}`);
    expect(a.out).toContain(`Manifest written: ${manifestPath}`);
    expect(a.out).toMatch(/Scheduled run recorded: \S+ \(planned\)/);
    expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({ scheduleId: "alpha", due: true });
    // a second, NOT-due schedule recorded as skipped
    await capture(() => benchSchedulePlanCommand(planArgs(tmp, "beta", ["--cadence", "daily", "--last-run-at", "2026-06-03T23:00:00.000Z", "--record", "--record-status", "skipped"])));

    const storeArgs = ["--schedule-run-store", path.join(tmp, "runs.json")];
    const all = await capture(() => benchScheduleRunsCommand(storeArgs));
    expect(all.out).toContain("Runs: 2");
    expect(all.out).toMatch(/alpha-run|schedule=alpha/);

    const json = (args: string[]) => capture(() => benchScheduleRunsCommand([...storeArgs, ...args, "--json"])).then((r) => JSON.parse(r.out) as { count: number; records: { scheduleId: string; status: string }[] });
    expect((await json(["--schedule-id", "beta"])).records.map((r) => r.scheduleId)).toEqual(["beta"]);
    expect((await json(["--status", "skipped"])).count).toBe(1);
    expect((await json(["--due"])).records.map((r) => r.scheduleId)).toEqual(["alpha"]);
    expect((await json(["--not-due"])).records.map((r) => r.scheduleId)).toEqual(["beta"]);
    expect((await json(["--limit", "1"])).count).toBe(1);
    expect((await json(["--preset", "no-such-preset"])).count).toBe(0);
    expect((await json(["--run-id", "alpha-run"])).records.map((r) => r.scheduleId)).toEqual(["alpha"]);

    const actions = await capture(() => benchScheduleRunsCommand([...storeArgs, "--next-actions"]));
    expect(actions.out).toContain("Scheduled benchmark run next actions:");
    expect(actions.out).toContain("Next command: unavailable");
    const actionsJson = await json(["--next-actions"]);
    expect(actionsJson.count).toBe(2);

    await expect(benchScheduleRunsCommand([...storeArgs, "--status", "bogus"])).rejects.toThrow("Unsupported scheduled benchmark run status: bogus");
    await expect(benchSchedulePlanCommand(planArgs(tmp, "c", ["--cadence", "fortnightly"]))).rejects.toThrow("Unsupported benchmark schedule cadence: fortnightly");
    await expect(benchSchedulePlanCommand(planArgs(tmp, "c", ["--metadata", "[1]"]))).rejects.toThrow("--metadata must be a JSON object");
  });
});
