// The scripted-and-echo page: echo answers with no key and no network; a scripted provider plays
// back turns, tool calls included, and records what the runtime sent it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EchoModelProvider, echoModel, runAgent, tool } from "@omega/core";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { main as echo } from "./echo.ts";
import { scriptedModel } from "@omega/core/testing";
import { main as scripted } from "./scripted.ts";
import { userRequest } from "./support-checks.ts";

test("echo: an agent with no model runs on echo and answers with the user's message", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await echo();
  assert.equal(result.content, "Echo: What is the capital of Portugal?");
  assert.equal(result.usage, undefined, "echo reports no usage");
  assert.equal(log.mock.callCount(), 1);
});

test("echo: echoModel() is the EchoModelProvider; a custom id keeps its declarations", () => {
  assert.ok(echoModel() instanceof EchoModelProvider);
  const standIn = echoModel("openai:gpt-4o-mini");
  assert.equal(standIn.id, "openai:gpt-4o-mini");
  assert.deepEqual([standIn.supports, standIn.billing, standIn.honorsMaxOutputTokens], [["text"], "free", true]);
  assert.equal(typeof standIn.stream, "undefined", "echo has no stream()");
});

test("echo: maxOutputTokens cuts the reply to that many tokens, four characters to a token", async () => {
  const reply = await echoModel().generate(userRequest("What is the capital of Portugal?", 3));
  assert.equal(reply.content, "Echo: What i");
  // A character is a code point, whatever its UTF-8 width: two tokens keep eight characters.
  const accented = await echoModel().generate(userRequest("ééééé", 2));
  assert.equal(accented.content, "Echo: éé");
  // A reply that fits is returned whole.
  const whole = await echoModel().generate(userRequest("hi", 3));
  assert.equal(whole.content, "Echo: hi");
});

test("echo: an image is refused before the call, because echo takes text only", async () => {
  await assert.rejects(
    runAgent({ name: "Viewer", instructions: "Describe it." }, [{ type: "image", mimeType: "image/png", data: "AAAA" }]),
    /Model provider echo does not support required modalities: image\./
  );
});

test("scripted: the scripted turns drive a tool call, and each request is recorded", async () => {
  assert.deepEqual(await scripted(), {
    answer: "27 + 15 = 42.",
    seen: ["call 1 saw: What is 27 + 15?", "call 2 saw: {\"sum\":42}"]
  });
});

test("scripted: a run that asks for more calls than scripted fails with the call number", async () => {
  const model = scriptedModel({ turns: [{ toolCalls: [{ id: "c1", name: "add", arguments: { a: 1, b: 2 } }] }] });
  await assert.rejects(
    runAgent({ name: "Math", instructions: "Use add.", model: model.id }, "1 + 2?", { providers: [model] }),
    /scriptedModel "scripted": script exhausted\. The run asked for model call 2, but only 1 turn\(s\) are scripted/
  );
});

test("scripted: each call gets its own message list, so a kept list shows what that call saw", async () => {
  const lists: ModelRequest["messages"][] = [];
  const lengths: number[] = [];
  const turns: ModelResponse[] = [{ content: "", toolCalls: [{ id: "c1", name: "noop", arguments: {} }] }, { content: "done" }];
  const provider: ModelProvider = {
    id: "recorder",
    supports: ["text"],
    async generate(request) {
      lists.push(request.messages);
      lengths.push(request.messages.length);
      return turns[lists.length - 1]!;
    }
  };
  const noop = tool({ name: "noop", description: "Does nothing.", execute: () => ({ ok: true }) });
  await runAgent({ name: "Probe", instructions: "Call noop.", model: provider.id, tools: [noop] }, "Go.", { providers: [provider] });
  assert.notEqual(lists[0], lists[1], "a new array for each call");
  assert.deepEqual(lengths, [2, 4], "what each call saw");
  assert.deepEqual(lists.map((list) => list.length), lengths, "no list grew after its call returned");
});
