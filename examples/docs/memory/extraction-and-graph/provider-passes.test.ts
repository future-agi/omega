import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { main } from "./provider-passes.ts";

test("the passes run on a provider: one tool-free call per pass, a refused proposal is counted", async () => {
  const requests: ModelRequest[] = [];
  const replies = [
    JSON.stringify({ entities: [{ name: "twice daily" }, { name: "Zephyr Holdings" }] }),
    JSON.stringify({ types: [] }),
    JSON.stringify({ relations: [] })
  ];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return { content: replies[requests.length - 1] ?? "{}" };
    }
  };
  const stats = await main(provider);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.tools.length === 0));
  assert.equal(stats.modelRejectedUngrounded, 1, "Zephyr Holdings is not in the text");
  assert.deepEqual(stats.passFallbacks, []);
});
