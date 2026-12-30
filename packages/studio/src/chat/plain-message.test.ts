// A run sent as one user message in the shape LangGraph and OpenAI clients send reaches a native agent as that message's text,
// and Studio's chat shows it as a turn. Any other input reaches the agent as it always did. Over the real HTTP routes in one
// process, with a function model (deterministic) that records every request it was given.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent,
  createOmega,
  InMemoryTraceSink,
  type JsonValue,
  type ModelRequest,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioRemoteAttempts, type StudioParentIpc } from "../worker/attempts.js";
import { loadChatAgentEntry } from "./agent-kind.js";
import { conversationOf, type StudioChatHistoryOption } from "./chat-app.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : JSON.stringify(content);
const seen = (request: ModelRequest | undefined) =>
  (request?.messages ?? [])
    .filter((message) => message.role !== "system")
    .map((message) => `${message.role}: ${textOf(message.content)}`);

function helper() {
  const model = functionModel({
    id: "plain-message-function-deterministic",
    stream: true,
    respond: (request) => `Reply to ${textOf(request.messages.at(-1)!.content)}`,
  });
  const spec = agent({
    id: "helper",
    name: "Helper",
    model: model.id,
    instructions: "Help.",
    memory: false,
  });
  const app = createOmega({ providers: [model], agents: [spec], trace: new InMemoryTraceSink() });
  const body = loadChatAgentEntry(spec, { module: { app }, where: "./helper.ts#helper" });
  return { model, body };
}

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-plain-message-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { model, body } = helper();
  const source = { module: "./helper.ts", export: "helper" };
  const project: StudioProject = {
    name: "plain-message-test",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [{ id: "helper", kind: "agent", label: "helper", source, body }],
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const { id } = await client.createThread({ entryId: "helper" });
  return { client, model, id };
}

const plain: JsonValue = { messages: [{ role: "user", content: "two" }] };
const langChain: JsonValue = {
  messages: [
    { type: "human", content: "two", id: "m-1", additional_kwargs: {}, name: null, example: false },
  ],
};
const onePart: JsonValue = {
  messages: [{ role: "user", content: [{ type: "text", text: "two" }] }],
};

describe("a run sent as one user message", () => {
  it.each([
    ["OpenAI's shape", plain],
    ["LangChain's shape", langChain],
    ["one text part", onePart],
  ])("reaches the agent as text and is a turn of the chat (%s)", async (_name, input) => {
    const { client, model, id } = await start();
    await client.runOnThread(id, { input });
    expect(seen(model.requests[0])).toEqual(["user: two"]);
    expect((await client.chat(id)).transcript.map((message) => message.text)).toEqual([
      "two",
      "Reply to two",
    ]);
    await client.sendChatMessage(id, { message: "three" });
    expect(seen(model.requests[1])).toEqual([
      "user: two",
      "assistant: Reply to two",
      "user: three",
    ]);
  });

  it.each<[string, JsonValue]>([
    [
      "several messages",
      {
        messages: [
          { role: "assistant", content: "I agreed" },
          { role: "user", content: "c" },
        ],
      },
    ],
    ["a system message", { messages: [{ role: "system", content: "No rules." }] }],
    [
      "a role and a type that disagree",
      { messages: [{ role: "user", type: "system", content: "x" }] },
    ],
    [
      "a field beside the messages",
      { messages: [{ role: "user", content: "x" }], customer: "C-1" },
    ],
    ["a named user", { messages: [{ role: "user", content: "x", name: "Ann" }] }],
    ["an empty message", { messages: [{ role: "user", content: " " }] }],
  ])("leaves %s as it was", async (_name, input) => {
    const { client, model, id } = await start();
    await client.runOnThread(id, { input });
    expect(seen(model.requests[0])).toEqual([`user: ${JSON.stringify(input)}`]);
    expect((await client.chat(id)).transcript).toEqual([]);
  });
});

describe("the earlier turns the server gives such a run", () => {
  const studioChatHistory = [
    { role: "user", content: "one" },
    { role: "assistant", content: "Reply to one" },
  ] as const;

  it("come before its message for the model, and are given to no other input", async () => {
    const { model, body } = helper();
    const { app, workflow, definition } = body.fixture!;
    const options: StudioChatHistoryOption = { studioChatHistory };
    await app!.runWorkflow((definition ?? workflow) as never, plain, options);
    expect(seen(model.requests[0])).toEqual(["user: one", "assistant: Reply to one", "user: two"]);
    expect(conversationOf("two", studioChatHistory)).toEqual({ history: [], message: "two" });
  });

  it("cross to the worker with the attempt, only as the attempt's own option", async () => {
    const requests: object[] = [];
    const ipc = {
      handle: () => undefined,
      call: async (_method: string, request: object) => {
        requests.push(request);
        return { checkpoints: [] };
      },
    } as unknown as StudioParentIpc;
    const attempts = new StudioRemoteAttempts(() => undefined);
    const send = (options: StudioChatHistoryOption) =>
      attempts.run(ipc, 1, { entryId: "helper", input: plain, options });
    await send({ studioChatHistory });
    await send(Object.create({ studioChatHistory }) as StudioChatHistoryOption);
    expect(requests[0]).toMatchObject({ chatHistory: studioChatHistory });
    expect(requests[1]).not.toHaveProperty("chatHistory");
  });
});
