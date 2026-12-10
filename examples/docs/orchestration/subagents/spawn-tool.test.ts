// subagent_spawn asks for approval on every call (it is high risk); the handler runs the profile call
// and refuses the inline command, which never starts. The model reads the reviewer's verdict.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./spawn-tool.ts";
import { RECORDED } from "./spawn-tool-output.ts";

test("the profile call runs; the inline command is refused before it starts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  const [first, second] = result.toolResults;
  assert.equal((first!.content as { status: string }).status, "succeeded");
  assert.match(JSON.stringify(first!.content), /VERDICT approved/);
  assert.deepEqual(second!.content, { approval: "rejected", reason: "Only the reviewer profile may run." });
  assert.deepEqual(requests[0]!.view.tools, ["subagent_spawn"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "subagent_spawn: succeeded",
    "subagent_spawn: rejected, Only the reviewer profile may run.",
    "answer: The reviewer approved the rename."
  ]);
});

test("without an approval handler every spawn is refused", async () => {
  const { createShellSubagentProfile, createSubagentSpawnTool, runAgent } = await import("@omega/core");
  const { replyExchange } = await import("@omega/core/testing");
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", { id: "a", toolCalls: [{ id: "c1", name: "subagent_spawn", arguments: { profileId: "r", task: "t" } }] }),
    replyExchange("openai:gpt-4o-mini", { id: "b", text: "I could not run it." })
  ];
  const { result } = await withReplay({ exchanges }, () => runAgent(
    {
      name: "Lead",
      instructions: "x",
      model: "openai:gpt-4o-mini",
      tools: [createSubagentSpawnTool({ profiles: [createShellSubagentProfile({ id: "r", name: "r", command: "true" })] })],
      sandbox: { mode: "local", inheritEnv: false }
    },
    "go"
  ));
  assert.match(JSON.stringify(result.toolResults[0]!.content), /no approval handler is configured/);
});
