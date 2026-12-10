import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import * as todoFeed from "./todo-feed.js";
import type { TodoModel } from "./todo-feed.js";

type Lane = { id: string; status: string; origin?: { source: string; rootTask: string; node: { id: string } } };
const fromReceipt = (todoFeed as unknown as { todoModelFromLiveTaskTree?: (receipt: JsonObject | undefined, lanes: readonly Lane[]) => TodoModel | undefined }).todoModelFromLiveTaskTree;
function receipt(): JsonObject {
  return {
    ok: true, protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task: "fixture project",
    nodes: ["inspect", "integrate"].map(id => ({ id, title: id, objective: id, role: "researcher", lane: "researcher", dependsOn: id === "inspect" ? [] : ["inspect"], successCriteria: [], expectedEvidence: [] })),
    started: [{ nodeId: "inspect", taskId: "bg-1", status: "running" }], failed: [], deferred: [{ id: "integrate", reason: "waiting_on_dependencies" }],
  };
}

describe("G3 CT-06 live task-tree receipts", () => {
  it.each([["running", "running", 0], ["done", "done", 1], ["failed", "failed", 0], ["cancelled", "cancelled", 0]] as const)("CT-06: a %s background receipt updates the live checklist", (status, state, doneCount) => {
    expect(fromReceipt).toBeTypeOf("function");
    if (fromReceipt === undefined) return;
    const model = fromReceipt(receipt(), [{ id: "bg-1", status }]);
    expect(model).toMatchObject({ source: "live", totalCount: 2, doneCount });
    expect(model?.steps.map(step => step.state)).toEqual([state, "pending"]);
  });
  it("CT-06: absent receipts never fabricate a checklist", () => {
    expect(fromReceipt).toBeTypeOf("function");
    expect(fromReceipt?.(undefined, [])).toBeUndefined();
  });
  it("CT-06: a matching node from a different root cannot complete this tree", () => {
    expect(fromReceipt).toBeTypeOf("function");
    const model = fromReceipt?.(receipt(), [{ id: "other", status: "done", origin: { source: "dispatch_task_tree", rootTask: "different project", node: { id: "inspect" } } }]);
    expect(model?.steps.map(step => step.state)).toEqual(["stale", "pending"]);
  });
});


describe("G3 CT-06 live dispatch identity", () => {
  it("CT-06: repeated task text cannot inherit an older tree's completed nodes", () => {
    const createReader = (todoFeed as unknown as { createLiveTaskTreeTodoReader?: (latest: () => { id: string; receipt: JsonObject }, roster: () => readonly Lane[]) => () => TodoModel | undefined }).createLiveTaskTreeTodoReader;
    expect(createReader).toBeTypeOf("function");
    if (createReader === undefined) return;
    const origin = (id: string) => ({ source: "dispatch_task_tree", rootTask: "fixture project", node: { id } });
    let lanes: Lane[] = [{ id: "older", status: "done", origin: origin("integrate") }, { id: "bg-1", status: "running", origin: origin("inspect") }];
    const record = { id: "dispatch-current", receipt: receipt() };
    const read = createReader(() => record, () => lanes);
    expect(read()?.steps.map(step => step.state)).toEqual(["running", "pending"]);
    lanes = [...lanes, { id: "bg-2", status: "running", origin: origin("integrate") }];
    expect(read()?.steps.map(step => step.state)).toEqual(["running", "running"]);
    lanes = lanes.map(lane => ({ ...lane, status: "done" }));
    expect(read()?.doneCount).toBe(2);
  });
});
