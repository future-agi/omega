// The routing tool picks one team per ticket; its branch edge runs, and the fallback takes the rest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega } from "@omega/core";
import { main, router } from "./routing.ts";

test("each ticket reaches exactly one team", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = await main();
  assert.deepEqual(ran, [
    "I was charged twice. -> billing",
    "The app shows an error. -> tech",
    "Do you ship to Oslo? -> general"
  ]);
  assert.equal(log.mock.calls.length, 3);
});

test("the route step's output is what the branch conditions test", async () => {
  const run = await createOmega().runWorkflow(router, { text: "Please send the invoice." });
  const route = run.steps.find((step) => step.nodeId === "route")!;
  assert.deepEqual((route.output as { content: unknown }).content, { route: "billing" });
  assert.equal(run.status, "succeeded");
});
