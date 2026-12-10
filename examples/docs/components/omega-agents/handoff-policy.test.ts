import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { functionModel } from "@omega/core/testing";
import { main } from "./handoff-policy.ts";
import { inWorkspace } from "./quickstart-replay.ts";

test("handoff guidance survives three hops and the host gate refuses an instruction-ignoring write", async () => {
  await inWorkspace(async (root) => {
    const route = ["reviewer", "auditor", "finisher"];
    let hop = 0;
    const provider = functionModel({ respond(request) {
      if (request.agent.id !== "finisher") return { content: "Transfer", handoff: { toAgentId: route[hop++]!, reason: "Continue" } };
      const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      assert.match(system, /Agent: reviewer\nNever create restricted.txt/);
      if (!request.messages.some((message) => message.toolCallId === "bad")) return { toolCalls: [
        { id: "bad", name: "file_write", arguments: { path: "restricted.txt", content: "forbidden" } },
        { id: "good", name: "file_write", arguments: { path: "safe.txt", content: "reviewed report" } }
      ] };
      assert.match(JSON.stringify(request.messages.find((message) => message.toolCallId === "bad")), /rejected|denied/i);
      return "Wrote only safe.txt";
    } });
    const result = await main(root, provider);
    assert.equal(result.status, "completed");
    assert.equal(result.activeAgent, "finisher");
    assert.equal(await readFile(path.join(root, "safe.txt"), "utf8"), "reviewed report");
    assert.ok(!(await readdir(root)).includes("restricted.txt"));
  });
});
