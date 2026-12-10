// shareState channel names that name an object's own plumbing (`__proto__`, `constructor`, `prototype`) are not channels:
// validation refuses them and the step's seed and update never assign through them.
import { describe, expect, it } from "vitest";
import type { JsonObject } from "./types.js";
import { seedSharedChannels, sharedStateKeys, sharedStateUpdate } from "./workflow-subgraph-state.js";
import { validateAgentWorkflow } from "./workflow-validation.js";
import type { AgentWorkflow } from "./workflow.js";

const UNSAFE = ["__proto__", "constructor", "prototype"];
const channelsWith = (name: string) => JSON.parse(`{"${name}":{"reducer":"last","default":"d"},"ok":{"reducer":"last","default":"d"}}`) as JsonObject;
const workflowWith = (name: string): AgentWorkflow => ({
  id: "w", name: "W", entryNodeIds: ["in"], outputNodeId: "out", state: { channels: channelsWith(name) },
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "e", source: "in", target: "out" }]
}) as unknown as AgentWorkflow;

describe("shareState channel names", () => {
  for (const name of UNSAFE) {
    it(`validation refuses "${name}" as a shared channel`, () => {
      const parent = {
        ...workflowWith(name), nodes: [{ id: "in", kind: "input" }, { id: "sub", kind: "workflow", config: { workflow: workflowWith(name), shareState: [name] } }, { id: "out", kind: "output" }],
        edges: [{ id: "a", source: "in", target: "sub" }, { id: "b", source: "sub", target: "out" }]
      } as unknown as AgentWorkflow;
      const errors = validateAgentWorkflow(parent).filter((issue) => issue.severity === "error").map((issue) => issue.message).join("\n");
      expect(errors).toContain("shareState");
    });

    it(`the step skips "${name}" when it reads its shared channels`, () => {
      const node = { config: { shareState: [name, "ok"] } } as unknown as Parameters<typeof sharedStateKeys>[0];
      expect(sharedStateKeys(node)).toEqual(["ok"]);
    });

    it(`the seed and the update never assign through "${name}"`, () => {
      const child = workflowWith(name);
      const state = JSON.parse(`{"${name}":{"x":1},"ok":"v"}`) as JsonObject;
      const seeded = seedSharedChannels(child, [name, "ok"], state);
      const channels = (seeded as unknown as { state: { channels: object } }).state.channels;
      expect(Object.getPrototypeOf(channels)).toBe(Object.prototype);
      const update = sharedStateUpdate(child, [name, "ok"], undefined, state);
      expect(Object.getPrototypeOf(update)).toBe(Object.prototype);
      expect(Object.keys(update)).toEqual(["ok"]);
      expect(({} as Record<string, unknown>).x).toBeUndefined();
    });
  }
});
