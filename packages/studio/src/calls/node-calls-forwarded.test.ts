// A node's streaming text on a read of its calls is its own model's: a forwarded child's text is not part of it.
import { expect, it } from "vitest";
import { foldNodeCalls } from "./node-calls.js";

const delta = (seq: number, text: string, ns?: string[]) => ({
  seq, event: { kind: "studio.model.delta", nodeId: "agent", timestamp: "2026-01-01T00:00:00.000Z", metadata: { modelDelta: { model: "m", turn: 0, text, ...(ns === undefined ? {} : { ns }) } } }
}) as never;

it("keeps a forwarded child's text out of the node's own streaming text", () => {
  const { streaming } = foldNodeCalls([delta(1, "own "), delta(2, "child", ["tool:c1"]), delta(3, "member", ["outer", "member:m1"]), delta(4, "text")], "agent", []);
  expect(streaming).toEqual({ model: "m", turn: 0, text: "own text" });
});
