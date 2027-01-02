/**
 * `/goal status` is a question, on the REAL controller.
 *
 * Sweep flow f0010 (flow-goal-loop-with-typing) measured `/goal status` typed during a standing loop
 * printing `goal: goal=status`: the word was not a loop verb, so it fell through to the passive
 * `/goal <text>` set, and every later prompt carried "Active goal: status" until `/goal clear`.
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

function allRequestText(request: { readonly messages: readonly { readonly content: unknown }[] }): string {
  return JSON.stringify(request.messages);
}

describe("/goal status reads the goal — it never becomes the goal", () => {
  it("with no loop running: reports the (unset) goal, and the next prompt carries no 'Active goal: status'", async () => {
    const { controller, provider, c } = await startPressureController(false);

    controller.dispatchSlash!("/goal status");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal: none/), { timeout: 10_000 });
    expect(systemText(c.messages)).not.toMatch(/goal: status/);

    await settleTurn(controller, c, "hello there");
    const turn = provider.requests.find((request) => lastUserText(request).includes("hello there"));
    expect(turn).toBeDefined();
    expect(allRequestText(turn!)).not.toContain("Active goal: status");
  }, 60_000);

  it("with a goal set: /goal show reports it unchanged", async () => {
    const { controller, c } = await startPressureController(false);

    controller.dispatchSlash!("/goal ship the parser fix");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal: ship the parser fix/), { timeout: 10_000 });
    const before = c.messages.length;
    controller.dispatchSlash!("/goal show");
    await vi.waitFor(() => expect(systemText(c.messages.slice(before))).toMatch(/goal: ship the parser fix/), { timeout: 10_000 });
    expect(systemText(c.messages)).not.toMatch(/goal: show/);
  }, 60_000);

  it("with a loop running: reports the loop, and leaves the session goal alone", async () => {
    const { controller, provider, c } = await startPressureController(false);
    const releaseTurn = provider.holdNextTurn();

    controller.dispatchSlash!("/goal run polish the widget --max-iterations 1");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal loop started/), { timeout: 10_000 });
    controller.dispatchSlash!("/goal status");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal loop running — "polish the widget"/), { timeout: 10_000 });
    expect(systemText(c.messages)).not.toMatch(/goal: status/);

    releaseTurn();
    controller.dispatchSlash!("/goal stop");
  }, 60_000);
});

describe("live controller activeGoal status indicator & /goal pause/resume/stop lifecycle", () => {
  it("emits activeGoal status on /goal <text>, /goal run, /goal pause, /goal status (while paused), and /goal stop", async () => {
    const { controller, provider, c } = await startPressureController(false);

    const currentGoal = () =>
      [...c.status].reverse().find((frame) => Object.hasOwn(frame, "activeGoal"))?.activeGoal;

    // Passive /goal stores the session note without displaying a running GOAL ACTIVE clock (R6 P3-3).
    controller.dispatchSlash!("/goal ship the parser fix");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal: ship the parser fix/), { timeout: 10_000 });
    expect(currentGoal()).toBeUndefined();
    controller.dispatchSlash!("/goal clear");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal: none/), { timeout: 10_000 });

    // Autonomous /goal run -> activeGoal active -> /goal pause -> paused -> /goal status reads paused -> /goal stop clears!
    const releaseTurn = provider.holdNextTurn();
    controller.dispatchSlash!("/goal run polish the widget --max-iterations 5");
    await vi.waitFor(() => expect(currentGoal()?.status).toBe("active"), { timeout: 10_000 });

    controller.dispatchSlash!("/goal pause");
    await vi.waitFor(() => expect(currentGoal()?.status).toBe("paused"), { timeout: 10_000 });
    expect(systemText(c.messages)).toContain("goal loop paused");
    expect(systemText(c.messages)).not.toMatch(/goal: pause/);

    const beforeStatus = c.messages.length;
    controller.dispatchSlash!("/goal status");
    await vi.waitFor(() => expect(systemText(c.messages.slice(beforeStatus))).toContain("goal loop paused"), { timeout: 10_000 });

    controller.dispatchSlash!("/goal stop");
    await vi.waitFor(() => expect(currentGoal()).toBeUndefined(), { timeout: 10_000 });
    releaseTurn();
  }, 60_000);
});
