/** Facts from memory stand once in front of a message of the full-screen chat, not in its goal nor in the saved chat; an erased one is in no file afterwards. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  InMemoryTraceSink,
} from "@omega/core";
import { SESSION_DIGEST_TAG, SESSION_DIGEST_VERSION } from "@omega/memory";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import type { GoalLoop } from "../goal-loop.js";
import { saveChatPlanFile } from "../plan-file.js";
import { createForgottenText } from "../forgotten-text.js";
import { createLiveTuiController, persistAcceptedConversationMemory } from "./live-controller.js";
import type { TuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const PROJECT = "saved-note";
const KEEP = "Please remember how my boat is called.";
const FORGET = "Please forget what my boat is called.";
const SOURCES = "Collect this web evidence and provide a supported answer.";
const ASK = "Write one line about my boat.";
const READ = "Please read the file of my boat.";
const NEXT = "What is my boat called, do you know?";

/** Looks the memory up and erases it by its id when asked to forget, as a model does. */
class ForgettingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly requests: ModelRequest[] = [];
  answerText = "Done.";
  /** A file that the turn which forgets reads at its end. */
  reads: string | undefined;
  /** Holds the answer to `ASK` back. */
  held: Promise<void> | undefined;
  constructor(private readonly fact: string) {}
  private idOfFact(recalled: unknown): string {
    const { ids, memories } = (typeof recalled === "string" ? JSON.parse(recalled) : recalled) as {
      ids: string[];
      memories: string[];
    };
    return ids[memories.indexOf(this.fact)]!;
  }
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID)
      return { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null}' };
    this.requests.push(request);
    const user = request.messages.filter((message) => message.role === "user").at(-1);
    const tools = request.messages.filter((message) => message.role === "tool");
    const asked = JSON.stringify(user?.content ?? "");
    const calls = asked.includes(FORGET) ? (this.reads === undefined ? 2 : 3) : 1; // the next question only looks it up
    // An answer from one source makes the chat ask once more, in a second pass of the same turn.
    if (JSON.stringify(request.messages).includes("[source-diversity check]"))
      return { content: "Best effort: one source remained." };
    // A goal loop ends when its turns call no tool or say the same twice.
    const looping = asked.includes("autonomous iteration");
    if (looping && tools.length > 0)
      return { content: `${this.answerText} Step ${this.requests.length}.` };
    if (tools.length >= calls || (asked.includes(ASK) && !looping))
      return { content: this.answerText };
    const [name, input] =
      asked.includes(READ) || tools.length === 2
        ? ["file_read", { path: this.reads ?? "" }]
        : asked.includes(SOURCES)
          ? ["web_fetch", { url: "https://fixture.example/source.json" }]
          : asked.includes(KEEP)
            ? ["remember", { fact: this.fact }]
            : tools.length === 0
              ? ["recall", { query: "boat" }]
              : ["forget", { ids: [this.idOfFact(tools[0]!.content)] }];
    return { content: "", toolCalls: [{ id: `call-${tools.length}`, name, arguments: input }] };
  }
  /** Only the first request of a turn waits. */
  private async wait(request: ModelRequest): Promise<void> {
    if (!request.messages.some((message) => message.role === "tool")) await this.held;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = this.answer(request);
    await this.wait(request);
    return response;
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    await this.wait(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
let controller: ChatTuiController | undefined;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-saved-note-"));
  for (const folder of ["project", "home"]) mkdirSync(path.join(root, folder));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home", ".omega"));
  vi.stubEnv("OMEGA_MEMORY_FILE_ENCRYPTION", "false"); // so that the bytes can be searched
});
afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

function filesWith(text: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text))
    .map((file) => path.relative(root, file));
}

function setUp(marker = `Swift${Math.random().toString(36).slice(2, 12)}`): {
  marker: string;
  memory: FileMemoryStore;
  provider: ForgettingProvider;
} {
  const file = path.join(root, "project", ".omega", "chat-memory.json");
  return {
    marker,
    memory: new FileMemoryStore(file, { encryption: false }),
    provider: new ForgettingProvider(`The boat of the user is called ${marker}.`),
  };
}

/** Opens a chat; what it returns submits a line and gives the requests that the chat's model got for it. */
async function open(
  { memory, provider }: ReturnType<typeof setUp>,
  session: string,
): Promise<(text: string) => Promise<ModelRequest[]>> {
  const status: Partial<TuiStatus>[] = [];
  const ignore = (): void => undefined;
  const handlers: TuiEventHandlers = {
    onStatus: (s) => status.push(s),
    ...{ onMessage: ignore, onStreamDelta: ignore, onStreamEnd: ignore, onTool: ignore },
    ...{ onThinking: ignore, onModelOptions: ignore, onSocietyTree: ignore },
    onApproval: ({ id }) => controller!.resolveApproval(id, "once"),
    onExit: ignore,
  };
  const workspaceRoot = path.join(root, "project");
  await controller?.shutdown?.();
  controller = createLiveTuiController({
    io: {
      ...{ provider, memory, workspace: workspaceRoot },
      fetch: async () => Response.json({ source: "fixture" }),
    },
    args: ["--model", "fixture", "--session", session, "--project", PROJECT, "--no-society-auto"],
    workspaceRoot,
  });
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  return async (text) => {
    const [before, asked] = [status.length, provider.requests.length];
    if (text.startsWith("/")) controller!.dispatchSlash!(text);
    else controller!.submit(text);
    await vi.waitFor(
      () => {
        expect(status.slice(before).some((s) => s.busy === true)).toBe(true);
        expect(status.at(-1)?.busy).toBe(false);
      },
      { timeout: 20_000 },
    );
    return provider.requests.slice(asked);
  };
}

/** The goal lines that a request puts in front of the conversation. */
const goal = (request: ModelRequest | undefined): string[] =>
  request!.messages
    .map((message) => String(message.content))
    .filter((content) => content.startsWith("[ANCHOR:GOAL]"));

/** The copy that `remember` gives the shared brain. */
const BRAIN = path.join("home", ".omega", "brain", "insights-brain.json");
const MEMORY = path.join("project", ".omega", "chat-memory.json");

it("erases a memory for good in the turn whose request carried it", async () => {
  const chat = setUp();
  const { marker, memory } = chat;
  const say = await open(chat, "saved-note");
  await say(KEEP);
  expect(filesWith(marker)).toEqual(expect.arrayContaining([BRAIN, MEMORY]));
  const [first] = await say(FORGET);
  expect(JSON.stringify(first!.messages)).toContain(marker); // the turn's request carried it
  const notes = (await memory.list()).map((record) => record.content);
  expect(notes).not.toContain(FORGET); // the turn that erased something is in the chat only
  expect(notes.filter((text) => text.includes(marker))).toEqual([]);
  const next = await say(NEXT);
  expect(next).toHaveLength(2);
  expect(JSON.stringify(next[0]!.messages)).toContain(NEXT);
  expect(next[1]!.messages.some((m) => m.role === "tool" && m.name === "recall")).toBe(true);
  expect(JSON.stringify(next)).not.toContain(marker);
  await controller!.shutdown?.();
  expect(filesWith(marker)).toEqual([]);
}, 60_000);

it("keeps one note of the typed line in a turn of two passes", async () => {
  const chat = setUp();
  const requests = await (await open(chat, "two-passes"))(SOURCES);
  expect(JSON.stringify(requests.at(-1)!.messages)).toContain("[source-diversity check]");
  const notes = (await chat.memory.list()).map((record) => record.content);
  expect(notes.filter((text) => text === SOURCES)).toHaveLength(1);
  expect(notes.join()).not.toContain("[source-diversity check]");
}, 60_000);

it("saves neither the message nor the answer of a turn that erased a memory", async () => {
  const chat = setUp();
  const { marker, memory, provider } = chat;
  let say = await open(chat, "erased");
  await say(KEEP);
  provider.answerText = `I have forgotten that your boat is called ${marker}.`;
  await say(`${FORGET} It was called ${marker}.`);
  provider.answerText = "Done.";
  expect(JSON.stringify(await memory.list())).not.toContain(marker);
  say = await open(chat, "another-chat");
  expect(JSON.stringify(await say(NEXT))).not.toContain(marker);
  await controller!.shutdown?.();
  // What was said stays in the first chat itself.
  const others = filesWith(marker).filter((file) => !file.includes("chat-sessions"));
  expect(others).toEqual([]);
}, 90_000);

it.each(["/forget", "/rollback"])(
  "saves neither the message nor the answer when %s erases while the answer is on its way",
  async (command) => {
    const chat = setUp();
    const { marker, memory, provider } = chat;
    const say = await open(chat, "still-running");
    await say(KEEP);
    let erased = (await memory.list()).find((record) => record.content.includes(marker))!;
    if (command === "/rollback") {
      const { id: _, ...rule } = erased;
      erased = await memory.put({ ...rule, content: "Paint the boat.", tags: ["convention"] });
    }
    // The erase itself writes this one again without the erased sentence.
    const { id: sourceId, content: text, ...rest } = erased;
    const sea = "The sea is calm.";
    const sentences = [
      { text, sourceId },
      { text: sea, sourceId: "another" },
    ];
    await memory.put({
      ...{ ...rest, scope: "session", sessionId: "earlier", kind: "episodic" },
      ...{ content: `${text}\n${sea}`, tags: [SESSION_DIGEST_TAG] },
      metadata: {
        sessionDigest: {
          ...{ version: SESSION_DIGEST_VERSION, sessionId: "earlier", turnCount: 2, sentences },
        },
      },
    });
    let release = (): void => undefined;
    provider.held = new Promise((resolve) => {
      release = resolve;
    });
    provider.answerText = `Your boat is called ${marker}.`;
    const before = provider.requests.length;
    const line = `${ASK} It is called ${marker}.`;
    const turn = say(line);
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
      timeout: 20_000,
    });
    if (command === "/forget") {
      const forgotten = await controller!.forgetUserFact!(marker);
      expect(JSON.stringify(forgotten)).toContain(marker);
    } else controller!.dispatchSlash!(`/rollback ${erased.id}`);
    await vi.waitFor(async () =>
      expect((await memory.list()).map((record) => record.id)).not.toContain(erased.id),
    );
    release();
    await turn;
    const notes = async (): Promise<string[]> => (await memory.list()).map((r) => r.content);
    if (command === "/forget") expect(await notes()).toContain(sea);
    expect(await notes()).not.toContain(line);
    expect(await notes()).not.toContain(provider.answerText);
    if (command === "/forget") expect(filesWith(marker)).not.toContain(MEMORY);
    provider.answerText = "Done.";
    await say("Please write a line about the sea.");
    expect(await notes()).toContain("Please write a line about the sea."); // the next turn is saved again
  },
  60_000,
);

it("saves the objective of /goal run once, and nothing of the loop after /forget", async () => {
  const chat = setUp();
  const { marker, memory, provider } = chat;
  const say = await open(chat, "goal-loop");
  await say(KEEP);
  const releases: (() => void)[] = [];
  const hold = (): void => {
    provider.held = new Promise((resolve) => releases.push(resolve));
  };
  const reached = (iteration: number): Promise<void> =>
    vi.waitFor(
      () =>
        expect(JSON.stringify(provider.requests.at(-1)!.messages)).toContain(
          `autonomous iteration ${iteration} of`,
        ),
      { timeout: 20_000 },
    );
  const notes = async (): Promise<string[]> => (await memory.list()).map((r) => r.content);
  const objective = `${ASK} It is called ${marker}.`;
  provider.answerText = `Your boat is called ${marker}.`;
  hold();
  controller!.dispatchSlash!(`/goal run ${objective} --max-iterations 4`);
  await reached(1);
  hold();
  releases[0]!();
  await reached(2);
  hold();
  releases[1]!();
  await reached(3);
  expect((await notes()).filter((text) => text === objective)).toHaveLength(1);
  expect((await notes()).filter((text) => text.includes("autonomous iteration"))).toEqual([]);
  expect(JSON.stringify(await controller!.forgetUserFact!(marker))).toContain(marker);
  const holding = async (): Promise<string[]> =>
    (await memory.list()).filter((r) => r.content.includes(marker)).map((r) => r.id);
  const left = await holding();
  const goalLine = "the running goal still uses it; /goal stop ends it";
  expect(controller!.forgetStillUsed!(marker, [])).toEqual([goalLine]);
  expect(controller!.forgetStillUsed!("harbour", [])).toEqual([]);
  const step = { id: 1, title: "Start", intent: "start", reversible: true, reversibility: "yes" };
  const plan = {
    kind: "omega-chat-plan/v0",
    goal: objective,
    steps: [{ ...step, risk: "low" }],
  } as const;
  const file = (await saveChatPlanFile(plan, "goal-loop", path.join(root, "project")))!;
  const planLine = `the plan file still holds it; /forget does not change that file: ${file}`;
  expect(controller!.forgetStillUsed!(marker, [])).toEqual([goalLine, planLine]);
  provider.held = undefined;
  releases[2]!();
  await reached(4);
  const { goalLoop } = controller as unknown as { goalLoop: GoalLoop };
  await vi.waitFor(() => expect(goalLoop.isActive()).toBe(false), { timeout: 20_000 });
  expect(controller!.forgetStillUsed!(marker, [])).toEqual([planLine]); // the loop is over
  controller!.dispatchSlash!(`/goal Paint ${marker}`);
  await vi.waitFor(() =>
    expect(controller!.forgetStillUsed!(marker, [])).toEqual([
      "the active goal still uses it; /goal clear ends it",
      planLine,
    ]),
  );
  controller!.dispatchSlash!("/goal clear");
  await vi.waitFor(() => expect(controller!.forgetStillUsed!(marker, [])).toEqual([planLine]));
  expect(await holding()).toEqual(left); // neither the running iteration nor the one after it
  provider.answerText = "Done.";
  await say("Please write a line about the sea.");
  expect(await notes()).toContain("Please write a line about the sea.");
}, 90_000);

it("saves what the person ingests and remembers after /forget, and still not what the model says", async () => {
  const chat = setUp();
  const { marker, memory, provider } = chat;
  const say = await open(chat, "own-saves");
  await say(KEEP);
  expect(await controller!.forgetUserFact!(marker)).not.toEqual([]);
  const contents = async (): Promise<string[]> => (await memory.list()).map((r) => r.content);
  const ingest = async (name: string, text: string): Promise<void> => {
    const file = path.join(root, "project", name);
    writeFileSync(file, text);
    controller!.dispatchSlash!(`/ingest ${file}`);
    await vi.waitFor(async () => expect((await contents()).join("\n")).toContain(text), {
      timeout: 10_000,
    });
  };
  await ingest("harbour.txt", "The harbour opens at six.");
  await ingest("paint.txt", `Paint ${marker} in spring.`);
  provider.answerText = `${marker} sails at noon.`;
  await say(ASK);
  await ingest("ropes.txt", `The boat ${marker} needs new ropes.`);
  expect((await contents()).join("\n")).not.toContain("sails at noon");
  expect(await controller!.undoForgetUserFact!()).not.toEqual([]);
  expect(await contents()).toContain(`The boat of the user is called ${marker}.`);
}, 60_000);

it("names a fact once in the first request, not in the goal nor in the saved chat", async () => {
  const chat = setUp();
  const { marker, provider } = chat;
  await (await open(chat, "first"))(KEEP);
  let say = await open(chat, "second");
  const [first] = await say(ASK);
  expect(JSON.stringify(first!.messages).split(marker)).toHaveLength(2); // once in the whole request
  expect(goal(first)).toEqual([`[ANCHOR:GOAL] ${ASK}`]);
  const [second] = await say("Please make that line shorter.");
  expect(goal(second)).toEqual(goal(first));
  await say(FORGET);
  say = await open(chat, "second");
  const asked = provider.requests.length;
  const [again] = await say(ASK);
  expect(JSON.stringify(again!.messages)).toContain(FORGET); // the same chat, with its earlier turns
  expect(JSON.stringify(provider.requests.slice(asked))).not.toContain(marker);
  await controller!.shutdown?.();
  expect(filesWith(marker)).toEqual([]);
  expect(filesWith("Known facts about the user")).toEqual([]);
}, 90_000);

it.each([
  ["a typed line", [ASK], ASK],
  ["a command that sends a prompt", ["/review"], "Review the current working tree"],
  ["/retry", [ASK, "/retry"], ASK],
  ["a message with an image", [`${ASK} IMAGE`], ASK],
])(
  "keeps the text that is sent as the goal from the first request on, for %s",
  async (_what, lines, expected) => {
    writeFileSync(
      path.join(root, "project", "boat.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const say = await open(setUp(), "goal");
    let first: ModelRequest | undefined;
    for (const line of lines)
      [first] = await say(line.replace("IMAGE", path.join(root, "project", "boat.png")));
    const image = JSON.stringify(first!.messages).includes('"type":"image"');
    expect(image).toBe(lines[0]!.includes("IMAGE")); // the picture itself went with the message
    expect(goal(first)).toHaveLength(1);
    expect(goal(first)[0]).toContain(`[ANCHOR:GOAL] ${expected}`);
    const [second] = await say("Please make that line shorter.");
    expect(goal(second)).toEqual(goal(first));
  },
  60_000,
);

/** The loop has one iteration; `/retry` is typed while it runs and is sent after it, as the App does. */
it.each([false, true])(
  "saves no prompt of a goal loop for a /retry that waited until the loop was over (after /forget: %s)",
  async (forget) => {
    const chat = setUp("Zephyr"); // a name without a digit
    const { marker, memory, provider } = chat;
    const say = await open(chat, `goal-retry-${forget}`);
    await say(KEEP);
    let release = (): void => undefined;
    provider.held = new Promise((resolve) => {
      release = resolve;
    });
    provider.answerText = `Your boat is called ${marker}.`;
    const before = provider.requests.length;
    controller!.dispatchSlash!(`/goal run ${ASK} It is called ${marker}. --max-iterations 1`);
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
      timeout: 20_000,
    });
    const { goalLoop, turnQueue } = controller as unknown as {
      goalLoop: GoalLoop;
      turnQueue: TuiTurnQueue;
    };
    controller!.dispatchSlash!("/retry");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1), { timeout: 20_000 });
    if (forget) expect(JSON.stringify(await controller!.forgetUserFact!(marker))).toContain(marker);
    provider.held = undefined;
    release();
    await vi.waitFor(() => expect(goalLoop.isActive()).toBe(false), { timeout: 20_000 });
    const texts = async (): Promise<string[]> => (await memory.list()).map((r) => r.content);
    const turns = (): string[] =>
      readFileSync(path.join(root, "project", ".omega", "trajectories.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.includes(marker));
    const [holding, recorded] = [
      (await texts()).filter((text) => text.includes(marker)),
      turns().length,
    ];
    const waited = turnQueue.shiftNext()!.payload;
    expect(waited).toContain("autonomous iteration 1 of at most 1");
    expect(await say(waited)).not.toHaveLength(0);
    expect((await texts()).filter((text) => text.includes("autonomous iteration"))).toEqual([]);
    if (forget) {
      expect((await texts()).filter((text) => text.includes(marker))).toEqual(holding);
      expect(turns()).toHaveLength(recorded);
    } else expect((await texts()).join()).toContain(provider.answerText); // the answer, as before
  },
  60_000,
);

it("keeps what the person typed as the note of a command's prompt that waited in the queue", async () => {
  const chat = setUp("Zephyr");
  const { marker, memory, provider } = chat;
  const say = await open(chat, "queued-command");
  await say(KEEP);
  const line = `${ASK} It is called ${marker}.`;
  let release = (): void => undefined;
  provider.held = new Promise((resolve) => {
    release = resolve;
  });
  const before = provider.requests.length;
  const turn = say(line);
  await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
    timeout: 20_000,
  });
  const { turnQueue } = controller as unknown as { turnQueue: TuiTurnQueue };
  controller!.dispatchSlash!("/retry");
  await vi.waitFor(() => expect(turnQueue.size()).toBe(1), { timeout: 20_000 });
  await controller!.forgetUserFact!(marker);
  provider.held = undefined;
  release();
  await turn;
  expect(filesWith(marker)).not.toContain(MEMORY);
  const waited = turnQueue.shiftNext()!.payload;
  expect(waited).toBe(line);
  await say(waited); // the message from before the erase, sent once more
  expect((await memory.list()).map((r) => r.content)).not.toContain(line);
  expect(filesWith(marker)).not.toContain(MEMORY);
  await say(`Paint ${marker} green, please.`); // a new message
  expect((await memory.list()).map((r) => r.content)).toContain(`Paint ${marker} green, please.`);
}, 60_000);

it("saves no lesson with the forgotten text from a tool that fails after the erase", async () => {
  const chat = setUp("Zephyr");
  const { marker, memory, provider } = chat;
  const lessons = async (): Promise<string[]> =>
    (await memory.list()).map((r) => r.content).filter((text) => text.startsWith("AVOID"));
  const say = await open(chat, "failing-tool");
  provider.reads = "oars/Willow.txt";
  await say(READ);
  await vi.waitFor(async () => expect((await lessons()).join()).toContain("Willow")); // as before
  await say(KEEP);
  provider.reads = `boats/${marker}.txt`;
  const asked = await say(FORGET);
  expect(JSON.stringify(asked.at(-1)!.messages)).toContain(`boats/${marker}.txt`); // it was read, and failed
  await say(READ); // and once more in a later turn
  await controller!.shutdown?.();
  expect((await lessons()).filter((text) => text.includes(marker))).toEqual([]);
  expect(await lessons()).toHaveLength(1);
}, 60_000);

it.each([
  ["Paint Zephyr", "It is painted.", ["It is painted."]],
  ["Paint the boat", "Zephyr is painted.", ["Paint the boat"]],
  ["Paint the boat", "It is painted.", ["Paint the boat", "It is painted."]],
])(
  "leaves out only the one of message and answer that holds it: %s / %s",
  async (userText, assistantText, kept) => {
    const { memory } = setUp();
    const forgotten = createForgottenText();
    forgotten.erased([{ content: "My boat is called Zephyr" }]);
    forgotten.turnStarts();
    const agent = {
      id: CHAT_AGENT_ID,
      memory: { writeUserMessages: true, writeAssistantMessages: true },
    };
    const records = await persistAcceptedConversationMemory({
      ...{ memory: forgotten.store(memory), trace: new InMemoryTraceSink(), agent: agent as never },
      ...{ sessionId: "s", userText, assistantText, runId: "r", traceId: "t" },
    });
    expect(records.map((record) => record.content)).toEqual(kept);
    expect((await memory.list()).map((record) => record.content).sort()).toEqual([...kept].sort());
  },
);
