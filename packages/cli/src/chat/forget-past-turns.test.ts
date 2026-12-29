/**
 * "Please remember that ..." is an earlier request of the person, and turns that did work are given to later chats as earlier work.
 * `/forget` and a delete of the fact take such a turn out of its file, and an undo puts it back. The model's own tool keeps it out of
 * every chat, and the file keeps its text.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type MemoryRecord,
  type MemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import {
  distillProceduralPlaybook,
  recordActionEpisode,
  saveProceduralPlaybook,
} from "@omega/memory";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryCommand } from "../memory-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { chatCommand } from "../chat-command.js";
import { recordClosedLoopActionEpisode } from "../living-memory-hook.js";
import { besideTheTurns, memoryWorkBegins, withoutDeletedChats } from "./deleted-chat-memory.js";
import {
  deletedTurnIds,
  forgetTurns,
  type NamesTurn,
  recallTurnsAgain,
} from "./deleted-chat-turns.js";
import {
  erasedTurnsWords,
  pastTurnsBackWords,
  pastTurnsGoWith,
  turnsLeftWords,
  windowTurnsGoWith,
} from "./forgotten-turns.js";
import { createLivingMemoryCoordinator } from "./living-memory-bridge.js";
import {
  forgetUserFactsReport,
  type MemoryProjectScope,
  notesOfFacts,
  planForgetTargets,
  rememberVerifiedUserFact,
  restoreForgottenRecords,
} from "./memory-operator.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { createTrajectDbBridge, type TrajectDbBridge } from "./trajectdb-bridge.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiStatus } from "./tui/types.js";

const FACT = "The staging server is called heron-four";
const ASKED = "Please remember that our staging server is called heron-four.";
const QUESTION = "Which staging server do we use for the next deploy, by name?";
const PROJECT = "past-turns";
const chatOf = (sessionId: string): MemoryProjectScope => ({
  projectId: PROJECT,
  sessionId,
  agentId: CHAT_AGENT_ID,
});

/** A model that saves the fact with its tool when it is asked to remember it, and erases it when it is asked to forget. */
class Scripted implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID) return { content: "{}" };
    this.requests.push(request);
    const asked = String(request.messages.filter(({ role }) => role === "user").at(-1)?.content);
    const isDone = request.messages.at(-1)?.role === "tool";
    if (!isDone && asked.includes("Please remember"))
      return {
        content: "",
        toolCalls: [{ id: "c1", name: "remember", arguments: { fact: FACT } }],
      };
    if (!isDone && asked.includes("Please forget"))
      return { content: "", toolCalls: [{ id: "c2", name: "forget", arguments: { query: FACT } }] };
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    if (response.content !== "")
      yield { kind: "model.stream.delta", content: response.content as string };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
let file: string;
let turns: string;
const open: ChatTuiController[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-forget-turns-"));
  file = path.join(root, "memory.json");
  turns = path.join(root, "omega-home", "trajectories", "trajectories.jsonl");
  await mkdir(path.join(root, "home"));
  await mkdir(path.dirname(turns), { recursive: true });
  for (const [name, value] of [
    ["HOME", path.join(root, "home")],
    ["OMEGA_HOME", path.join(root, "omega-home")],
    ["OMEGA_BRAIN_DIR", path.join(root, "brain")],
  ] as const)
    vi.stubEnv(name, value);
});
const close = async (controller: ChatTuiController) => {
  if (controller.shutdown !== undefined) await controller.shutdown();
  else controller.stop();
};
afterEach(async () => {
  for (const controller of open.splice(0)) await close(controller);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** A chat of its own in the full screen, with what the model is given for `text`. */
async function newChat(provider: Scripted) {
  const status: Partial<TuiStatus>[] = [];
  const nothing = () => undefined;
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new FileMemoryStore(file),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: root,
      env: process.env,
    },
    args: ["--model", "fixture", "--project", PROJECT],
    workspaceRoot: root,
  });
  open.push(controller);
  await controller.start({
    onStatus: (next) => status.push(next),
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  const settled = () => status.filter((one) => one.settledTurn === true).length;
  return {
    controller,
    ask: async (text: string): Promise<string> => {
      const [before, done] = [provider.requests.length, settled()];
      controller.submit(text);
      await vi.waitFor(() => expect(settled()).toBeGreaterThan(done), { timeout: 20_000 });
      return JSON.stringify(provider.requests.slice(before).map(({ messages }) => messages));
    },
  };
}
const recorded = (words: string) =>
  vi.waitFor(() => expect(readFileSync(turns, "utf8")).toContain(words), { timeout: 10_000 });

it("a chat is not given the request to remember an erased fact, until the undo", async () => {
  const provider = new Scripted();
  await (await newChat(provider)).ask(ASKED);
  await recorded("our staging server");
  expect(await (await newChat(provider)).ask(QUESTION)).toContain(
    "our staging server is called heron-four",
  );
  const erasing = (await newChat(provider)).controller;
  expect(
    (await erasing.previewForgetUserFact!("staging heron-four")).map(({ content }) => content),
  ).toContain(erasedTurnsWords(1));
  const gone = await erasing.forgetUserFact!("staging heron-four");
  const isNote = (text: string) => text.startsWith("Task [");
  expect(gone.every(({ verified }) => verified)).toBe(true);
  expect(gone.map(({ content }) => content).filter((text) => !isNote(text))).toEqual([
    FACT,
    erasedTurnsWords(1),
  ]);
  expect(await (await newChat(provider)).ask(QUESTION)).not.toContain("heron-four");
  expect(readFileSync(turns, "utf8")).not.toContain("our staging server is called heron-four");
  await erasing.undoForgetUserFact!();
  expect(await (await newChat(provider)).ask(QUESTION)).toContain(
    "our staging server is called heron-four",
  );
}, 120_000);

it("nor is it given the request to forget it", async () => {
  const provider = new Scripted();
  await (await newChat(provider)).ask(ASKED);
  await recorded("our staging server");
  await (await newChat(provider)).ask(
    "Please forget that the staging server is called heron-four.",
  );
  await recorded("Please forget");
  expect(await (await newChat(provider)).ask(QUESTION)).not.toContain("heron-four");
}, 120_000);

it("nor is a new line chat given either of them, once the model's own tool has erased the fact", async () => {
  const provider = new Scripted();
  const chat = async (line: string): Promise<string> => {
    const before = provider.requests.length;
    const nothing = { write: () => true };
    await chatCommand(["--model", "fixture", "--project", PROJECT], {
      ...{
        provider,
        memory: new FileMemoryStore(file),
        sessionStore: new InMemoryDurableRunStore(),
      },
      ...{ env: process.env, workspace: root, isTty: false, stdout: nothing, stderr: nothing },
      stdin: Readable.from([line, "/exit"]),
    });
    expect(provider.requests.length).toBeGreaterThan(before);
    return JSON.stringify(provider.requests.slice(before));
  };
  await chat(ASKED);
  expect(await chat(QUESTION)).toContain("heron-four");
  await chat("Please forget that the staging server is called heron-four.");
  for (const asked of [QUESTION, "Name the colours of the flag, please.", QUESTION])
    expect(await chat(asked)).not.toContain("heron-four");
}, 120_000);

it("memory keeps nothing of a turn that asked to forget something, but what is saved on purpose in it", async () => {
  const memory = withoutDeletedChats(new FileMemoryStore(file));
  const place = { workspaceId: PROJECT, agentId: CHAT_AGENT_ID };
  const tools = createChatMemoryTools({ memory, ...place, sessionId: "two" });
  const use = (name: string, input: Record<string, string>) =>
    tools.find((tool) => tool.name === name)!.execute(input, {} as never);
  /** What the end of a turn writes: the message, and the episode of what it did. */
  const ends = async (task: string, tool: string): Promise<void> => {
    await memory.put({
      ...{ ...place, scope: "session", sessionId: "two", content: task },
      ...{ tags: ["conversation"], importance: 0.3 },
    });
    await recordClosedLoopActionEpisode({
      ...{ memory, tenant: { ...place, sessionId: "two" }, enabled: true, task },
      ...{ agentId: CHAT_AGENT_ID, sessionId: "two", outcome: "success" },
      toolResults: [{ name: tool, ok: true }],
    } as Parameters<typeof recordClosedLoopActionEpisode>[0]);
  };
  memoryWorkBegins(memory);
  let finish = (): void => undefined;
  const isTime = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const beside = besideTheTurns(memory, async () => {
    await isTime;
    await ends("Sort the tulips.", "bash");
  });
  await use("forget", { query: FACT });
  await use("remember", { fact: "The backup server is called otter-two" });
  await ends("Please forget heron-four, and the backup is otter-two.", "forget");
  expect(await remembered()).toEqual(["The backup server is called otter-two"]);
  finish();
  await beside;
  memoryWorkBegins(memory);
  await ends("Rename the folder.", "bash");
  const kept = (await remembered()).join("\n");
  expect(kept).not.toContain("heron-four");
  for (const words of ["Sort the tulips.", "Rename the folder."])
    expect(kept.split(words).length).toBeGreaterThan(2);
});

const turn = (id: string, goal: string, more: object = {}) =>
  appendFileSync(
    turns,
    `${JSON.stringify({ id, workspace: root, goal, model: "m", toolsUsed: ["remember"], filesChanged: [], verifyVerdict: "none", status: "completed", lessons: [], tokens: { input: 1, output: 1, total: 2 }, costUsd: 0, durationMs: 1, timestamp: new Date().toISOString(), ...more })}\n`,
  );
/** The turns that are in the file, by their ids. */
const inFile = (): string[] =>
  (existsSync(turns) ? readFileSync(turns, "utf8") : "")
    .split("\n")
    .flatMap((line) => /^\{"id":"([^"]*)"/u.exec(line)?.[1] ?? [])
    .sort();
const memoryWithTurns = (bridge: Partial<TrajectDbBridge> = {}): MemoryStore => {
  const memory = new FileMemoryStore(file);
  pastTurnsGoWith(memory, {
    ...createTrajectDbBridge({ workspaceRoot: root, env: process.env }),
    ...bridge,
  });
  return memory;
};

it("finds a request that an earlier erase had left, but not one whose fact is still remembered or that saved nothing", async () => {
  turn("left", ASKED);
  turn("held", "Please remember that the staging database is called otter-two.");
  turn("work", "Deploy the staging server and read its log.", { toolsUsed: ["bash"] });
  turn("hers", ASKED, { userId: "ada" });
  const memory = memoryWithTurns();
  await rememberVerifiedUserFact(
    memory,
    "The staging database is called otter-two",
    chatOf("one"),
    "test",
  );
  expect(
    (await planForgetTargets(memory, "staging heron-four", chatOf("two"))).all.map(
      ({ content }) => content,
    ),
  ).toEqual([erasedTurnsWords(1)]);
  const report = await forgetUserFactsReport(memory, "staging heron-four", chatOf("two"));
  expect(report.erased).toEqual([
    { content: erasedTurnsWords(1), proofSha256: "", verified: true },
  ]);
  expect(inFile()).toEqual(["held", "hers", "work"]);
  // The next time there is nothing more of it, only a fact that comes close.
  const next = await planForgetTargets(memory, "staging heron-four", chatOf("two"));
  expect(next.isClose).toBe(true);
  expect(next.direct.map(({ content }) => content)).toEqual([
    "The staging database is called otter-two",
  ]);
});

it("takes a request in other words than the fact, and what a turn learned; an undo gives them back", async () => {
  turn("asked", ASKED);
  turn("learned", "Look at the deploy.", {
    toolsUsed: ["bash"],
    lessons: ["The staging server is called heron-four"],
  });
  turn("other", "Rename the staging folder.", { toolsUsed: ["bash"] });
  const memory = memoryWithTurns();
  const emptied = vi.fn();
  windowTurnsGoWith(memory, emptied);
  await rememberVerifiedUserFact(memory, FACT, chatOf("one"), "test");
  const report = await forgetUserFactsReport(memory, "staging heron-four", chatOf("two"));
  expect(inFile()).toEqual(["other"]);
  expect(emptied).toHaveBeenCalled();
  await restoreForgottenRecords(memory, report.snapshots!, chatOf("two"));
  expect(inFile()).toEqual(["asked", "learned", "other"]);
  expect([...deletedTurnIds(turns)]).toEqual([]);
});

/** Memory with the note of a task, as a chat writes it at the end of a turn. */
async function noteOf(goal: string, toolsUsed: readonly string[]) {
  const memory = new FileMemoryStore(file);
  const notes = createLivingMemoryCoordinator({
    memory,
    projectId: PROJECT,
    agentId: CHAT_AGENT_ID,
    enabled: true,
  });
  const { captured } = await notes.captureTaskEpisode({
    goal,
    status: "completed",
    toolsUsed,
    sessionId: "one",
  });
  return captured;
}
const remembered = async () =>
  (await new FileMemoryStore(file).list()).map(({ content }) => content);

it("a request to forget something leaves no note, one to remember it does", async () => {
  expect(await noteOf(ASKED, ["remember"])).toBe(true);
  expect(
    await noteOf("Please forget that the staging server is called heron-four.", ["forget", "bash"]),
  ).toBe(false);
  expect(await remembered()).toEqual([
    expect.stringMatching(
      /^Task \[completed.*our staging server is called heron-four\. \| tools=remember/u,
    ),
  ]);
});

it("the note of the request goes with the fact: with the forget tool, with a delete, and with /forget when it is all that is left", async () => {
  const asked =
    (await noteOf(ASKED, ["remember"])) &&
    (await noteOf("Rename the staging folder of the project.", ["bash"]));
  expect(asked).toBe(true);
  const other = expect.stringContaining("Rename the staging folder");
  await rememberVerifiedUserFact(new FileMemoryStore(file), FACT, chatOf("one"), "test");
  const tool = createChatMemoryTools({
    memory: new FileMemoryStore(file),
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    sessionId: "two",
  }).find(({ name }) => name === "forget")!;
  await tool.execute({ query: FACT }, {} as never);
  expect(await remembered()).toEqual([other]);

  await noteOf(ASKED, ["remember"]);
  const { id } = await rememberVerifiedUserFact(
    new FileMemoryStore(file),
    FACT,
    chatOf("one"),
    "test",
  );
  const out: string[] = [];
  const io = { stdout: { write: (text: string) => out.push(text) > 0 } } as unknown as Parameters<
    typeof memoryCommand
  >[1];
  expect(await memoryCommand(["delete", id!, "--verify", "--store", file], io)).toBe(0);
  expect(out.join("")).toContain("also deleted: 1 note of earlier tasks with it");
  expect(await remembered()).toEqual([other]);

  await noteOf(ASKED, ["remember"]);
  const report = await forgetUserFactsReport(
    new FileMemoryStore(file),
    "heron-four",
    chatOf("two"),
  );
  expect(
    report.erased.map(({ content, verified }) => [content.startsWith("Task ["), verified]),
  ).toEqual([[true, true]]);
  expect(await remembered()).toEqual([other]);
});

it.each([[[]], [["--all-tenants", "--requested-by", "ops"]]])(
  "the note goes with a delete that keeps a log, too: %j",
  async (how) => {
    await noteOf(ASKED, ["remember"]);
    const memory = new FileMemoryStore(file);
    const { id } = await rememberVerifiedUserFact(memory, FACT, chatOf("one"), "test");
    const out: string[] = [];
    const io = { stdout: { write: (text: string) => out.push(text) > 0 } } as unknown as Parameters<
      typeof memoryCommand
    >[1];
    expect(await memoryCommand(["delete", id!, ...how, "--store", file], io)).toBe(0);
    expect(out.join("")).toContain("also deleted: 1 note of earlier tasks with it");
    expect(await remembered()).toEqual([]);
  },
);

it("a note is not taken for the words that Omega puts around the request", async () => {
  await noteOf("Open the start page and look at its colours.", ["browser_open"]);
  const memory = new FileMemoryStore(file);
  const fact = "Verify every completed task with the browser tools";
  const { id } = await rememberVerifiedUserFact(memory, fact, chatOf("one"), "test");
  const stored = await memory.list();
  const notes = (facts: readonly MemoryRecord[]) =>
    notesOfFacts(stored, facts, undefined, chatOf("two"));
  expect(notes(stored.filter((record) => record.id === id))).toEqual([]);
  const [note] = stored.filter((record) => record.id !== id);
  expect(notes([{ ...note!, content: "The colours of the start page" }])).toEqual([note]);
});

it("a named user's playbook goes with the task that it was made of", async () => {
  const memory = new FileMemoryStore(file);
  const place = { workspaceId: PROJECT, agentId: CHAT_AGENT_ID, ownerId: "dana" };
  const { episode } = await recordActionEpisode(memory, place, {
    goal: ASKED,
    actions: [{ stepIndex: 0, tool: "remember", status: "ok" }],
    outcome: "success",
  });
  await saveProceduralPlaybook(memory, place, distillProceduralPlaybook([episode])!);
  const stored = await memory.list();
  const fact = { ...stored[0]!, id: "fact", content: FACT };
  const going = notesOfFacts(stored, [fact], undefined, chatOf("two"));
  expect(going.map(({ id }) => id).sort()).toEqual(stored.map(({ id }) => id).sort());
  expect(going).toHaveLength(2);
});

it("what the window remembers of its turns is emptied once more when the next turn begins", async () => {
  turn("server", ASKED);
  const memory = memoryWithTurns();
  const emptied = vi.fn();
  windowTurnsGoWith(memory, emptied);
  memoryWorkBegins(memory);
  expect(emptied).not.toHaveBeenCalled();
  await forgetUserFactsReport(memory, "heron-four", chatOf("one"));
  expect(emptied).toHaveBeenCalledTimes(1);
  memoryWorkBegins(memory);
  memoryWorkBegins(memory);
  expect(emptied).toHaveBeenCalledTimes(2);
});

it("an undo takes back what the last /forget did, facts and requests together, and nothing of an earlier one", async () => {
  turn("server", ASKED);
  turn("cat", "Please remember that my cat is called Bob.");
  const provider = new Scripted();
  const { controller } = await newChat(provider);
  await rememberVerifiedUserFact(new FileMemoryStore(file), FACT, chatOf("one"), "test");
  const held = async () => (await new FileMemoryStore(file).list()).map(({ content }) => content);
  // The fact and its request; then a request alone, whose fact is long gone.
  expect(await controller.forgetUserFact!("staging heron-four")).toHaveLength(2);
  expect(await controller.forgetUserFact!("cat Bob")).toHaveLength(1);
  expect(inFile()).toEqual([]);
  expect((await controller.undoForgetUserFact!()).map(({ content }) => content)).toEqual([
    pastTurnsBackWords(1),
  ]);
  expect(inFile()).toEqual(["cat"]);
  expect(await held()).not.toContain(FACT);
  // The other way round: both come back, each once.
  await controller.forgetUserFact!("cat Bob");
  await rememberVerifiedUserFact(new FileMemoryStore(file), FACT, chatOf("one"), "test");
  await controller.forgetUserFact!("staging heron-four");
  turn("server", ASKED);
  await rememberVerifiedUserFact(new FileMemoryStore(file), FACT, chatOf("one"), "test");
  await controller.forgetUserFact!("staging heron-four");
  expect((await controller.undoForgetUserFact!()).map(({ content }) => content).sort()).toEqual(
    [FACT, pastTurnsBackWords(1)].sort(),
  );
  expect(inFile()).toEqual(["server"]);
  expect(await held()).toContain(FACT);
  expect(await controller.undoForgetUserFact!()).toEqual([]);
}, 60_000);

it("an undo in the line chat gives a request back when it was all that a /forget found", async () => {
  turn("server", ASKED);
  const said: string[] = [];
  const command = createMemoryTransparencySlashCommand({
    io: { stdout: { write: (text: string) => said.push(text) > 0 } },
    json: false,
    memory: memoryWithTurns(),
    ...chatOf("one"),
  });
  await command.run("/forget staging heron-four --yes", undefined as never);
  expect(inFile()).toEqual([]);
  await command.run("/forget undo", undefined as never);
  expect(said.join("")).toContain(pastTurnsBackWords(1));
  expect(inFile()).toEqual(["server"]);
});

it("a request that an undo cannot give back is told, and the next undo tries it again", async () => {
  turn("server", ASKED);
  let isFull = true;
  const bridge = createTrajectDbBridge({ workspaceRoot: root, env: process.env });
  const memory = memoryWithTurns({
    recallTurnsAgain: (ids) => {
      if (isFull) throw new Error("the disk is full");
      bridge.recallTurnsAgain!(ids);
    },
  });
  const { snapshots } = await forgetUserFactsReport(memory, "staging heron-four", chatOf("one"));
  const { restored, failed } = await restoreForgottenRecords(memory, snapshots!, chatOf("one"));
  expect([restored, failed]).toEqual([
    [],
    [{ content: pastTurnsBackWords(1), id: snapshots![0]!.id, reason: "the disk is full" }],
  ]);
  isFull = false;
  expect((await restoreForgottenRecords(memory, snapshots!, chatOf("one"))).failed).toEqual([]);
  expect(inFile()).toEqual(["server"]);
});

it("a number that the fact and a request share is not enough", async () => {
  const fact = "My landlord is Mr Okafor and the rent is due on the 3rd";
  turn("rent", "Please remember that the rent is due on the 3rd.");
  turn("column", "Sort the 3rd column of the table.", { toolsUsed: ["bash"] });
  const memory = memoryWithTurns();
  await rememberVerifiedUserFact(memory, fact, chatOf("one"), "test");
  await forgetUserFactsReport(memory, "landlord", chatOf("one"));
  expect(inFile()).toEqual(["column"]);
});

it("says so and confirms nothing when the file of past turns cannot be changed", async () => {
  turn("asked", ASKED);
  const full = () => {
    throw new Error("the disk is full");
  };
  const bridge = createTrajectDbBridge({ workspaceRoot: root, env: process.env });
  const memory = memoryWithTurns({
    forgetTurns: (is: NamesTurn, options?: { readonly look?: boolean }) =>
      options?.look === true ? bridge.forgetTurns!(is, options) : full(),
    placesOfTurns: undefined, // only marks: a file that cannot be changed is in memory-delete-leaves-no-copy.test.ts
  } as unknown as Partial<TrajectDbBridge>);
  await rememberVerifiedUserFact(memory, FACT, chatOf("one"), "test");
  const report = await forgetUserFactsReport(memory, "staging heron-four", chatOf("two"));
  expect(report.erased).toEqual([expect.objectContaining({ content: FACT, verified: false })]);
  expect(report.failed).toEqual([
    { content: turnsLeftWords(1), id: "past-turns", reason: "the disk is full" },
  ]);
  await rememberVerifiedUserFact(memory, FACT, chatOf("one"), "test");
  const tool = createChatMemoryTools({
    memory,
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    sessionId: "two",
  }).find(({ name }) => name === "forget")!;
  const answer = (await tool.execute({ query: FACT }, {} as never)) as Record<string, unknown>;
  expect(answer.note).toContain(
    "1 earlier request with the same words can still be given to a chat (the disk is full)",
  );
  expect(answer.proof).toContainEqual(expect.objectContaining({ verified: false }));
});

it("does so with omega memory delete", async () => {
  vi.spyOn(process, "cwd").mockReturnValue(root); // the project of the memory file
  turn("asked", ASKED);
  turn("other", "Please remember that the monthly sheet opens with bells.");
  const { id } = await rememberVerifiedUserFact(
    new FileMemoryStore(file),
    FACT,
    chatOf("one"),
    "test",
  );
  const io = { stdout: { write: () => true } } as unknown as Parameters<typeof memoryCommand>[1];
  expect(await memoryCommand(["delete", id!, "--verify", "--store", file], io)).toBe(0);
  expect(inFile()).toEqual(["other"]);
});

it("keeps to the turns it is given, in every file, and a version that does not know the line reads on", () => {
  const second = path.join(root, "second.jsonl");
  turn("a", "One");
  turn("b", "Two");
  appendFileSync(second, `${JSON.stringify({ id: "a", goal: "One" })}`);
  expect(
    forgetTurns([turns, second, path.join(root, "none.jsonl")], ({ goal }) => goal === "One", true),
  ).toEqual(["a"]);
  expect([...deletedTurnIds(turns), ...deletedTurnIds(second)]).toEqual([]);
  expect(forgetTurns([turns, second], ({ goal }) => goal === "One")).toEqual(["a"]);
  expect([...deletedTurnIds(turns), ...deletedTurnIds(second)]).toEqual(["a", "a"]);
  expect(forgetTurns([turns, second], ({ goal }) => goal === "One")).toEqual([]);
  // No `id` and no `goal`: an older Omega takes the line for no turn. And no word of the request is in it.
  const mark = JSON.parse(readFileSync(second, "utf8").trim().split("\n").at(-1)!) as Record<
    string,
    unknown
  >;
  expect(Object.keys(mark)).toEqual(["forgottenTurns"]);
  expect(JSON.stringify(mark)).not.toContain("One");
  recallTurnsAgain([turns, second], ["a", "b"]);
  expect([...deletedTurnIds(turns), ...deletedTurnIds(second)]).toEqual([]);
});
