// A thread lists where each chat message stands (`runs[].chat`), so a page can tell a message edited or answered again from a new one without reading
// every run: over the real HTTP routes in one process with a function model (deterministic), and as the change stream reads the project.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioThread } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("a thread says of each message which turn it is and which reply it follows; a run that is no message says nothing", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-places-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  let held: Promise<void> | undefined;
  const model = functionModel({
    id: "chat-places-function-deterministic",
    stream: true,
    respond: async () => {
      await held;
      return "Yes.";
    },
  });
  const helper = agent({
    id: "helper",
    name: "Helper",
    model: model.id,
    instructions: "Help.",
    memory: false,
  });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "chat-places-test",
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
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "helper" });
  const places = async () => (await client.getThread(thread.id)).runs.map((run) => run.chat);

  const green = await client.sendChatMessage(thread.id, { message: "Mrs Green" });
  const turn = (await places())[0]!;
  expect(turn).toEqual({ turn: expect.any(String), after: null });
  const brown = await client.editChatMessage(thread.id, turn.turn, { message: "Mr Brown" });
  const which = await client.sendChatMessage(thread.id, {
    message: "Which customer?",
    after: green.id,
  });
  await client.retryChatReply(thread.id, which.id);
  await client.runOnThread(thread.id, { input: "from Graph" });
  const [first, edited, asked, again, graph] = await places();
  expect([first, edited, asked, again].map((place) => place?.after)).toEqual([
    null,
    null,
    green.id,
    green.id,
  ]);
  expect([edited!.turn === first!.turn, again!.turn === asked!.turn]).toEqual([false, true]);
  expect(graph).toBeUndefined();
  expect(brown.id).not.toBe(green.id);

  // A message that is being answered has no record yet: its place is there all the same.
  let answer = () => undefined as void;
  held = new Promise((resolve) => {
    answer = resolve;
  });
  const waits = await client.sendChatMessage(
    thread.id,
    { message: "And now?", after: which.id },
    { background: true },
  );
  const working = (await client.getThread(thread.id)).runs.at(-1)!;
  expect([working.id, working.status, working.chat]).toEqual([
    waits.id,
    "running",
    { turn: expect.any(String), after: which.id },
  ]);
  /** The thread as the change stream's opening snapshot names it: what the page draws. */
  const streamed = (): Promise<StudioThread> =>
    new Promise((resolve, reject) => {
      const over = new AbortController();
      void client.openStream("/studio/v1/changes/stream", {
        signal: over.signal,
        onFrame: (frame) => {
          if (frame.event !== "studio.snapshot") return;
          over.abort();
          const found = (
            JSON.parse(frame.data) as { readonly threads: readonly StudioThread[] }
          ).threads.find((each) => each.id === thread.id);
          if (found === undefined) reject(new Error("the snapshot names no such thread"));
          else resolve(found);
        },
      });
    });
  const everywhere = async () => {
    const threads = (await client.listThreads()).threads as readonly Awaited<
      ReturnType<StudioClient["getThread"]>
    >[];
    return [threads.find((each) => each.id === thread.id)!, await streamed()].map(
      (each) => each.runs.at(-1)!.chat,
    );
  };
  expect(await everywhere()).toEqual([working.chat, working.chat]);
  answer();
  await client.join(waits.id);
  const last = working.chat;

  // The list of threads and the change stream say the same.
  const listed = (await client.listThreads()).threads.find(
    (each) => each.id === thread.id,
  ) as Awaited<ReturnType<StudioClient["getThread"]>>;
  expect(listed.runs.map((run) => run.chat)).toEqual([
    first,
    edited,
    asked,
    again,
    undefined,
    last,
  ]);
  expect((await streamed()).runs.map((run) => run.chat)).toEqual([
    first,
    edited,
    asked,
    again,
    undefined,
    last,
  ]);
});
