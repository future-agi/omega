/**
 * `/workflow auto` means what its receipt says, on the real controller.
 *
 * Sweep flows f0027 / f0019 / f0000 / f0012 / f0007: `/workflow` showed "current: auto - answers
 * directly; the task tree or team runs only when you ask for it", but SELECTING `/workflow auto`
 * armed society auto + elastic routing. Ordinary tasks then went to an elastic team whose members
 * only get read-only tools, so "delete the build output and rebuild" printed "Team starting" and
 * came back "Done after 0 tool rounds" with nothing done.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  lastUserText,
  runSettleCleanups,
  settleTurn,
  startPressureController,
  systemText,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

const teamStarted = (messages: readonly { readonly id: string }[]): boolean =>
  messages.some((message) => message.id.startsWith("soc-plan-start-") || message.id.startsWith("soc-plan-"));

describe("/workflow auto is the launch default", () => {
  it("selecting it keeps ordinary tasks on the direct route (no society lane armed)", async () => {
    const { controller, provider, c } = await startPressureController(false);
    const launchRouting = controller.societyRoutingMode?.();

    controller.setWorkflowMode?.("auto");
    expect(controller.workflowMode?.()).toBe("auto");
    expect(controller.societyMode?.()).toBe(false);
    expect(controller.societyRoutingMode?.()).toBe(launchRouting);

    await settleTurn(controller, c, "compare the retry logic in the three HTTP clients");
    expect(teamStarted(c.messages)).toBe(false);
    expect(provider.requests.some((request) => lastUserText(request).includes("compare the retry logic"))).toBe(true);
  }, 60_000);
});

describe("a task that needs writes or commands never goes to the read-only team", () => {
  it("with /society-mode elastic on, it answers directly and says why", async () => {
    const { controller, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto");
    controller.setSocietyElastic?.(true);
    expect(controller.workflowMode?.()).toBe("elastic");

    await settleTurn(controller, c, "delete the build output and rebuild");
    expect(teamStarted(c.messages)).toBe(false);
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(
      /answered directly — this task changes files or runs commands, and team members can only read/,
    ), { timeout: 10_000 });
    expect(systemText(c.messages)).not.toMatch(/Say "use the team"/);
  }, 60_000);

  it("\"use the team to fix …\" — the escape hatch the notice teaches — is floored too", async () => {
    // fx1 review, rig case rv-workflow: this phrasing printed "Team starting", the member and the
    // root both said "Done after 0 tool rounds", and the requested file was never written.
    const { controller, provider, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto");
    controller.setSocietyElastic?.(true);
    expect(controller.workflowMode?.()).toBe("elastic");

    await settleTurn(controller, c, "use the team to fix the failing tests");
    expect(teamStarted(c.messages)).toBe(false);
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(
      /answered directly — this task changes files or runs commands, and team members can only read/,
    ), { timeout: 10_000 });
    // The single agent got the turn, so its full tool set can do the work.
    expect(provider.requests.some((request) => lastUserText(request).includes("use the team to fix the failing tests"))).toBe(true);
  }, 60_000);
});
