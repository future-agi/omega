import { describe, expect, it } from "vitest";
import * as steering from "./steer-delivery.js";
import type { SteerTarget } from "./steer-delivery.js";

const LANE_A: SteerTarget = { kind: "lane", taskId: "bg-1", source: "operator" };
const LANE_B: SteerTarget = { kind: "lane", taskId: "bg-2", source: "chat-agent" };

describe("steer-delivery — background lane target", () => {
  it("deliverLaneBoundary drains only the named lane's steers for that owner", () => {
    const reg = steering.createSteerRegistry();
    reg.register({ ownerId: 1, text: "check the tests too", target: LANE_A, nowMs: 1 });
    reg.register({ ownerId: 2, text: "other lane", target: LANE_B, nowMs: 2 });
    reg.register({ ownerId: 1, text: "wrong id, same owner", target: { kind: "lane", taskId: "bg-9", source: "operator" } });
    reg.register({ ownerId: 1, text: "turn steer", target: { kind: "turn" } });

    const delivered = reg.deliverLaneBoundary(1, "bg-1");
    expect(delivered.map((delivery) => delivery.steer.text)).toEqual(["check the tests too"]);
    expect(delivered[0]?.historyMessage.role).toBe("user");
    expect(delivered[0]?.historyMessage.content).toBe(steering.frameLaneSteer("bg-1", "check the tests too", "operator"));
    expect(delivered[0]?.receipt).toContain("bg-1");
    // a second drain is empty; the other owner's lane steer and the turn steer are untouched
    expect(reg.deliverLaneBoundary(1, "bg-1")).toEqual([]);
    expect(reg.deliverLaneBoundary(1, "bg-2")).toEqual([]);
    expect(reg.size()).toBe(3);
    expect(reg.deliverLaneBoundary(2, "bg-2").map((delivery) => delivery.steer.text)).toEqual(["other lane"]);
  });

  it("turn and member boundaries never drain a lane steer", () => {
    const reg = steering.createSteerRegistry();
    reg.register({ ownerId: 3, text: "lane only", target: LANE_A });
    expect(reg.deliverTurnBoundary(3)).toEqual([]);
    expect(reg.deliverMemberBoundary(3)).toEqual([]);
    expect(reg.size()).toBe(1);
    expect(reg.deliverLaneBoundary(3, "bg-1")).toHaveLength(1);
  });

  it("frameLaneSteer names the lane and the sender", () => {
    const fromOperator = steering.frameLaneSteer("bg-1", "  also update the README  ", "operator");
    expect(fromOperator).toContain("bg-1");
    expect(fromOperator).toMatch(/operator/i);
    expect(fromOperator.endsWith("also update the README")).toBe(true);

    const fromAgent = steering.frameLaneSteer("bg-2", "focus on the parser", "chat-agent");
    expect(fromAgent).toContain("bg-2");
    expect(fromAgent).toMatch(/main chat agent/i);
    // a model-issued steer is never framed as coming from the user
    expect(fromAgent).not.toMatch(/\bthe user\b/i);
    expect(fromAgent).not.toBe(fromOperator);
  });

  it("lane registered and delivered receipts name the task id", () => {
    const reachable = steering.formatSteerRegisteredReceipt(LANE_A, { boundaryReachable: true });
    expect(reachable).toContain("bg-1");
    expect(reachable).toMatch(/tool boundary/);
    const unreached = steering.formatSteerRegisteredReceipt(LANE_A, { boundaryReachable: false });
    expect(unreached).toContain("bg-1");
    expect(unreached).toContain("/continue-task bg-1");
    expect(steering.formatSteerRegisteredReceipt(LANE_A)).toContain("bg-1");

    const reg = steering.createSteerRegistry();
    const pending = reg.register({ ownerId: 1, text: "x", target: LANE_B });
    const delivered = steering.formatSteerDeliveredReceipt(pending);
    expect(delivered).toContain("bg-2");
    expect(delivered).toMatch(/delivered/);
  });
});
