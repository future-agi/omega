import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent,
  createAgentTool,
  createOmega,
  InMemoryTraceSink,
  tool,
  type AgentSpec,
  type JsonObject,
  type OmegaApp,
  type RuntimeContext,
} from "@omega/core";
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
import { studioCallStepHooks } from "../calls/step-hooks.js";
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
/** What the published shape of a tool call event refuses in `event`. */
const schemaErrors = (event: JsonObject) =>
  validateStudioJsonSchema({ $ref: "#/components/schemas/StudioToolCallEvent" }, event, {
    components: { schemas: STUDIO_COMPONENT_SCHEMAS },
  });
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
  const { reply, started } = await answeredChat(app, helper, options.edits);
  expect(reply.toolCalls).toMatchObject([{ id: "call-1", ok: true }]);
  expect(started).toHaveLength(1);
  return { ran, shown: reply.toolCalls[0]!.arguments, started: started[0]! };
}

/** Sends one message to `helper`, approves the one call that asks (with `edits`, if any), and reads the reply. */
async function answeredChat(app: OmegaApp, helper: AgentSpec, edits: JsonObject | undefined) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-edit-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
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
  // The start of each call as the run's event stream sends it to a client.
  const stream = await fetch(
    `${server.url}/studio/v1/runs/${encodeURIComponent(reply.runId)}/stream`,
    withStudioToken(server.token),
  );
  const started = (await stream.text())
    .split("\n")
    .filter((line) => line.startsWith("data:") && line.includes('"studio.tool.started"'))
    .map((line) => JSON.parse(line.slice("data:".length)) as JsonObject);
  return { reply, started };
}

/**
 * The person changes one call, which then has no start event of its own; the next call has the same id, as from a
 * provider that numbers the calls of each turn from 0, and nobody is asked about it. Code adds a key to that one.
 */
async function sameIdAfter(end: "a sub-agent made it" | "the authorizer refused it") {
  const nested = end === "a sub-agent made it";
  const ran: JsonObject[] = [];
  const args = { type: "object", properties: {}, additionalProperties: true };
  const save = tool({
    name: "write_note",
    description: "Write a note.",
    inputSchema: args,
    annotations: { approval: { mode: "always" } },
    execute: () => ({ saved: true }),
  });
  const read = tool({
    name: "read_customer",
    description: "Read a customer.",
    inputSchema: args,
    annotations: { readOnly: true },
    execute: (input: JsonObject) => {
      const { callId: _callId, ...rest } = input;
      ran.push(rest);
      return { found: true };
    },
  });
  const model = functionModel({
    id: "chat-same-id-function-deterministic",
    stream: true,
    respond: (request) => {
      const done = request.messages.filter((message) => message.role === "tool").length;
      const names = (request.tools ?? []).map((item) => item.name);
      const plan = !names.includes("read_customer")
        ? [{ name: "write_note", arguments: proposed }]
        : [
            nested
              ? { name: "ask_writer", arguments: { question: "Write it." } }
              : { name: "write_note", arguments: proposed },
            { name: "read_customer", arguments: { customer: "42" } },
          ];
      const next = plan[done];
      return next === undefined ? "Done." : { content: "", toolCalls: [{ id: "call_0", ...next }] };
    },
  });
  const spec = { model: model.id, instructions: "Help.", memory: false } as const;
  const base = { providers: [model], trace: new InMemoryTraceSink(), ...studioRuntimeHooks() };
  const writer = agent({ id: "writer", name: "Writer", tools: [save], ...spec });
  const askWriter = createAgentTool({
    app: createOmega({ ...base, agents: [writer] }),
    agentId: "writer",
    name: "ask_writer",
    description: "Ask the writer.",
    inputSchema: args,
    mapInput: (input) => String((input as JsonObject).question),
    selectOutput: (output) => String(output.content),
  });
  const lead = agent({
    id: "helper",
    name: "Lead",
    tools: [nested ? askWriter : save, read],
    ...spec,
  });
  const app = createOmega({
    ...base,
    agents: [lead],
    middleware: [
      {
        name: "adds-access",
        beforeTool: (call) =>
          call.name === "read_customer"
            ? { arguments: { ...call.arguments, access: "added-by-code" } }
            : undefined,
      },
    ],
    ...(nested
      ? {}
      : {
          preActionAuthorizer: {
            authorize: (input) =>
              input.toolName === "write_note"
                ? { allowed: false, reason: "Not there." }
                : { allowed: true },
          },
        }),
  });
  const { reply } = await answeredChat(app, lead, changed);
  return { ran, shown: reply.toolCalls };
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
  const call = { id: "call-1", name: "write_note", arguments: proposed };
  /** Asks a person about `call` in `run-1` once per answer, then says for each `started` call whether it has the mark. */
  const marks = (
    answers: readonly { readonly arguments?: JsonObject }[],
    ...started: readonly (readonly [string | undefined, typeof call])[]
  ) => {
    const left = answers.map((edit) => ({ approved: true, reviewerId: "local", ...edit }));
    return runInStudioAttempt(
      { askTool: async () => left.shift()! },
      () => undefined,
      async () => {
        for (const _answer of answers) await askAbout(call);
        return started.map(([runId, item]) => takeToolCallEdit(runId, item));
      },
    );
  };
  const askAbout = (item: typeof call) =>
    studioApproveTool(
      { id: "ask", toolName: item.name, callId: item.id, arguments: item.arguments, reason: "why" },
      { runId: "run-1" } as RuntimeContext,
    );

  it("is for one start of the call that was changed, not for another run or tool with the same id", async () => {
    const other = { ...call, name: "read_customer" };
    expect(
      await marks(
        [{ arguments: changed }],
        ["run-2", call],
        [undefined, call],
        ["run-1", other],
        ["run-1", call],
        ["run-1", call],
      ),
    ).toEqual([false, false, false, true, false]);
  });

  it("does not stay for a later call with the same id that was approved as it is", async () => {
    // The first call was changed and then never started, for example because a guardrail refused it.
    expect(await marks([{ arguments: changed }, {}], ["run-1", call])).toEqual([false]);
  });

  it("does not stay for a later call of that tool, planned with the same id, that nobody is asked about", async () => {
    const events: JsonObject[] = [];
    const hooks = studioCallStepHooks({
      emit: (event) => void events.push(event as unknown as JsonObject),
      toolOf: () => undefined,
    });
    const step = {
      workflow: { id: "w" },
      workflowRunId: "w-1",
      traceId: "t",
      node: { id: "helper", kind: "agent" },
      agent: { id: "helper" },
    } as never;
    const run = await hooks.agentRunOptions!(step);
    const turn = { runId: "run-1" } as never;
    await runInStudioAttempt(
      { askTool: async () => ({ approved: true, reviewerId: "local", arguments: changed }) },
      () => undefined,
      async () => {
        await run!.onToolPlan!([call], turn);
        await askAbout(call); // changed, then refused before it started
        await run!.onToolPlan!([call], turn);
        await run!.onToolExecutionStarted!(call, turn);
      },
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.metadata).not.toHaveProperty("argumentsEdited");
  });

  it("is not on the end of a workflow's tool step that asked while it ran", async () => {
    const events: JsonObject[] = [];
    const hooks = studioCallStepHooks({
      emit: (event) => void events.push(event as unknown as JsonObject),
      toolOf: () => undefined,
    });
    const step = {
      workflow: { id: "w" },
      workflowRunId: "run-1",
      traceId: "t",
      node: { id: "save", kind: "tool" },
      callId: call.id,
      toolName: call.name,
      arguments: proposed,
    } as never;
    await runInStudioAttempt(
      { askTool: async () => ({ approved: true, reviewerId: "local", arguments: changed }) },
      () => undefined,
      async () => {
        await hooks.beforeToolNode!(step);
        await askAbout(call);
        await hooks.afterToolNode!(
          step,
          { id: call.id, name: call.name, ok: true, content: { saved: true } },
          { arguments: proposed, supplied: false },
        );
      },
    );
    expect(events.map((item) => item.kind)).toEqual([
      "studio.tool.started",
      "studio.tool.finished",
    ]);
    expect(events[1]!.metadata).toMatchObject({ toolCall: { approval } });
    for (const item of events) expect(schemaErrors(item)).toEqual([]);
  });
});

describe("a call nobody was asked about, with the id of a call a person had changed", {
  timeout: 30_000,
}, () => {
  it.each([
    ["a sub-agent made it", "ask_writer", true],
    ["the authorizer refused it", "write_note", false],
  ] as const)(
    "shows what the model asked for when the changed call had no start of its own: %s",
    async (end, first, ok) => {
      const { ran, shown } = await sameIdAfter(end);
      expect(ran).toEqual([{ customer: "42", access: "added-by-code" }]);
      expect(shown).toMatchObject([
        { id: "call_0", name: first, ok },
        { id: "call_0", name: "read_customer", ok: true },
      ]);
      expect(shown[1]!.arguments).toEqual({ customer: "42" });
    },
  );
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
    expect(schemaErrors(started)).toEqual([]);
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
