import { expect, it } from "vitest";
import { exerciseControls } from "./shape-controls.js";
import type { StudioShapeCall } from "./shape-runs.js";

it("does not replace breakpoints by guessing a missing node from a stale entry graph", async () => {
  const entryNodes = ["input", "output"];
  // The run was admitted after a reload. Its extra node has not executed and is absent from the entry read.
  const savedNodes = new Set([...entryNodes, "shape-unknown-node"]);
  const replacements: string[][] = [];
  const call: StudioShapeCall = async (method, path, init) => {
    let body: unknown;
    let status = 200;
    if (path === "/studio/v1/entries/entry/graph") {
      body = { outputNodeId: "output", entryNodeIds: ["input"], nodes: entryNodes.map(id => ({ id })) };
    } else if (method === "POST" && path === "/studio/v1/runs") {
      body = { id: "paused" };
    } else if (method === "PUT" && path === "/studio/v1/runs/paused/breakpoints") {
      const { before } = init?.body as { before: string[] | string };
      if (!Array.isArray(before)) status = 400;
      else if (before.some(id => !savedNodes.has(id))) status = 422;
      else replacements.push(before);
    }
    return { body, status, text: "", headers: new Headers() };
  };
  await exerciseControls(call, { entryId: "entry", input: {} }, undefined);
  expect(replacements).toEqual([["output"], ["input"]]); // Only the intended success probes may replace breakpoints.
});
