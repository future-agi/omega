/** `/delete` while background tasks work with the messages of the chat: they are named first, stopped then, and nothing is deleted before. */
import { type AgentSpec, InMemoryDurableRunStore, type Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { goalAndSideNotes } from "./goal-and-side-notes.js";
import {
  CHAT_SESSION_METADATA_KEY,
  CHAT_TRANSCRIPT_METADATA_KEY,
  persistTranscript,
} from "./session-controls.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import type { TaskAtWork } from "./tasks-with-messages.js";

const AGENT = { id: "omega-chat", name: "Omega", instructions: "" } as AgentSpec;
const SAID = "the boat is called Quokka";
const TASK: TaskAtWork = {
  id: "bg-1",
  task: "count the files",
  status: "running",
  carriedTurns: 1,
  chat: "mine",
};

async function chatWith(
  first: readonly TaskAtWork[],
  stopped = true,
  set: Parameters<typeof goalAndSideNotes>[0] = { goal: undefined, sideNotes: [] },
) {
  let tasks = first;
  const store = new InMemoryDurableRunStore();
  const history: Message[] = [{ role: "user", content: SAID }];
  const record = await store.create({
    agent: AGENT,
    input: { input: "", sessionId: "mine", workspaceId: "project" },
    metadata: { [CHAT_SESSION_METADATA_KEY]: "mine", [CHAT_TRANSCRIPT_METADATA_KEY]: [] },
  });
  await persistTranscript(store, record.id, history);
  const happened: string[] = [];
  const isThere = async () => JSON.stringify(await store.list()).includes(SAID);
  let said = "";
  const write = (text: string) => {
    said += text;
    return true;
  };
  const commands = createSessionLifecycleSlashCommands({
    io: { stdout: { write } },
    json: false,
    sessionStore: store,
    agent: AGENT,
    sessionId: "mine",
    projectId: "project",
    workspaceRoot: "/nowhere",
    sessionRecordId: record.id,
    history,
    afterArchive: async () => undefined,
    afterDelete: async () => undefined,
    afterResume: async () => undefined,
    goalAndNotes: goalAndSideNotes(set),
    tasksWithMessagesOf: async () => tasks,
    stopTasks: async (which) => {
      const ids = which.map(({ id }) => id).join();
      happened.push(`${ids} stopped, chat ${(await isThere()) ? "there" : "gone"}`);
      if (stopped) tasks = [];
      return { left: tasks, notSaved: new Map() };
    },
  });
  const remove = commands.find((command) => command.match?.("/delete confirm") === true)!;
  const run = async (line: string): Promise<string> => {
    said = "";
    await remove.run(line, {});
    return said;
  };
  return { run, happened, isThere };
}

describe("/delete while a background task works with the messages of the chat", () => {
  it("names it, and /delete confirm stops it before the chat goes", async () => {
    const { run, happened, isThere } = await chatWith([TASK]);
    const question = await run("/delete");
    expect(question).toContain("1 background task still works with this chat's messages.");
    expect(question).toContain('"count the files" (bg-1)');
    expect(question).toContain("Deleting stops it; files it has changed stay.");
    expect(happened).toEqual([]);
    const receipt = await run("/delete confirm");
    expect(happened).toEqual(["bg-1 stopped, chat there"]);
    expect(receipt).toContain('Stopped for it: "count the files" (bg-1). Files it has changed');
    expect(await isThere()).toBe(false);
  });

  it("asks when /delete confirm is typed at once, and goes on when it is typed again", async () => {
    const { run, happened, isThere } = await chatWith([TASK]);
    expect(await run("/delete confirm")).toContain("Not deleted yet: 1 background task");
    expect([happened, await isThere()]).toEqual([[], true]);
    await run("/delete confirm");
    expect([happened.length, await isThere()]).toEqual([1, false]);
  });

  it("deletes nothing when the task does not end or runs in another window", async () => {
    for (const { run, isThere } of [
      await chatWith([TASK], false),
      await chatWith([{ ...TASK, status: "stale", elsewhere: true }]),
    ]) {
      await run("/delete");
      expect(await run("/delete confirm")).toContain("Nothing was deleted.");
      expect(await isThere()).toBe(true);
    }
  });

  it("tells a script what it stopped, without a question", async () => {
    const { run, isThere } = await chatWith([TASK]);
    const receipt = JSON.parse(await run("/delete confirm --json")).delete;
    expect(receipt).toMatchObject({ transcriptCleared: true, backgroundTasksStopped: ["bg-1"] });
    expect(await isThere()).toBe(false);
  });
});

describe("the goal and the side notes of the chat", () => {
  const set = () => ({ goal: "find the boat", sideNotes: ["it is blue", "it is small"] });

  it("are named in the question, go with the chat, and the receipt says it", async () => {
    const state = set();
    const { run, isThere } = await chatWith([TASK], true, state);
    expect(await run("/delete")).toContain("\n  Your goal and your side notes go too.\n");
    expect(await run("/delete confirm")).toContain("Your goal and your side notes are gone too.");
    expect([state, await isThere()]).toEqual([{ goal: undefined, sideNotes: [] }, false]);
  });

  it("are named without a task too, and stay when nothing is deleted", async () => {
    const state = set();
    const { run } = await chatWith([], true, state);
    expect(await run("/delete")).toContain("Your goal and your side notes go too.");
    expect(state).toEqual(set());
    const stuck = await chatWith([TASK], false, state);
    await stuck.run("/delete");
    await stuck.run("/delete confirm");
    expect(state).toEqual(set());
    const receipt = JSON.parse(await run("/delete confirm --json")).delete;
    expect(receipt.cleared).toEqual(["goal", "sideNotes"]);
  });
});
