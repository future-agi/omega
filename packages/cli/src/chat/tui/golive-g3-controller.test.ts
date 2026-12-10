import { afterEach, describe, expect, it, vi } from "vitest";
import { startPressureController, runSettleCleanups, settleTurn, settledCount, systemText } from "./settle-fixture.test-helper.js";
import { societyFanOutPlan } from "../../society/engagement-gate.js";

afterEach(runSettleCleanups);
const ORIGINAL_CT05_TASK = "PW-TEXT a team task about the README TAG=so1";
const TEAM_TASK = "Compare the retry logic in three independent HTTP clients";

describe("G3 fixed on route and actual process activity", () => {
  it("CT-04: enabling a route does not create a running society process", async () => {
    const { controller, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto");
    controller.setSocietyMode?.(true);
    expect(controller.listProcesses?.().filter(p => p.kind === "society" && p.status === "running")).toEqual([]);
    await settleTurn(controller, c, "What happened?");
    expect(controller.listProcesses?.().filter(p => p.kind === "society" && p.status === "running")).toEqual([]);
  }, 40_000);

  it("CT-05: exact bug-bash task hits the shared conversational floor", () => {
    const plan = societyFanOutPlan({ text: ORIGINAL_CT05_TASK, requestText: ORIGINAL_CT05_TASK, operatorRequested: true });
    expect(plan).toMatchObject({ engage: false, route: "fast", members: 1, floored: true, forced: false });
    expect(societyFanOutPlan({ text: `use the team: ${ORIGINAL_CT05_TASK}`, operatorRequested: true })).toMatchObject({ engage: true, forced: true });
  });

  it("CT-05: fixed on answers a conversational question directly", async () => {
    const { controller, provider, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto"); controller.setSocietyMode?.(true);
    await settleTurn(controller, c, "What happened?");
    expect(systemText(c.messages)).toContain("answered directly");
    expect(c.status.some(s => /Team starting|assembling a team/.test(s.statusLabel ?? ""))).toBe(false);
    expect(provider.requests.length).toBeGreaterThan(0);
  }, 40_000);

  it("CT-05: fixed on engages the team for a parallelizable read-only task", async () => {
    const { controller, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto"); controller.setSocietyMode?.(true);
    expect(societyFanOutPlan({ text: TEAM_TASK, requestText: TEAM_TASK, operatorRequested: true }).engage).toBe(true);
    controller.submit(TEAM_TASK);
    await vi.waitFor(() => expect(c.status.some(s => /Team starting|assembling a team/.test(s.statusLabel ?? ""))).toBe(true), { timeout: 20_000 });
    controller.interrupt();
  }, 40_000);
});


describe("G3 CT-04 team activity lifetime", () => {
  it.each(["complete", "cancel"] as const)("CT-04: a running team is active only until %s", async (outcome) => {
    vi.stubEnv("OMEGA_SOCIETY_ROSTER_SEED", "0");
    const { controller, provider, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto"); controller.setSocietyMode?.(true);
    const settled = settledCount(c.status);
    // Hold the team's first model reply so the run is still open when the process list is read. (A delay wrapped around
    // provider.generate after start does not reach the controller, which holds the provider's methods; the run then ends
    // before the first read.)
    const release = provider.holdNextTurn();
    controller.submit(TEAM_TASK);
    await vi.waitFor(() => expect(c.status.some(s => /Team starting|assembling a team/.test(s.statusLabel ?? ""))).toBe(true), { timeout: 20_000 });
    await vi.waitFor(() => expect(controller.listProcesses?.().filter(p => p.kind === "society" && p.status === "running")).toHaveLength(1), { timeout: 5_000 });
    if (outcome === "cancel") { controller.interrupt(); release(); }
    else { release(); await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThan(settled), { timeout: 40_000 }); }
    await vi.waitFor(() => expect(controller.listProcesses?.().filter(p => p.kind === "society" && p.status === "running")).toEqual([]), { timeout: 5_000 });
  }, 65_000);
});
