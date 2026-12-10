// A core agent() entry's chat reply carries the model's output-limit stop: the workflow agent step keeps `outputTruncation`
// in its stored output, and Studio reads it from that stored step (so it also survives a restart).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioChatAgentMessage } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const lastUserText = (request: ModelRequest): string => {
  const content = request.messages.filter((message) => message.role === "user").at(-1)!.content;
  return typeof content === "string" ? content : JSON.stringify(content);
};

function cutModel() {
  return functionModel({
    id: "chat-cut-function-deterministic", stream: true,
    respond: (request) => (lastUserText(request) === "cut" ? { content: "partial answer", raw: { finishReason: "length" } } : "whole answer")
  });
}

function project(dir: string, model: ReturnType<typeof cutModel>): StudioProject {
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const entry = {
    id: "helper", kind: "agent" as const, label: "helper", source: { module: "./helper.ts", export: "helper" },
    body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
  };
  return { name: "chat-cut-test", root: dir, source: "manifest", secretValues: [], entries: [entry] };
}

async function start(dir: string) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server: StudioServerHandle = await startStudioServer({ project: project(dir, cutModel()), devStore });
  const stop = async () => { await server.close(); devStore.close(); };
  return { stop, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function workspace() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-cut-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const agentAt = (messages: readonly unknown[], index: number) => messages[index] as StudioChatAgentMessage;

describe("Studio chat for a core agent() entry and the model's output limit", () => {
  it("Studio chat for a core agent() entry shows the output-limit stop on the reply", async () => {
    const dir = await workspace();
    const { client, stop } = await start(dir);
    cleanups.push(stop);
    const thread = await client.createThread({ entryId: "helper" });
    expect((await client.sendChatMessage(thread.id, { message: "whole" })).status).toBe("succeeded");
    expect((await client.sendChatMessage(thread.id, { message: "cut" })).status).toBe("succeeded");
    const { transcript } = await client.chat(thread.id);
    expect(Object.hasOwn(agentAt(transcript, 1), "outputTruncation")).toBe(false);
    expect(agentAt(transcript, 3).text).toBe("partial answer");
    expect(agentAt(transcript, 3).outputTruncation).toEqual({ reason: "output_limit", providerStopReason: "length" });
  });

  it("the output-limit stop survives a Studio restart because it is read from the stored step", async () => {
    const dir = await workspace();
    const first = await start(dir);
    const thread = await first.client.createThread({ entryId: "helper" });
    expect((await first.client.sendChatMessage(thread.id, { message: "cut" })).status).toBe("succeeded");
    await first.stop();
    const second = await start(dir);
    cleanups.push(second.stop);
    const { transcript } = await second.client.chat(thread.id);
    expect(agentAt(transcript, 1).outputTruncation).toEqual({ reason: "output_limit", providerStopReason: "length" });
  });
});
