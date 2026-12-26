/**
 * The model's `remember` tool also puts a copy of a fact where every team of Omega finds it (society/brain-store.ts). An erase
 * takes it out of there too, in each place where a person can ask for one, and says so when it cannot.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryDurableRunStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { memoryCommand } from "../memory-command.js";
import { openSocietyBrain } from "../society/brain-store.js";
import { withChatUserMemory } from "./chat-user-memory.js";
import { forgetUserFactsReport, type MemoryProjectScope } from "./memory-operator.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { recalledFactsBlock } from "./recalled-facts.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const FACT = "The weekly files start with three stars";
const OTHER = "The monthly sheet opens with bells";
const QUERY = "weekly files three stars";
const PROJECT = "teams";
const CHAT: MemoryProjectScope = { projectId: PROJECT, sessionId: "one", agentId: "omega-chat" };
const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "ok" }),
};
let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-forget-teams-"));
  file = path.join(root, "project", ".omega", "chat-memory.json");
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** What Omega keeps for the teams of every project; `--solo` for those of this one. */
const brain = (...args: string[]) =>
  openSocietyBrain(args, { workspaceRoot: path.join(root, "project") });
const given = async (...args: string[]) =>
  (await brain(...args).recall({ text: "weekly files monthly sheet", limit: 9 })).insights;
/** A fact as the model's `remember` tool saves it, and a second one that stays. */
async function saved(...args: string[]) {
  const tool = createChatMemoryTools({
    memory: withChatUserMemory(new FileMemoryStore(file), undefined),
    workspaceId: PROJECT,
    agentId: "omega-chat",
    sessionId: "one",
    brain: brain(...args),
  }).find(({ name }) => name === "remember")!;
  for (const fact of [FACT, OTHER]) await tool.execute({ fact }, {} as never);
  expect(await given(...args)).toEqual(expect.arrayContaining([FACT, OTHER]));
}
const forget = () =>
  forgetUserFactsReport(withChatUserMemory(new FileMemoryStore(file), undefined), QUERY, CHAT, {
    brain: brain(),
  });

it("takes the copy for the teams along, and only that one", async () => {
  await saved();
  const report = await forget();
  expect(report.erased.map(({ content, verified }) => [content, verified])).toEqual([[FACT, true]]);
  expect(await given()).toEqual([OTHER]);
});

it("takes it along when an earlier erase had left it there, and in a message", async () => {
  await saved();
  const store = new FileMemoryStore(file);
  for (const { id, content } of await store.list()) if (content === FACT) await store.delete(id);
  await store.put({
    scope: "session",
    sessionId: "old",
    workspaceId: PROJECT,
    agentId: "omega-chat",
    content: `${recalledFactsBlock([FACT])}Write the files.`,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { turnRole: "user" },
  });
  await forget();
  expect(await given()).toEqual([OTHER]);
});

it("confirms nothing when it cannot change what the teams are given, and says how to try again", async () => {
  await saved();
  // A folder in the place of the file: it can be neither read nor written.
  const insights = path.join(root, "omega-home", "brain", "insights-brain.json");
  await rm(insights);
  await mkdir(insights);
  const report = await forget();
  expect(report.erased.map(({ content, verified }) => [content, verified])).toEqual([
    [FACT, false],
  ]);
  expect(report.leftLines).toEqual([
    expect.stringMatching(
      /^A team can still be given it: .*save it once more with \/remember, then run the same \/forget\.$/u,
    ),
  ]);
});

it("does so in the full screen", async () => {
  await saved();
  const nothing = () => undefined;
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new FileMemoryStore(file),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: root,
    },
    args: ["--model", "fixture", "--project", PROJECT],
    workspaceRoot: root,
  });
  try {
    await controller.start({
      onMessage: nothing,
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
    expect(await controller.forgetUserFact!(QUERY)).toHaveLength(1);
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  expect(await given()).toEqual([OTHER]);
}, 60_000);

it("does so in the line chat", async () => {
  await saved();
  const quiet = { write: () => true };
  await chatCommand(
    ["--no-tui", "--model", "fixture", "--project", PROJECT, `/forget ${QUERY} --yes`],
    {
      stdout: quiet,
      stderr: quiet,
      provider,
      memory: new FileMemoryStore(file),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: root,
    } as unknown as Parameters<typeof chatCommand>[1],
  );
  expect(await given()).toEqual([OTHER]);
}, 60_000);

it("does so with the model's own forget tool, which tells the model when it could not", async () => {
  const run = (of: ReturnType<typeof brain>) =>
    createChatMemoryTools({
      memory: withChatUserMemory(new FileMemoryStore(file), undefined),
      workspaceId: PROJECT,
      agentId: "omega-chat",
      sessionId: "one",
      brain: of,
    })
      .find(({ name }) => name === "forget")!
      .execute({ query: FACT }, {} as never) as Promise<Record<string, unknown>>;
  await saved();
  expect(await run(brain())).toMatchObject({ ok: true, note: "erased + verified absent" });
  expect(await given()).not.toContain(FACT);
  await saved();
  const answer = await run({
    ...brain(),
    forgetFacts: () => Promise.reject(new Error("the disk is full")),
  });
  expect(answer.note).toContain("NOT verified absent: same words elsewhere");
  expect(answer.note).toContain("Tell them this too: A team can still be given it:");
  expect(answer.proof).toContainEqual(expect.objectContaining({ verified: false }));
});

it.each([[[]], [["--solo"]]])(
  "does so with omega memory delete, for teams with %j",
  async (args) => {
    await saved(...args);
    const { id } = (await new FileMemoryStore(file).list()).find(
      ({ content }) => content === FACT,
    )!;
    const io = { stdout: { write: () => true } } as unknown as Parameters<typeof memoryCommand>[1];
    expect(await memoryCommand(["delete", id, "--verify", "--store", file], io)).toBe(0);
    expect(await given(...args)).toEqual([OTHER]);
  },
);
