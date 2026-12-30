// Text of an agent, a model or an agent file is shown without terminal control characters wherever agents are listed. JSON keeps it.
import { describe, expect, it } from "vitest";
import { createAgentControlSlashCommand } from "./agent-control-surface.js";
import { createBackgroundLaneSlashCommands } from "./background-lane-surface.js";
import { formatBackgroundExitNotice } from "./background-tasks.js";
import {
  createLaneFixture,
  reply,
  RESEARCHER,
  ScriptedProvider,
  settle,
} from "./lane-runtime-fixture.test-helper.js";
import { createDefaultChatOperatorState } from "./operator-state.js";

const ODD = "look\u001b]0;title\u0007 at\u001b[2J bay\u009b1m \u202etwelve";
const isPlain = (text: string): boolean =>
  // Lines and tabs are layout.
  ![...text].some(
    (character) => character !== "\n" && character !== "\t" && /[\p{Cc}\u202e]/u.test(character),
  );

async function chatWithOddLane() {
  const chat = await createLaneFixture({
    provider: new ScriptedProvider([reply(`answer: ${ODD}`)]),
    subagents: [{ ...RESEARCHER, name: `Researcher ${ODD}` }],
  });
  await chat.runtime.startBackgroundTask(`researcher ${ODD}`, false);
  await settle(chat.runtime);
  const written: string[] = [];
  const io = { stdout: { write: (text: string) => written.push(text) } } as never;
  const commands = createBackgroundLaneSlashCommands({
    io,
    json: false,
    getBackgroundTasks: chat.runtime.getBackgroundTasks,
    startBackgroundTask: chat.runtime.startBackgroundTask,
    resumeBackgroundTask: chat.runtime.resumeBackgroundTask,
    cancelBackgroundTask: chat.runtime.cancelBackgroundTask,
    waitForRunningBackgroundTasks: chat.runtime.waitForRunningBackgroundTasks,
    routeMergeTask: chat.runtime.prepareMergeTask,
  } as never);
  const run = async (line: string): Promise<string> => {
    written.length = 0;
    const command = commands.find(({ name }) => name === line.split(" ")[0]);
    await command!.run(line, {} as never);
    return written.join("");
  };
  return { chat, io, run };
}

describe("text of an agent on the terminal", () => {
  it("has no control characters at its start, in /tasks and in /task", async () => {
    const { chat, run } = await chatWithOddLane();
    const started = chat.stdout.join("");
    expect(started).toContain("look at bay twelve".slice(0, 4));
    for (const shown of [started, await run("/tasks"), await run("/task bg-1")]) {
      expect(shown).toContain("bay");
      expect(isPlain(shown)).toBe(true);
    }
  });

  it("is whole in --json", async () => {
    const { run } = await chatWithOddLane();
    const { tasks } = JSON.parse(await run("/tasks --json")) as {
      tasks: { task: string; result: string }[];
    };
    expect(tasks[0]).toMatchObject({ task: ODD, result: `answer: ${ODD}` });
  });

  it("has none in /agent and in the notice of an exit", async () => {
    const written: string[] = [];
    const command = createAgentControlSlashCommand({
      io: { stdout: { write: (text: string) => written.push(text) } } as never,
      json: false,
      mainAgentId: "omega-chat",
      currentAgentId: "omega-chat",
      getModel: () => "fixture",
      state: createDefaultChatOperatorState(),
      subagents: [{ ...RESEARCHER, name: `Researcher ${ODD}` }],
    });
    await command.run("/agent", {} as never);
    const notice = formatBackgroundExitNotice(
      [{ id: "bg-1", target: "researcher", task: ODD, status: "running" }],
      false,
    );
    for (const shown of [written.join(""), notice]) {
      expect(shown).toContain("bay");
      expect(isPlain(shown)).toBe(true);
    }
  });
});
