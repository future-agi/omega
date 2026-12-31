// The first model call of a chat turn, as Studio shows it: message by message what the model was sent, never the turn's own
// record as JSON. The function model (deterministic) writes down what it is given. No external provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient,
  withStudioToken,
  type StudioModelCall,
  type StudioNodeCalls,
  type StudioRunView,
} from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Said = { readonly role: string; readonly content: string };

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-prompt-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const sent: Said[][] = [];
  const model = functionModel({
    id: "chat-prompt-function-deterministic",
    respond: (request) => {
      sent.push(
        request.messages.map((message) => ({
          role: message.role,
          content: String(message.content),
        })),
      );
      return `Reply ${sent.length}.`;
    },
  });
  const desk = agent({
    id: "desk",
    name: "Front desk",
    model: model.id,
    instructions: "You are the front desk.",
    memory: false,
  });
  const app = createOmega({ providers: [model], agents: [desk], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "desk",
    kind: "agent",
    label: "desk",
    source: { module: "./desk.ts", export: "desk" },
    body: loadChatAgentEntry(desk, { module: { app }, where: "./desk.ts#desk" }),
  };
  const project: StudioProject = {
    name: "chat-prompt",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [entry],
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const shown = async (run: StudioRunView): Promise<readonly Said[] | undefined> => {
    const nodeId = run.steps.find((step) => step.kind === "agent")!.nodeId;
    const response = await fetch(
      `${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/calls?nodeId=${encodeURIComponent(nodeId)}`,
      withStudioToken(server.token),
    );
    const { calls } = (await response.json()) as StudioNodeCalls;
    return (
      calls.find((row) => row.kind === "model")?.call as StudioModelCall | undefined
    )?.content?.prompt.map(({ role, content }) => ({ role, content }));
  };
  return { client, sent, shown };
}

describe("the first model call of a chat turn", () => {
  it("shows the conversation the model was sent, in the first turn and in a later one", async () => {
    const { client, sent, shown } = await start();
    const thread = await client.createThread({ entryId: "desk" });
    const first = await client.sendChatMessage(thread.id, { message: "Can I bring a bicycle?" });
    const second = await client.sendChatMessage(thread.id, { message: "And a second one?" });
    expect(await shown(first)).toEqual([
      { role: "system", content: "You are the front desk." },
      { role: "user", content: "Can I bring a bicycle?" },
    ]);
    const later = await shown(second);
    expect(later).toEqual([
      { role: "system", content: "You are the front desk." },
      { role: "user", content: "Can I bring a bicycle?" },
      { role: "assistant", content: "Reply 1." },
      { role: "user", content: "And a second one?" },
    ]);
    // It is what the model got, word for word.
    expect(sent).toHaveLength(2);
    expect(later).toEqual(sent[1]);
  }, 30_000);
});
