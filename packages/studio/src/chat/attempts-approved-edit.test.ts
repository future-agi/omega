import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, createOmega, InMemoryTraceSink, tool, type JsonObject } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient,
  withStudioToken,
  type StudioChatAgentMessage,
  type StudioInterrupt,
  type StudioRunView,
} from "@omega/studio-protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_CALL_TEXT } from "../calls/model-calls.js";
import { keptObject } from "../calls/step-hooks.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { loadChatAgentEntry } from "./agent-kind.js";
import { replyOf } from "./attempts.js";

// A person can change a tool call's arguments when approving it. The chat reply then shows the arguments the call ran
// with, as its start event recorded them, not the ones the model asked for.

const proposed = { path: "notes/draft.md", content: "First words." };
const changed = { path: "notes/final.md", content: "Better words." };
const approval = { reviewerId: "local", reason: null };
const planned = (args: JsonObject): JsonObject => ({
  kind: "workflow.model.stream",
  nodeId: "planner",
  turn: 0,
  metadata: { chat: { toolCall: { id: "call-1", name: "write_note", arguments: args } } },
});
const event = (kind: string, fields: JsonObject): JsonObject => ({
  kind,
  nodeId: "planner",
  metadata: { toolCall: { callId: "call-1", toolName: "write_note", ...fields } },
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
const shown = (plan: JsonObject, started: JsonObject) =>
  replyOf(view, [
    planned(plan),
    event("studio.tool.started", started),
    event("studio.tool.finished", { ok: true, result: { saved: true } }),
  ]).toolCalls.map((call) => call.arguments);

describe("a chat reply's tool call that was approved with other arguments", () => {
  it("shows the arguments it ran with", () => {
    expect(shown(proposed, { arguments: changed, approval })).toEqual([changed]);
  });

  it("shows the start of arguments too long to keep, when they were changed", () => {
    const long = keptObject({ ...changed, content: "x".repeat(MAX_CALL_TEXT + 1) });
    expect(long).toMatchObject({ studioTruncated: true });
    expect(shown(proposed, { arguments: long, approval })).toEqual([long]);
  });

  it("keeps the model's own arguments, whole, when they were approved as they are", () => {
    const long = { ...proposed, content: "x".repeat(MAX_CALL_TEXT + 1) };
    expect(shown(proposed, { arguments: keptObject(proposed), approval })).toEqual([proposed]);
    expect(shown(long, { arguments: keptObject(long), approval })).toEqual([long]);
  });

  it("keeps the model's own arguments when the call was not approved by anyone, or its record holds none", () => {
    expect(shown(proposed, { arguments: changed })).toEqual([proposed]);
    expect(shown(proposed, { approval })).toEqual([proposed]);
  });

  it("shows them in a chat over the real routes, where the tool ran with them", async () => {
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
      inputSchema: { path: "string", content: "string" },
      annotations: { approval: { mode: "always" } },
      execute: ({ path: file, content }: { path: string; content: string }) => {
        ran.push({ path: file, content });
        return { saved: true };
      },
    });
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
    const resolved = await fetch(
      `${server.url}/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`,
      withStudioToken(server.token, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", edits: changed }),
      }),
    );
    expect(resolved.status).toBe(200);
    await sent;
    expect(ran).toEqual([changed]);
    const reply = (await client.chat(thread.id)).transcript.at(-1) as StudioChatAgentMessage;
    expect(reply.toolCalls).toMatchObject([{ id: "call-1", arguments: changed, ok: true }]);
  }, 30_000);
});
