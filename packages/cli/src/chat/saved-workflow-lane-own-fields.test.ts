import { describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { workflowAgentIds } from "./saved-workflow-lane.js";

function withPolluted<T>(key: string, value: unknown, run: () => T): T {
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
  try {
    return run();
  } finally {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
}

const workflow = (configs: ReadonlyArray<Record<string, unknown> | undefined>): Pick<AgentWorkflow, "nodes"> => ({
  nodes: configs.map((config, index) => ({ id: `step-${index}`, kind: "agent", ...(config !== undefined ? { config } : {}) }))
} as unknown as Pick<AgentWorkflow, "nodes">);

describe("workflowAgentIds own fields", () => {
  it("ignores an agentId inherited from Object.prototype", () => {
    const ids = withPolluted("agentId", "intruder", () => workflowAgentIds(workflow([{}, { agentId: "chat" }])));
    expect(ids).toEqual(["chat"]);
  });

  it("ignores an agent inherited from Object.prototype", () => {
    const ids = withPolluted("agent", "intruder", () => workflowAgentIds(workflow([{}, { agent: "chat" }])));
    expect(ids).toEqual(["chat"]);
  });

  it("still reads own agentId and agent fields", () => {
    expect(workflowAgentIds(workflow([{ agentId: " a " }, { agent: "b" }, undefined, { agentId: "a", agent: "c" }]))).toEqual(["a", "b", "c"]);
  });
});
