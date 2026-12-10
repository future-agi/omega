import { describe, expect, it, vi } from "vitest";
import {
  createChatCommandMemberToolBridge,
  type ChatCommandMemberToolBridge,
  type ChatCommandMemberToolTurnInput,
} from "./member-tool-bridge.js";
import type { ChatTaskPlan } from "../chat/task-tree-tool.js";

const PLAN: ChatTaskPlan = {
  mode: "tree", rationale: "Inspect first", nodes: [{
    id: "inspect", title: "Inspect fixture", objective: "Read the fixture", role: "researcher",
    lane: "researcher", dependsOn: [], successCriteria: ["Read"], expectedEvidence: ["Summary"],
  }],
};
const PLAN_TEXT = "\n  plan: 1 step\n    inspect  researcher  Inspect fixture\n";
type PlanInput = Pick<ChatCommandMemberToolTurnInput, "io" | "json"> &
  Partial<Pick<ChatCommandMemberToolTurnInput, "activity" | "controller">>;

function bindPlan(bridge: ChatCommandMemberToolBridge, input: PlanInput): () => void {
  // RC1 has no predispatch binding. Reproduce that unbound dispatch on RC1 so the red is missing
  // printed output, not a missing export/import or a call to an undefined method.
  const compatible = bridge as ChatCommandMemberToolBridge & {
    readonly bindTaskTreePlan?: (input: PlanInput) => () => void;
  };
  return compatible.bindTaskTreePlan?.(input) ?? (() => {});
}

function fixture() {
  const chunks: string[] = [];
  const activity = { start: vi.fn(), stop: vi.fn(), set: vi.fn(), refresh: vi.fn() };
  const controller = new AbortController();
  const input = {
    io: { stdout: { write: (text: string) => (chunks.push(text), true) } },
    activity, controller, json: false, verboseTools: false,
  };
  return { chunks, activity, controller, input };
}

async function dispatch<T>(bridge: ChatCommandMemberToolBridge, input: PlanInput, run: () => T | Promise<T>): Promise<T> {
  const restore = bindPlan(bridge, input);
  try {
    return await run();
  } finally {
    restore();
  }
}

describe("member bridge scoped task-tree plan binding", () => {
  it("prints synchronously before a direct dispatch continues and then unbinds", async () => {
    const bridge = createChatCommandMemberToolBridge();
    const direct = fixture();
    const result = await dispatch(bridge, { io: direct.input.io, json: false }, async () => {
      bridge.onTaskTreePlan(PLAN);
      expect(direct.chunks).toEqual([PLAN_TEXT]);
      await Promise.resolve();
      return "continued";
    });
    expect(result).toBe("continued");
    bridge.onTaskTreePlan(PLAN);
    expect(direct.chunks).toEqual([PLAN_TEXT]);
  });

  for (const quiet of ["json", "already aborted", "aborted during dispatch"] as const) {
    it(`prints nothing when ${quiet}`, async () => {
      const bridge = createChatCommandMemberToolBridge();
      const direct = fixture();
      if (quiet === "already aborted") direct.controller.abort();
      await dispatch(bridge, { ...direct.input, json: quiet === "json" }, () => {
        if (quiet === "aborted during dispatch") direct.controller.abort();
        bridge.onTaskTreePlan(PLAN);
      });
      expect(direct.chunks).toEqual([]);
      expect(direct.activity.stop).not.toHaveBeenCalled();
      expect(direct.activity.set).not.toHaveBeenCalled();
    });
  }

  it("does not print a single-path or empty plan", async () => {
    const bridge = createChatCommandMemberToolBridge();
    const direct = fixture();
    await dispatch(bridge, direct.input, () => {
      bridge.onTaskTreePlan({ mode: "single", rationale: "One answer" });
      bridge.onTaskTreePlan({ mode: "tree", rationale: "No nodes", nodes: [] });
    });
    expect(direct.chunks).toEqual([]);
    expect(direct.activity.stop).not.toHaveBeenCalled();
    expect(direct.activity.set).not.toHaveBeenCalled();
  });

  for (const throws of [false, true]) {
    it(`restores a model turn's sink after ${throws ? "throwing" : "successful"} dispatch`, async () => {
      const bridge = createChatCommandMemberToolBridge();
      const model = fixture();
      const direct = fixture();
      const turn = bridge.beginTurn(model.input);
      const failure = new Error("dispatch failed");
      try {
        const work = dispatch(bridge, { io: direct.input.io, json: false }, () => {
          bridge.onTaskTreePlan(PLAN);
          if (throws) throw failure;
          return "done";
        });
        if (throws) await expect(work).rejects.toBe(failure);
        else await expect(work).resolves.toBe("done");
        expect(direct.chunks).toEqual([PLAN_TEXT]);
        expect(model.chunks).toEqual([]);
        bridge.onTaskTreePlan(PLAN);
        expect(model.chunks).toEqual([PLAN_TEXT]);
        expect(model.activity.stop).toHaveBeenCalledTimes(1);
        expect(model.activity.set).toHaveBeenCalledWith({
          phase: "tool", toolName: "run_task_tree", detail: "dispatching the plan",
        });
        expect(turn.additionalToolResults).toEqual([]);
      } finally {
        turn.stop();
      }
      bridge.onTaskTreePlan(PLAN);
      expect(model.chunks).toEqual([PLAN_TEXT]);
      expect(direct.chunks).toEqual([PLAN_TEXT]);
    });
  }

  it("a later model turn owns its own sink and retains its abort guard", async () => {
    const bridge = createChatCommandMemberToolBridge();
    const direct = fixture();
    await dispatch(bridge, { io: direct.input.io, json: false }, () => bridge.onTaskTreePlan(PLAN));
    const model = fixture();
    const turn = bridge.beginTurn(model.input);
    try {
      bridge.onTaskTreePlan(PLAN);
      model.controller.abort();
      bridge.onTaskTreePlan(PLAN);
      expect(model.chunks).toEqual([PLAN_TEXT]);
      expect(model.activity.stop).toHaveBeenCalledTimes(1);
      expect(model.activity.set).toHaveBeenCalledTimes(1);
      expect(turn.additionalToolResults).toEqual([]);
    } finally {
      turn.stop();
    }
    bridge.onTaskTreePlan(PLAN);
    expect(direct.chunks).toEqual([PLAN_TEXT]);
    expect(model.chunks).toEqual([PLAN_TEXT]);
  });

  it("a JSON model turn still suppresses the plan and activity updates", () => {
    const bridge = createChatCommandMemberToolBridge();
    const model = fixture();
    const turn = bridge.beginTurn({ ...model.input, json: true });
    try {
      bridge.onTaskTreePlan(PLAN);
      expect(model.chunks).toEqual([]);
      expect(model.activity.stop).not.toHaveBeenCalled();
      expect(model.activity.set).not.toHaveBeenCalled();
    } finally {
      turn.stop();
    }
  });
});
