import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./robots.ts";

test("robots.txt is honoured by default, per agent, and skipped only on request", async () => {
  assert.deepEqual(await main(), {
    byDefault: ['robots.txt disallows it for "*"'],
    named: { kept: 1, agent: "acme-indexer" },
    ignored: { kept: 1, requested: 1 },
    policy: {
      matchedAgent: "*",
      rules: [{ allow: false, path: "/private/" }],
      allowsRoadmap: false,
      crawlDelayMs: 2000
    }
  });
});
