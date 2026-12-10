import { expect, it } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type RuntimePendingToolTurn } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

it("refits the pre-cap tool result after approval resumes without treating the reminder as the original input", async () => {
  const agent: AgentSpec = {
    id: "review", name: "Review", model: "fixture", instructions: "Review and confirm.",
    tools: ["read_record", "confirm_review"], sandbox: { mode: "none" }
  };
  const input = { input: "Read the record, then confirm the review." };
  const record = "record detail ".repeat(2_000);
  const executed: string[] = [];
  const tools = new ToolRegistry().register({
    name: "read_record", description: "Read the record.", inputSchema: { type: "object", properties: {} },
    execute: () => { executed.push("read"); return record; }
  }).register({
    name: "confirm_review", description: "Confirm the review.", inputSchema: { type: "object", properties: {} },
    annotations: { approval: { mode: "always" } },
    execute: () => { executed.push("confirm"); return "review confirmed"; }
  });
  const runtime = (generate: ModelProvider["generate"], approve: boolean) => new OmegaRuntime({
    providers: new ProviderRegistry().register({ id: agent.model, supports: ["text"], generate }),
    tools, maxTurns: 6, streaming: "off",
    approveTool: () => {
      if (!approve) throw new Error("Waiting for review approval");
      return { approved: true };
    }
  });

  const replies: ModelResponse[] = [
    { content: "", toolCalls: [{ id: "read", name: "read_record", arguments: {} }] },
    { content: "First part of the review", raw: { stop_reason: "max_tokens" } },
    { content: "", toolCalls: [{ id: "confirm", name: "confirm_review", arguments: {} }] }
  ];
  let saved: RuntimePendingToolTurn | undefined;
  await expect(runtime(async () => {
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected dispatch before suspension");
    return reply;
  }, false).run(agent, input, {
    continueOnOutputTruncation: true,
    onToolApprovalPending: ({ index, messages }) => {
      saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
    }
  })).rejects.toThrow("Waiting for review approval");
  expect(executed).toEqual(["read"]);
  expect(saved?.index).toBe(2);
  const users = saved!.messages.filter(message => message.role === "user").map(message => message.content);
  expect(users).toEqual([input.input, expect.stringContaining("output limit")]);

  // The resumed route declares no window until it rejects the request. Only the pre-cap result is large enough to cut.
  const requests: ModelRequest[] = [];
  const resumed = runtime(async request => {
    requests.push({ ...request, messages: [...request.messages] });
    const tokens = Math.ceil(JSON.stringify(request.messages).length / 4);
    if (tokens > 2_048) throw new ModelProviderHttpError(`prompt is too long: ${tokens} tokens > 2048 maximum`, 400);
    return { content: "Review complete." };
  }, true);
  await expect(resumed.run(agent, input, { pendingToolTurn: saved!, continueOnOutputTruncation: true }))
    .resolves.toMatchObject({ content: "Review complete." });
  expect(requests).toHaveLength(2);
  const [refused, retry] = requests;
  const resultFor = (request: ModelRequest, id: string) => request.messages.find(message => message.role === "tool" && message.toolCallId === id)?.content;
  expect(resultFor(refused!, "read")).toContain(record);
  expect(resultFor(retry!, "read")).toContain("Result removed to fit the context window");
  expect(resultFor(retry!, "confirm")).toContain("review confirmed");
  expect(retry!.messages.filter(message => message.role === "user").map(message => message.content)).toEqual(users);
  expect(executed).toEqual(["read", "confirm"]);
});
