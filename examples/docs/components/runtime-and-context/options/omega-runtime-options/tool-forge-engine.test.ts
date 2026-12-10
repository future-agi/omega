// toolForgeEngine: with it, the model is offered forge_tool beside the agent's own tool (and
// improve_tool only when the forge can repair); without it, only the agent's tool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./tool-forge-engine.ts";

const REPLY = [replyExchange(MODELS.openai, { id: "01", text: "lookup and forge_tool." })];

test("the engine adds forge_tool to what the model is offered; with no self-heal, no improve_tool", async () => {
  const { requests } = await withReplay({ exchanges: REPLY }, main);
  assert.deepEqual(requests[0]!.view.tools, ["lookup", "forge_tool"]);
});

test("without the engine the model sees only the agent's tools", async () => {
  const lookup = tool({ name: "lookup", description: "Look up.", inputSchema: {}, execute: () => ({}) });
  const { requests } = await withReplay({ exchanges: REPLY }, () =>
    runAgent({ name: "Builder", instructions: "Use your tools.", model: "openai:gpt-4o-mini", tools: [lookup] }, "Hi")
  );
  assert.deepEqual(requests[0]!.view.tools, ["lookup"]);
});
