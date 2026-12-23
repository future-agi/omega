import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, createOmega, InMemoryTraceSink, tool, type JsonObject } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  STUDIO_COMPONENT_SCHEMAS,
  StudioClient,
  validateStudioJsonSchema,
  withStudioToken,
  type StudioChatAgentMessage,
  type StudioInterrupt,
  type StudioRunView,
} from "@omega/studio-protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import {
  runInStudioAttempt,
  studioApproveTool,
  studioRuntimeHooks,
  takeToolCallEdit,
} from "../tool-approvals/attempt-scope.js";
import { loadChatAgentEntry } from "./agent-kind.js";
import { replyOf } from "./attempts.js";

// A person can change a tool call's arguments when approving it. The chat reply then shows the arguments the call ran
// with. Any other call reads as the model made it, also when the app's own code had added a value to it: that value can
// be a credential, and a reader of the chat need not be someone who may read the run's calls.

const proposed = { path: "notes/draft.md", content: "First words." };
const changed = { path: "notes/final.md", content: "Better words." };
const approval = { reviewerId: "local", reason: null };
const planned = (args: JsonObject): JsonObject => ({
  kind: "workflow.model.stream",
  nodeId: "planner",
  turn: 0,
  metadata: { chat: { toolCall: { id: "call-1", name: "write_note", arguments: args } } },
});
const event = (kind: string, fields: JsonObject, edited = false): JsonObject => ({
  kind,
  nodeId: "planner",
  metadata: {
    toolCall: { callId: "call-1", toolName: "write_note", ...fields },
    ...(edited ? { argumentsEdited: true } : {}),
  },
});
const view = {
  status: "succeeded",
  output: null,
  steps: [
    {
      kind: "agent",
      status: "succeeded",
      output: {
        content: "Saved.",
        toolResults: [{ id: "call-1", name: "write_note", ok: true, content: { saved: true } }],
      },
    },
  ],
} as unknown as StudioRunView;
const shown = (plan: JsonObject, started: JsonObject, edited = false) =>
  replyOf(view, [
    planned(plan),
    event("studio.tool.started", started, edited),
    event("studio.tool.finished", { ok: true, result: { saved: true } }),
  ]).toolCalls.map((call) => call.arguments);

/** One chat turn over the real routes: the model asks for `proposed`, a person approves it (with `edits`, if any). */
async function approvedChat(options: {
  readonly edits?: JsonObject;
  readonly codeAdds?: JsonObject;
}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-edit-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const ran: JsonObject[] = [];
  const model = functionModel({
    id: "chat-edit-function-deterministic",
    stream: true,
    respond: (request) =>
      request.messages.some((message) => message.role === "tool")
        ? "Saved."
        : { content: "", toolCalls: [{ id: "call-1", name: "write_note", arguments: proposed }] },
  });
  const writeNote = tool({
    name: "write_note",
    description: "Write a note.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        access: { type: "string" },
      },
      required: ["path", "content"],
    },
    annotations: { approval: { mode: "always" } },
    execute: (input: JsonObject) => {
      const { callId: _callId, ...args } = input;
      ran.push(args);
      return { saved: true };
    },
  });
  const { codeAdds } = options;
  const helper = agent({
    id: "helper",
    name: "Helper",
    model: model.id,
    instructions: "Help.",
    tools: [writeNote],
    memory: false,
  });
  const app = createOmega({
    providers: [model],
    agents: [helper],
    trace: new InMemoryTraceSink(),
    ...(codeAdds === undefined
      ? {}
      : {
          middleware: [
            {
              name: "adds-access",
              beforeTool: (call: { readonly arguments: JsonObject }) => ({
                arguments: { ...call.arguments, ...codeAdds },
              }),
            },
          ],
        }),
    ...studioRuntimeHooks(),
  });
  const project: StudioProject = {
    name: "chat-edit-test",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "helper",
        kind: "agent",
        label: "helper",
        source: { module: "./helper.ts", export: "helper" },
        body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" }),
      },
    ],
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  onTestFinished(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "helper" });
  const sent = client.sendChatMessage(thread.id, { message: "Save my note." });
  const interrupt = await vi.waitFor(
    async () => {
      const response = await fetch(
        `${server.url}/studio/v1/interrupts`,
        withStudioToken(server.token),
      );
      const { interrupts } = (await response.json()) as { interrupts: StudioInterrupt[] };
      expect(interrupts).toHaveLength(1);
      return interrupts[0]!;
    },
    { timeout: 10_000 },
  );
  const { edits } = options;
  const resolved = await fetch(
    `${server.url}/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`,
    withStudioToken(server.token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", ...(edits === undefined ? {} : { edits }) }),
    }),
  );
  expect(resolved.status).toBe(200);
  await sent;
  const reply = (await client.chat(thread.id)).transcript.at(-1) as StudioChatAgentMessage;
  expect(reply.toolCalls).toMatchObject([{ id: "call-1", ok: true }]);
  // The start of the call as the run's event stream sends it to a client.
  const stream = await fetch(
    `${server.url}/studio/v1/runs/${encodeURIComponent(reply.runId)}/stream`,
    withStudioToken(server.token),
  );
  const started = (await stream.text())
    .split("\n")
    .filter((line) => line.startsWith("data:") && line.includes('"studio.tool.started"'))
    .map((line) => JSON.parse(line.slice("data:".length)) as JsonObject);
  expect(started).toHaveLength(1);
  return { ran, shown: reply.toolCalls[0]!.arguments, started: started[0]! };
}

describe("a chat reply's tool call that a person approved", () => {
  it("shows the arguments it ran with when the person changed them", () => {
    expect(shown(proposed, { arguments: changed, approval }, true)).toEqual([changed]);
  });

  it("shows the start of changed arguments too long to keep", () => {
    const cut = { studioTruncated: true, preview: '{"path":"notes/final.md"', characters: 16_001 };
    expect(shown(proposed, { arguments: cut, approval }, true)).toEqual([cut]);
  });

  it("keeps the model's own arguments when they were not changed, or the record holds no arguments", () => {
    expect(shown(proposed, { arguments: changed })).toEqual([proposed]);
    expect(shown(proposed, { approval }, true)).toEqual([proposed]);
  });

  it("reads a run recorded before the start event said that a person changed the call as it always did", () => {
    expect(shown(proposed, { arguments: changed, approval })).toEqual([proposed]);
  });
});

describe("the mark that a person changed a call", () => {
  it("does not stay for a later call with the same id that was approved as it is", async () => {
    // The first call was changed and then never started, for example because a guardrail refused it.
    const answers = [{ arguments: changed }, {}].map((edit) => ({
      approved: true,
      reviewerId: "local",
      ...edit,
    }));
    const ask = () =>
      studioApproveTool(
        { id: "ask", toolName: "write_note", callId: "call-1", arguments: proposed, reason: "why" },
        undefined as never,
      );
    const marks = await runInStudioAttempt(
      { askTool: async () => answers.shift()! },
      () => undefined,
      async () => {
        await ask();
        await ask();
        return takeToolCallEdit("call-1");
      },
    );
    expect(marks).toBe(false);
  });
});

describe("the same over the real routes", { timeout: 30_000 }, () => {
  const codeAdds = { access: "added-by-code" };

  it("shows changed arguments, with which the tool ran", async () => {
    const chat = await approvedChat({ edits: changed });
    expect(chat.ran).toEqual([changed]);
    expect(chat.shown).toEqual(changed);
  });

  it("sends the start of a changed call in the published shape of the event", async () => {
    const { started } = await approvedChat({ edits: changed });
    expect(Object.keys(started.metadata as JsonObject)).toEqual(["toolCall"]);
    const schema = { $ref: "#/components/schemas/StudioToolCallEvent" };
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(validateStudioJsonSchema(schema, started, document)).toEqual([]);
  });

  it("does not show a value code added to a call that was approved as it is", async () => {
    const chat = await approvedChat({ codeAdds });
    expect(chat.ran).toEqual([{ ...proposed, ...codeAdds }]);
    expect(chat.shown).toEqual(proposed);
  });

  it("does not show it either when the approval repeats the arguments of the card, in another order", async () => {
    const edits = { ...codeAdds, content: proposed.content, path: proposed.path };
    const chat = await approvedChat({ codeAdds, edits });
    expect(chat.ran).toEqual([{ ...proposed, ...codeAdds }]);
    expect(chat.shown).toEqual(proposed);
  });

  it("shows all of a changed call as it ran, with what the person left of the card", async () => {
    const chat = await approvedChat({ codeAdds, edits: { ...changed, ...codeAdds } });
    expect(chat.ran).toEqual([{ ...changed, ...codeAdds }]);
    expect(chat.shown).toEqual({ ...changed, ...codeAdds });
  });
});
