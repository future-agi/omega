// The patterns in an MCP server's tool schema are the server's to check. An approval page checks edited arguments by the
// rest of that schema, and a tool of the project's own by all of its schema. Function model, real routes; no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  type JsonObject,
  outputStep,
  tool,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "./attempt-scope.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A run whose model calls `lookup` once. `edit` approves the waiting call with other arguments. */
async function waitingLookup(fromServer: boolean) {
  const ran: JsonObject[] = [];
  const lookup = tool({
    name: "lookup",
    description: "Look up a code.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", pattern: "^[a-z]{2}[0-9]$", maxLength: 40 },
        count: { type: "integer", minimum: 1 },
      },
      required: ["code"],
      additionalProperties: false,
    },
    annotations: {
      destructive: true,
      ...(fromServer ? { provenance: { kind: "mcp", source: "codes" } } : {}),
    },
    execute: async (args: JsonObject) => {
      ran.push(args);
      return { found: true };
    },
  });
  const model = functionModel({
    id: "lookup-model",
    respond: (request) =>
      request.messages.some((message) => message.role === "tool")
        ? { content: "Done." }
        : {
            content: "",
            toolCalls: [{ id: "call_1", name: "lookup", arguments: { code: "ab1" } }],
          },
  });
  const assistant = agent({
    id: "desk",
    name: "Desk",
    model: model.id,
    instructions: "Look it up.",
    memory: false,
    tools: [lookup],
  });
  const definition = defineWorkflow({
    id: "lookup-desk",
    name: "Lookup desk",
    steps: [inputStep("input"), agentStep("assist", assistant), outputStep("final")],
  });
  const app = createOmega({
    providers: [model],
    trace: new InMemoryTraceSink(),
    ...studioRuntimeHooks(),
  });
  const { workflow } = definition;
  const project: StudioProject = {
    name: "server-patterns",
    root: process.cwd(),
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "desk",
        kind: "workflow",
        label: "Desk",
        source: { module: "./desk.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow, app, definition } },
      },
    ],
  };
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-server-patterns-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = async (method: string, route: string, body?: unknown) => {
    const init = {
      method,
      headers: {
        "content-type": "application/json",
        ...(route.endsWith("/runs") ? { prefer: "respond-async" } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const response = await fetch(server.url + route, withStudioToken(TOKEN, init));
    return { status: response.status, body: await response.json() };
  };
  const run = await send("POST", "/studio/v1/runs", { entry: "desk", input: "ab1" });
  let id: string | undefined;
  await expect
    .poll(
      async () => {
        const list = await send("GET", `/studio/v1/interrupts?runId=${run.body.id}`);
        id = list.body.interrupts[0]?.id;
        return id;
      },
      { timeout: 10_000 },
    )
    .toBeDefined();
  const edit = (edits: JsonObject) =>
    send("POST", `/studio/v1/interrupts/${id}/resolve`, { decision: "approve", edits });
  return { ran, edit };
}

it("leaves the patterns of an MCP server's tool to the server and checks the rest", async () => {
  const { ran, edit } = await waitingLookup(true);
  for (const edits of [
    { code: "ab1", count: 0 },
    { code: "a".repeat(41) },
    { code: "ab1", other: 1 },
  ])
    expect((await edit(edits)).status).toBe(422);
  expect(ran).toEqual([]);
  expect((await edit({ code: "nope" })).status).toBe(200);
  expect(ran).toMatchObject([{ code: "nope" }]);
});

it("refuses edits that break a pattern of the project's own tool", async () => {
  const { ran, edit } = await waitingLookup(false);
  expect((await edit({ code: "nope" })).status).toBe(422);
  expect((await edit({ code: "cd2" })).status).toBe(200);
  expect(ran).toMatchObject([{ code: "cd2" }]);
});
