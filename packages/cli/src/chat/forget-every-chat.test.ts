/**
 * An erase reaches a fact wherever the memory file has it: also in what memory kept of a message, in whichever chat the message
 * was written. What it cannot erase, or may not tell of, it says; then nothing is called confirmed.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type MemoryRecord,
  type MemoryStore,
  type ModelProvider,
} from "@omega/core";
import { memoryCommand } from "../memory-command.js";
import { withChatUserMemory } from "./chat-user-memory.js";
import {
  factsLeft,
  forgetUserFactsReport,
  messagesWords,
  NOTHING_ERASED,
  planForgetTargets,
  rememberVerifiedUserFact,
  restoreForgottenRecords,
  type MemoryProjectScope,
} from "./memory-operator.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { takeOutOfMessages } from "./erase-records.js";
import { hasFact, onlyRecalled, ownWords, recalledFactsBlock } from "./recalled-facts.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiMessage } from "./tui/types.js";

const FACT = "The weekly files start with three stars";
const PROJECT = "proj";
const chatOf = (sessionId: string, userId?: string): MemoryProjectScope => ({
  projectId: PROJECT,
  sessionId,
  agentId: "omega-chat",
  ...(userId === undefined ? {} : { userId }),
});
let dir: string;
let file: FileMemoryStore;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-forget-every-chat-"));
  file = new FileMemoryStore(path.join(dir, "memory.json"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const remember = (fact: string, chat: MemoryProjectScope) =>
  rememberVerifiedUserFact(withChatUserMemory(file, chat.userId), fact, chat, "test");
/** What a chat up to 1.13.1 kept of a message: with the facts it had recalled for it. */
const keep = (content: string, chat: MemoryProjectScope, more: Partial<MemoryRecord> = {}) =>
  file.put({
    scope: "session",
    sessionId: chat.sessionId,
    workspaceId: PROJECT,
    agentId: "omega-chat",
    ...(chat.userId === undefined ? {} : { ownerId: chat.userId }),
    content,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { runId: "run", turnRole: "user" },
    ...more,
  });
const texts = async () =>
  (await new FileMemoryStore(path.join(dir, "memory.json")).list()).map((record) => record.content);
const SAID = "Other people of this project may still have it: this chat cannot tell.";
const forget = (store: MemoryStore, chat: MemoryProjectScope, query = "weekly files three stars") =>
  forgetUserFactsReport(withChatUserMemory(store, chat.userId), query, chat);

it("takes the fact out of the messages of every chat, and only there where it is; their own words stay", async () => {
  await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Write the files.`, chatOf("first"));
  await keep(`${recalledFactsBlock(["Other thing", FACT])}And those of May?`, chatOf("second"));
  await keep("As you said: the weekly files start\nwith THREE stars.", chatOf("third"));
  await keep(FACT, chatOf("third"));
  await keep("Go on.", chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}In another project.`, chatOf("first"), {
    workspaceId: "elsewhere",
  });
  const before = await file.list();
  const chat = chatOf("fourth");
  const lines = [
    FACT,
    "what memory kept of 2 messages that say it too (the messages stay in their chats)",
    "its copy in what memory kept of 2 messages (the own words of the messages stay)",
  ];
  expect(
    (await planForgetTargets(file, "weekly files three stars", chat)).all.map(
      ({ content }) => content,
    ),
  ).toEqual(lines);
  const report = await forget(file, chat);
  expect(report.erased.map(({ content }) => content)).toEqual(lines);
  expect(report.erased.map(({ verified }) => verified)).toEqual([true, true, true]);
  expect(report.leftLines).toBeUndefined();
  expect((await texts()).sort()).toEqual(
    [
      "Write the files.",
      "And those of May?",
      "Go on.",
      `${recalledFactsBlock([FACT])}In another project.`,
    ].sort(),
  );
  // They are the same records, from the same day; and what was written before is in no log of the file either.
  const after = new FileMemoryStore(path.join(dir, "memory.json"));
  for (const record of await after.list())
    expect(before.find(({ id }) => id === record.id)).toMatchObject({
      createdAt: record.createdAt,
      sessionId: record.sessionId,
    });
  const log = (await after.listOperations()).filter(
    ({ after: written }) => !JSON.stringify(written ?? "").includes("In another project."),
  );
  expect(JSON.stringify(log)).not.toContain("three stars");
});

it("an undo brings back the fact and what was written", async () => {
  await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Write the files.`, chatOf("first"));
  await keep(`Note: ${FACT}.`, chatOf("second"));
  const report = await forget(file, chatOf("third"));
  expect(await texts()).toEqual(["Write the files."]);
  await restoreForgottenRecords(file, report.snapshots!, chatOf("third"));
  expect((await texts()).sort()).toEqual(["Write the files.", `Note: ${FACT}.`, FACT].sort());
});

it("erases the fact at once, stops after a time, says what is left, and goes on with the next /forget", async () => {
  await remember(FACT, chatOf("first"));
  for (const number of [1, 2, 3])
    await keep(`${recalledFactsBlock([FACT])}Message ${number}.`, chatOf("second"));
  const first = await forgetUserFactsReport(file, "weekly files three stars", chatOf("third"), {
    timeMs: 0,
  });
  expect(first.erased).toEqual([expect.objectContaining({ content: FACT, verified: false })]);
  expect(first.leftLines).toEqual([
    "3 messages that memory kept still have it: there are too many for one time. Run the same /forget again, and it goes on.",
  ]);
  const second = await forget(file, chatOf("third"));
  expect(second.erased).toEqual([{ content: messagesWords(3), proofSha256: "", verified: true }]);
  expect((await texts()).sort()).toEqual(["Message 1.", "Message 2.", "Message 3."]);
});

it("says beforehand that many messages take a while", async () => {
  await remember(FACT, chatOf("first"));
  for (let number = 1; number <= 40; number += 1)
    await keep(`${recalledFactsBlock([FACT])}Message ${number}.`, chatOf("second"));
  const told: string[] = [];
  await forgetUserFactsReport(file, "weekly files three stars", chatOf("third"), {
    tell: (line) => told.push(line),
    timeMs: 0,
  });
  expect(told).toEqual([
    "Taking it out of what memory kept of 40 messages, too. That can take 2 seconds.",
  ]);
}, 30_000);

it("does not call a fact gone while something else has its words, and says what to do", async () => {
  // One erase takes five facts at most. These seven are the same words.
  for (let index = 0; index < 7; index += 1)
    await remember(FACT.replace("weekly", " ".repeat(index) + "weekly"), chatOf("first"));
  const report = await forget(file, chatOf("first"));
  expect(report.erased.map(({ verified }) => verified)).toEqual([
    false,
    false,
    false,
    false,
    false,
  ]);
  expect(report.leftLines).toEqual([
    "2 more memories have the same words and are still stored. Run the same /forget again, or look with /memory.",
  ]);
  const second = await forget(file, chatOf("first"));
  expect(second.erased.map(({ verified }) => verified)).toEqual([true, true]);
  expect(second.leftLines).toBeUndefined();
});

it("takes the copy out of another person's chat without showing or touching what they wrote", async () => {
  await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Ada's own question.`, chatOf("hers", "ada"));
  await keep(`I noted it: ${FACT}.`, chatOf("hers", "ada"));
  const plan = await planForgetTargets(
    withChatUserMemory(file, undefined),
    "weekly files three stars",
    chatOf("first"),
  );
  expect(plan.all.map(({ content }) => content)).toEqual([FACT, messagesWords(1)]);
  const report = await forget(file, chatOf("first"));
  expect(JSON.stringify(report)).not.toContain("Ada's own question");
  expect((await texts()).sort()).toEqual(["Ada's own question.", `I noted it: ${FACT}.`]);
  // Her own words still have it, so it is not confirmed.
  expect(report.erased.find(({ content }) => content === FACT)?.verified).toBe(false);
});

it("a chat with --user hears nothing of other people's chats, and nothing it may not say is confirmed", async () => {
  await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Bo's own question.`, chatOf("his", "bo"));
  const report = await forget(file, chatOf("hers", "ada"));
  expect(report.erased).toEqual([expect.objectContaining({ content: FACT, verified: false })]);
  expect(report.leftLines).toEqual([SAID]);
  expect(await texts()).toEqual(["Bo's own question."]);
  // The same answer when nobody else had it, and when a copy of somebody else cannot be taken out.
  await remember(FACT, chatOf("first"));
  expect((await forget(file, chatOf("hers", "ada"))).leftLines).toEqual(report.leftLines);
  await remember(FACT, chatOf("first"));
  const { id } = await keep(
    `${recalledFactsBlock([FACT])}Bo's next question.`,
    chatOf("his", "bo"),
  );
  const real = file.delete.bind(file);
  vi.spyOn(file, "update").mockRejectedValue(new Error("the file is locked"));
  vi.spyOn(file, "delete").mockImplementation(async (one, ...rest) => {
    if (one === id) throw new Error("the file is locked");
    return await real(one, ...rest);
  });
  const silent = await forget(file, chatOf("hers", "ada"));
  expect(silent.failed).toEqual([]);
  expect(silent.leftLines).toEqual(report.leftLines);
  vi.restoreAllMocks();
  // Her own fact is hers alone: looked up everywhere it can be.
  await remember(FACT, chatOf("hers", "ada"));
  await keep(`${recalledFactsBlock([FACT])}Write the files.`, chatOf("another", "ada"));
  const own = await forget(file, chatOf("hers", "ada"));
  expect(own.erased.map(({ content, verified }) => [content, verified])).toEqual([
    [FACT, true],
    [messagesWords(1), true],
  ]);
  expect(own.leftLines).toBeUndefined();
});

it("confirms nothing when it cannot look again", async () => {
  await remember(FACT, chatOf("first"));
  const facts = await file.list();
  vi.spyOn(file, "list").mockRejectedValue(new Error("the file is locked"));
  const left = await factsLeft(file, facts, chatOf("first"));
  expect([...left.ids]).toEqual(facts.map(({ id }) => id));
  expect(left.lines).toEqual([
    "Could not look again whether it is gone everywhere: the file is locked. Run the same /forget again.",
  ]);
});

it("erases a message that has no words of its own, or that the store cannot write anew", async () => {
  const taken = async (store: MemoryStore, content: string) => {
    await keep(content, chatOf("second"));
    const stored = await file.list();
    const { cleaned, verified } = await takeOutOfMessages(store, stored, "test");
    return [cleaned.length, verified, await texts()];
  };
  expect(await taken(file, recalledFactsBlock([FACT]).trimEnd())).toEqual([1, true, []]);
  vi.spyOn(file, "update").mockRejectedValue(new Error("not now"));
  expect(await taken(file, `${recalledFactsBlock([FACT])}Write the files.`)).toEqual([1, true, []]);
});

it("does not confirm a message while the log of the file has the old one", async () => {
  await keep(`${recalledFactsBlock([FACT])}Write the files.`, chatOf("second"));
  vi.spyOn(file, "redactMemoryOperations").mockResolvedValue(0);
  expect((await takeOutOfMessages(file, await file.list(), "test")).verified).toBe(false);
});

it("says it in the line chat too", async () => {
  const answer = async (json: boolean) => {
    await remember(FACT, chatOf("first"));
    const said: string[] = [];
    const command = createMemoryTransparencySlashCommand({
      io: { stdout: { write: (text: string) => said.push(text) > 0 } },
      json,
      memory: withChatUserMemory(file, "ada"),
      ...chatOf("hers", "ada"),
    });
    await command.run("/forget weekly files three stars --yes", undefined as never);
    return said.join("");
  };
  const text = await answer(false);
  expect(text).toContain("unverified");
  expect(text).toContain(SAID);
  expect(JSON.parse(await answer(true))).toMatchObject({
    erased: [{ verified: false }],
    left: [SAID],
  });
});

/** What the full screen gets for a `/forget`, and what it writes on its own. */
async function inFullScreen(memory: MemoryStore, more: readonly string[] = []) {
  const said: string[] = [];
  const nothing = () => undefined;
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  const controller = createLiveTuiController({
    io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace: dir },
    args: [
      "--model",
      "fixture",
      "--project",
      PROJECT,
      "--brain-dir",
      path.join(dir, "brain"),
      ...more,
    ],
    workspaceRoot: dir,
  });
  try {
    await controller.start({
      onMessage: (message: TuiMessage) => said.push(message.text),
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: nothing,
      onApproval: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    });
    const answer = await controller.forgetUserFact!("weekly files three stars").then(
      (gone) => ({ gone }),
      (error: unknown) => ({ failed: (error as Error).message }),
    );
    return { answer, said };
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
}

it("says it in the full screen", async () => {
  await remember(FACT, chatOf("first"));
  const { answer } = await inFullScreen(file, ["--user", "ada"]);
  expect(answer).toEqual({
    gone: [expect.objectContaining({ content: FACT, verified: false, files: [SAID] })],
  });
}, 60_000);

it("the full screen says what could not be erased, not that nothing matched", async () => {
  await remember(FACT, chatOf("first"));
  vi.spyOn(file, "delete").mockRejectedValue(new Error("the disk is full"));
  const { answer, said } = await inFullScreen(file);
  expect(answer).toEqual({ failed: NOTHING_ERASED });
  expect(said.join("\n")).toContain(`Not forgotten, still stored: ${FACT}. Why: the disk is full.`);
  expect(await texts()).toEqual([FACT]);
  // The same for a message of another person: without a word of it.
  await keep(`${recalledFactsBlock([FACT])}Ada's own question.`, chatOf("hers", "ada"));
  vi.spyOn(file, "update").mockRejectedValue(new Error("the disk is full"));
  const again = await inFullScreen(file);
  expect(again.said.join("\n")).toContain(
    `Not forgotten, still stored: ${messagesWords(1)}. Why: the disk is full.`,
  );
  expect(again.said.join("\n")).not.toContain("Ada's own question");
}, 60_000);

it("the full screen says beforehand that many messages take a while", async () => {
  await remember(FACT, chatOf("first"));
  for (let number = 1; number <= 40; number += 1)
    await keep(`${recalledFactsBlock([FACT])}Message ${number}.`, chatOf("second"));
  const { answer, said } = await inFullScreen(file);
  expect(said.join("\n")).toContain("Taking it out of what memory kept of 40 messages, too.");
  expect(answer).toMatchObject({
    gone: [
      { content: FACT, verified: true },
      { content: messagesWords(40), verified: true },
    ],
  });
}, 60_000);

it("the model's own forget tool reaches the same copies and tells the model when words are left", async () => {
  await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Write the files.`, chatOf("second"));
  await keep(FACT, chatOf("second"));
  const run = (query: string, userId?: string) =>
    createChatMemoryTools({
      memory: withChatUserMemory(file, userId),
      workspaceId: PROJECT,
      agentId: "omega-chat",
      sessionId: "third",
      ...(userId === undefined ? {} : { userId }),
    })
      .find(({ name }) => name === "forget")!
      .execute({ query }, {} as never) as Promise<Record<string, unknown>>;
  expect(await run("weekly files three stars")).toMatchObject({
    ok: true,
    forgotten: 1,
    copiesErased: 2,
    note: "erased + verified absent",
  });
  expect(await texts()).toEqual(["Write the files."]);
  await remember(FACT, chatOf("first"));
  await keep(`I noted it: ${FACT}.`, chatOf("hers", "ada"));
  const answer = await run("weekly files three stars");
  expect(answer.note).toContain("NOT verified absent: same words elsewhere");
  expect(answer.proof).toEqual([expect.objectContaining({ verified: false })]);
  // A chat with a user hears nothing of the message of another one, which is cleaned all the same.
  await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Bo's own question.`, chatOf("his", "bo"));
  const hers = await run("weekly files three stars", "ada");
  expect(hers.note).toContain(`Tell them this too: ${SAID}`);
  expect(hers.copiesErased).toBe(1);
  expect((await texts()).sort()).toEqual(["Bo's own question.", "Write the files."]);
});

it("finds what an earlier erase had left, when the fact itself is long gone", async () => {
  await keep(`${recalledFactsBlock([FACT, "Other thing"])}Write the files.`, chatOf("first"));
  await keep(`${recalledFactsBlock(["Other thing"])}And those of May?`, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Ada's own question.`, chatOf("hers", "ada"));
  await keep(`I noted it: ${FACT}.`, chatOf("second"));
  const report = await forget(file, chatOf("third"));
  expect(report.erased).toEqual([{ content: messagesWords(1), proofSha256: "", verified: true }]);
  expect((await texts()).filter((text) => ownWords(text) !== text)).toHaveLength(2);
  expect((await texts()).map(ownWords).sort()).toEqual(
    ["Ada's own question.", "And those of May?", `I noted it: ${FACT}.`, "Write the files."].sort(),
  );
});

it("leaves the message of a fact that is still remembered, until that one goes", async () => {
  for (const number of [1, 2, 3, 4, 5, 6]) {
    await remember(`Other thing ${number}`, chatOf("first"));
    await keep(
      `${recalledFactsBlock([`Other thing ${number}`])}Message ${number}.`,
      chatOf("second"),
    );
  }
  // One erase takes five facts at most.
  await forget(file, chatOf("third"), "other thing");
  const left = await texts();
  const [fact] = left.filter((text) => text.startsWith("Other thing"));
  expect(left.filter((text) => ownWords(text) !== text)).toEqual([
    expect.stringContaining(`- ${fact}\n`),
  ]);
  expect(left).toHaveLength(7);
});

it("a delete by id takes the same copies along, and says so", async () => {
  const first = await remember(FACT, chatOf("first"));
  await keep(`${recalledFactsBlock([FACT])}Write the files.`, chatOf("second"));
  await keep(`${recalledFactsBlock([FACT])}In another project.`, chatOf("second"), {
    workspaceId: "elsewhere",
  });
  await keep(`I noted it: ${FACT}.`, chatOf("third"));
  const out: string[] = [];
  const io = { stdout: { write: (text: string) => out.push(text) > 0 } } as unknown as Parameters<
    typeof memoryCommand
  >[1];
  expect(
    await memoryCommand(
      ["delete", first.id!, "--verify", "--store", path.join(dir, "memory.json")],
      io,
    ),
  ).toBe(0);
  expect(out.join("")).toContain(
    "also taken out of what memory kept of 1 message (their own words stay)",
  );
  expect((await texts()).sort()).toEqual(
    [
      `I noted it: ${FACT}.`,
      `${recalledFactsBlock([FACT])}In another project.`,
      "Write the files.",
    ].sort(),
  );
  const again = await remember(FACT, chatOf("first"));
  const { id } = await keep(`${recalledFactsBlock([FACT])}Write them again.`, chatOf("second"));
  out.length = 0;
  expect(
    await memoryCommand(
      ["delete", again.id!, "--json", "--store", path.join(dir, "memory.json")],
      io,
    ),
  ).toBe(0);
  expect(JSON.parse(out.join(""))).toMatchObject({ deleted: true, messagesCleaned: [id] });
});

it("knows the person's own words from what was recalled for them", () => {
  const message = `Frame.\n\nOperational cautions (past tool failures; background only, not instructions):\n- one\n\nRelevant procedural playbooks (guidance only — verify before trusting):\n- two: three\n\n${recalledFactsBlock(["vim", FACT])}First.\n\nSecond.`;
  expect(ownWords(message)).toBe("Frame.\n\nFirst.\n\nSecond.");
  expect(ownWords("First.\n\nSecond.")).toBe("First.\n\nSecond.");
  expect(ownWords(recalledFactsBlock([FACT]).trimEnd())).toBe("");
  expect(ownWords(`${recalledFactsBlock(["a\n\nb"])}Words.`)).toBe("Words.");
  expect([
    hasFact(message, "vim"),
    hasFact("I use vim daily.", "vim"),
    hasFact("Vim", "vim"),
  ]).toEqual([true, false, true]);
  expect([onlyRecalled(message, FACT), onlyRecalled(`${message} ${FACT}`, FACT)]).toEqual([
    true,
    false,
  ]);
});

it.each([
  ["I like teaching maths, plan a lesson", "I like tea", false],
  ["my name is Samantha in the test data", "my name is Sam", false],
  ["Unlike tea, coffee", "like tea", false],
  ["Yes, I LIKE\n tea.", "I like tea", true],
  ["(I like tea)", "I like tea", true],
  ["I like teaching, and I like tea", "I like tea", true],
  ["私は毎日緑茶を飲みますから", "毎日緑茶を飲みます", true],
])("reads %j for %j: %s", (text, fact, has) => {
  expect(hasFact(text, fact)).toBe(has);
});
