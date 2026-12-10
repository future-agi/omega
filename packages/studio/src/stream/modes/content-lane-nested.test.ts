// The content lane keys a token by its run, namespace and turn: a forwarded token (an agent-as-tool child's, a team
// member's) arrives with the parent's run id and the child's turn, so it must not take the parent's own text.
import { describe, expect, it } from "vitest";
import type { OmegaRuntime } from "@omega/core";
import { takeStudioContent, tapStudioContentLane } from "./content-lane.js";

const piece = (content: string) => ({ kind: "model.stream.delta", content }) as never;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("content lane keys", () => {
  it("a parent turn and a forwarded child turn with the same run id and turn keep their own text", async () => {
    type Handler = (event: never, context: never) => Promise<void>;
    // The stand-in runtime hands back the callback it was given: the lane's wrapper.
    const runtime = { run: async (_agent: unknown, _input: unknown, options: { onModelStreamEvent: Handler }) => options.onModelStreamEvent };
    tapStudioContentLane(runtime as unknown as OmegaRuntime);
    const taken: Record<string, string | undefined> = {};
    const inner = (name: string, ns: string[] | undefined, wait: boolean) => async (_event: unknown, context: { runId: string; turn: number }) => {
      if (wait) await tick();
      taken[name] = takeStudioContent(context.runId, context.turn, ns);
    };
    // Each call below is one run through the real wrapper, over the one lane.
    const wrap = async (name: string, ns: string[] | undefined, text: string, wait: boolean) => {
      const handler = await runtime.run({}, {}, { onModelStreamEvent: inner(name, ns, wait) as never }) as unknown as Handler;
      return handler(piece(text), { runId: "r", turn: 0, model: "m", ...(ns === undefined ? {} : { ns }) } as never);
    };
    const parent = wrap("parent", undefined, "parent text", true);
    const childA = wrap("childA", ["tool:a"], "child a", false);
    const childB = wrap("childB", ["tool:b"], "child b", false);
    await Promise.all([parent, childA, childB]);
    expect(taken).toEqual({ parent: "parent text", childA: "child a", childB: "child b" });
  });
});
