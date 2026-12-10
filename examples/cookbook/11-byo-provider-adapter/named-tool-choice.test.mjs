import assert from "node:assert/strict";
import { test } from "node:test";
import * as cookbook from "./index.mjs";

test("the in-house adapter rejects named tool choice before fetch", async () => {
  let calls = 0;
  const provider = cookbook.createInHouseProvider({
    baseUrl: "https://model.invalid", apiKey: "unused",
    fetch: async () => { calls += 1; return Response.json({ output: { text: "done" } }); }
  });
  await assert.rejects(provider.generate({
    agent: { id: "named", name: "Named", instructions: "Look up a record.", model: provider.id },
    messages: [{ role: "user", content: "Look up a record." }],
    modalities: ["text"],
    tools: [{ name: "lookup", description: "Look up a record.", inputSchema: { type: "object" } }],
    toolChoice: { type: "tool", name: "lookup" }
  }), /does not support named toolChoice/);
  assert.equal(calls, 0);
});
