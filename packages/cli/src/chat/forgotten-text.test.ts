/** Every automatic writer of a chat, against a memory that was just forgotten. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  persistAutomaticConversationMemoryRecord,
  recordOperationalLesson,
} from "@omega/core";
import { SESSION_DIGEST_TAG, SESSION_DIGEST_VERSION, verifiablyDeleteMemory } from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordClosedLoopActionEpisode } from "../living-memory-hook.js";
import type { BrainContribution, SocietyBrain } from "../society/brain.js";
import {
  createForgottenText,
  type ForgottenText,
  isForgottenTextRefusal,
  holdsForgotten,
  skipForgottenText,
} from "./forgotten-text.js";
import { learnConvention } from "./learning-workflow.js";
import { createLivingMemoryCoordinator } from "./living-memory-bridge.js";
import {
  forgetUserFactsReport,
  rememberVerifiedUserFact,
  restoreForgottenRecords,
} from "./memory-operator.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";

const FACT = "My boat is called Zephyr"; // a name without a digit, and in small part of what is saved below
const SCOPE = { projectId: "p", sessionId: "s", agentId: "chat" };

let root: string;
let forgotten: ForgottenText;
let inner: InMemoryMemoryStore;
let memory: InMemoryMemoryStore;
let learned: BrainContribution[];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-forgotten-text-"));
  forgotten = createForgottenText();
  inner = new InMemoryMemoryStore();
  memory = forgotten.store(inner);
  learned = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (): string => path.join(root, "trajectories.jsonl");
const brain = (): SocietyBrain =>
  forgotten.brain({
    dir: root,
    shared: false,
    recall: async () => ({
      insights: [],
      verifiedSolutions: [],
      decompositions: [],
      toolNames: [],
    }),
    contribute: async (item) => {
      learned.push(item);
      return { written: true };
    },
  });
const turn = (goal: string, lessons: string[] = []) => ({
  ...{ workspace: root, goal, model: "m", toolsUsed: [], filesChanged: [], lessons },
  ...{
    verifyVerdict: "unverified" as const,
    status: "completed" as const,
    durationMs: 1,
    sessionId: "s",
  },
});
const note = (content: string) => ({
  ...{ scope: "session" as const, agentId: "chat", workspaceId: "p", sessionId: "s", content },
  ...{ tags: ["conversation", "assistant"], importance: 0.4 },
});

/** What each writer of a chat saves for a text; a refused write must not break its caller. */
const writers: Record<string, (text: string) => Promise<unknown>> = {
  "the lesson of a failed tool": (text) =>
    recordOperationalLesson(memory, {
      ...{
        content: `AVOID: command \`file_read\` FAILED with error \`${text}\``,
        tags: ["failure"],
      },
      ...{ importance: 0.9, agentId: "chat", workspaceId: "p", metadata: { error: text } },
    }).catch(() => undefined),
  "the notes of the runtime and of an accepted answer": (text) =>
    persistAutomaticConversationMemoryRecord({
      ...{ memory, trace: new InMemoryTraceSink(), traceId: "t", runId: "r", record: note(text) },
    }).catch(() => undefined),
  "the project note of line mode": (text) =>
    checkpointCompletedTurn({
      ...{
        history: [],
        sessionStore: new InMemoryDurableRunStore(),
        sessionRecordId: "none",
        memory,
      },
      ...{
        agentId: "chat",
        projectId: "p",
        sessionId: "s",
        runId: "r",
        transcriptUserContent: text,
      },
      ...{ userInputForMemory: text, assistantContent: "ok" },
    }),
  "the episode of a task": (text) =>
    createLivingMemoryCoordinator({ memory, projectId: "p", agentId: "chat" }).captureTaskEpisode({
      ...{
        goal: `Rewrite the whole log book for ${text}`,
        status: "completed",
        verifyVerdict: "pass",
      },
      ...{ toolsUsed: ["file_edit"], filesChanged: ["log.md"], lessons: [], sessionId: "s" },
    }),
  "the action episode of line mode": (text) =>
    recordClosedLoopActionEpisode({
      ...{
        memory,
        enabled: true,
        task: "Rewrite the log book",
        agentId: "chat",
        sessionId: "s",
        summary: text,
      },
      tenant: {
        scope: "workspace",
        workspaceId: "p",
        agentId: "chat",
        sessionId: "s",
        strict: false,
      },
      outcome: "success",
    }),
  "what /dream makes of older memories": (text) =>
    memory
      .put({ ...note(text), scope: "workspace", tags: ["user-fact"], metadata: { dreamId: "d" } })
      .catch(() => undefined),
  "a change to the text of a memory": async (text) => {
    const { id } = await inner.put(note("An older note"));
    await memory.update(id, { content: text }).catch(() => undefined);
  },
  "the record of a turn": (text) =>
    forgotten
      .turnRecords(
        createTrajectDbBridge({
          workspaceRoot: root,
          storePath: file(),
          env: {},
          autoDetect: false,
        }),
      )
      .recordTurn(turn("Write the log", [text]))
      .catch(() => undefined),
  "the shared brain after a society turn": (text) =>
    brain().contribute({
      ...{ goal: "Write the log", artifact: text, insight: text, executionVerified: false },
      provenance: { source: "society-chat" },
    }),
};

async function saved(): Promise<string> {
  let turns = "";
  try {
    turns = readFileSync(file(), "utf8");
  } catch {}
  return JSON.stringify([await inner.list(), turns, learned]);
}

const erase = async (query = "boat Zephyr"): Promise<void> => {
  await rememberVerifiedUserFact(memory, FACT, SCOPE, "user");
  const { erased } = await forgetUserFactsReport(memory, query, SCOPE);
  expect(erased).toHaveLength(1);
  forgotten.erased(erased);
};

/** Something to wait for until it is let go. */
function gate(): { readonly passed: Promise<void>; open(): void } {
  let open = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, open };
}

/** Work that has begun and goes on with `rest` once it is told to end. */
function begun<T>(rest: () => Promise<T>): { end(): Promise<T> } {
  const { passed, open } = gate();
  const work = forgotten.task(async () => {
    await passed;
    return await rest();
  });
  return { end: () => (open(), work) };
}

describe.each(Object.entries(writers))("%s", (_name, write) => {
  it("is saved as before when nothing was erased", async () => {
    await write("The mast of Zephyr is green");
    expect(await saved()).toContain("Zephyr");
  });

  it("does not bring back what was forgotten, in this turn and in later ones", async () => {
    await erase();
    await write("The mast is green");
    expect(await saved()).not.toContain("mast"); // the turn in which it was erased: it may say it in other words
    forgotten.turnStarts("Go on, please.");
    await write("The mast of Zephyr is green");
    expect(await saved()).not.toContain("Zephyr");
    await write("The sail is white");
    expect(await saved()).toContain("The sail is white");
    forgotten.turnStarts("Zephyr is my boat, after all.");
    await write("The mast of Zephyr is green");
    expect(await saved()).toContain("Zephyr"); // the person said it again
  });

  it("saves nothing for a task that began before everything was deleted, and all for a later one", async () => {
    const before = begun(() => write("The mast is green"));
    await forgotten.deletingAll(async () => true);
    await before.end();
    expect(await saved()).not.toContain("mast");
    await begun(() => write("The mast is red")).end();
    expect(await saved()).toContain("The mast is red");
  });
});

describe("what a person saves on purpose", () => {
  it("is saved in the turn that erased something", async () => {
    await erase();
    await rememberVerifiedUserFact(memory, "My boat is called Zephyr Two", SCOPE, "tool");
    await learnConvention({
      ...{ memory, agentId: "chat", projectId: "p", sessionId: "s", runId: "r" },
      correction: { convention: "always write Zephyr in capitals", prompt: "x", via: "lead-in" },
    });
    expect((await inner.list()).map((record) => record.content).sort()).toEqual([
      "My boat is called Zephyr Two",
      "always write Zephyr in capitals",
    ]);
  });

  it("comes back with /forget undo, also what was made from it, and is saved as before then", async () => {
    await rememberVerifiedUserFact(memory, FACT, SCOPE, "user");
    await memory.put({ ...note(`Lesson: ${FACT}`), scope: "workspace", tags: ["lesson"] });
    const { erased, snapshots } = await forgetUserFactsReport(memory, "Zephyr", SCOPE);
    forgotten.erased(erased, "Zephyr");
    expect(await inner.list()).toEqual([]);
    forgotten.states(snapshots!);
    expect(await restoreForgottenRecords(memory, snapshots!, SCOPE)).toMatchObject({ failed: [] });
    expect(await inner.list()).toHaveLength(2);
    forgotten.turnStarts();
    await writers["the record of a turn"]!("The mast of Zephyr is green");
    expect(readFileSync(file(), "utf8")).toContain("Zephyr");
  });
});

it("does not take a message for a new statement that was sent before, or waited, when it was erased", async () => {
  const write = writers["the lesson of a failed tool"]!;
  forgotten.turnStarts("Paint Zephyr");
  await erase();
  forgotten.erased([], undefined, ["Clean Zephyr"]);
  for (const text of ["Paint Zephyr", " Clean Zephyr "]) {
    forgotten.turnStarts(text);
    await write("no Zephyr.txt");
  }
  expect(await saved()).not.toContain("Zephyr");
});

describe("the person says it again", () => {
  const lesson = async (text: string): Promise<boolean> => {
    await writers["the lesson of a failed tool"]!(text);
    return (await saved()).includes(text);
  };
  it.each([
    ["My boat is called Zephyr", "Zephyr", "Zephyr is my boat.", "Your boat is called Zephyr."],
    ["The staging port is 5439", "port", "Use 5439 again.", "The staging port is 5439."],
    ["I like tea", "tea", "I would like some tea.", "Now I like tea."],
  ])("in other words, and all of it is saved again: %s", async (fact, query, typed, answer) => {
    forgotten.erased([{ content: fact }], query);
    forgotten.turnStarts();
    expect(await lesson(answer)).toBe(false);
    forgotten.turnStarts(typed);
    expect(await lesson(typed)).toBe(true);
    expect(await lesson(answer)).toBe(true);
  });
  it.each([
    ["My boat is called Zephyr", "boat", "What is my boat called?", "Your boat is called Zephyr."],
    [
      "The staging port of the billing server is 5439",
      "5439",
      "What is the staging port of the billing server?",
      "It is 5439.",
    ],
    [
      "The password of the old staging server is swordfish",
      "swordfish",
      "What is the password of the old staging server?",
      "The password of the old staging server is swordfish.",
    ],
    [
      "Willow is moored in Lisbon",
      "",
      "Find flights to Lisbon.",
      "Willow is moored in the port of Lisbon.",
    ],
    ["Zephyr is moored in Lisbon", "Zephyr", "Find flights to Lisbon.", "Zephyr is moored there."],
  ])(
    "not by a question about it, which is saved itself: %s",
    async (fact, query, typed, answer) => {
      forgotten.erased([{ content: fact }], query);
      forgotten.turnStarts(typed);
      expect(await lesson(typed)).toBe(true);
      expect(await lesson(answer)).toBe(false);
    },
  );
});
it("takes the names from the fact, not from a lesson that was erased with it", async () => {
  await rememberVerifiedUserFact(memory, FACT, SCOPE, "user");
  const lesson = "The boat is called Zephyr. The project uses TypeScript and Postgres on 5432.";
  await inner.put({ ...note(lesson), scope: "workspace", tags: ["lesson"] });
  const { erased } = await forgetUserFactsReport(memory, "Zephyr", SCOPE);
  expect(erased).toHaveLength(2);
  forgotten.erased(erased, "Zephyr");
  forgotten.turnStarts();
  const write = writers["the lesson of a failed tool"]!;
  for (const text of ["no Zephyr.txt", "The project uses TypeScript, Postgres 5432 and Zephyr"])
    await write(text);
  expect(await saved()).not.toContain("Zephyr");
  await write("TypeScript found no Postgres on 5432");
  expect(await saved()).toContain("no Postgres");
  forgotten.turnStarts("Zephyr is my boat."); // said again: the lesson does not hold it back either
  await write(lesson);
  expect(await saved()).toContain("The boat is called Zephyr");
});

it("tells a lesson from a fact also when the person said yes to the list that was shown", async () => {
  await rememberVerifiedUserFact(inner, FACT, SCOPE, "slash-remember");
  const lesson = `Lesson: ${FACT}`;
  await inner.put({ ...note(lesson), scope: "workspace", tags: ["lesson"] });
  const list = inner.list.bind(inner); // every read of a memory file gives new objects
  inner.list = async (...args) => structuredClone(await list(...args));
  const shown = await inner.list();
  const { erased } = await forgetUserFactsReport(memory, "Zephyr", SCOPE, shown);
  expect(erased.map(({ content, derived }) => [content, derived])).toEqual(
    expect.arrayContaining([
      [FACT, undefined],
      [lesson, true],
    ]),
  );
  expect(erased).toHaveLength(2);
});

it("gives a member of a store that cannot change as it is", () => {
  const close = (): void => undefined;
  const store = Object.defineProperty(new InMemoryMemoryStore(), "close", { value: close });
  expect((forgotten.store(store) as unknown as { close: unknown }).close).toBe(close);
});

it("is quick with a long text", () => {
  const log =
    "2026-01-02 GET /boats/Zephyr took 5439 ms on Lisbon-7.\n".repeat(2_000) + "\n".repeat(20_000);
  const started = performance.now();
  forgotten.erased([{ content: `${log}Zephyr` }]);
  forgotten.turnStarts("Go on, please.");
  forgotten.turnStarts(log);
  expect(performance.now() - started).toBeLessThan(5_000);
}, 120_000);

it("leaves no forgotten text in the trace of a refused write", async () => {
  await erase();
  forgotten.turnStarts();
  const trace = new InMemoryTraceSink();
  const ids = { traceId: "t", runId: "r" };
  const record = note("Zephyr is green");
  const accept = { memory, trace, ...ids, record, isCurrent: () => true };
  expect(await skipForgottenText(persistAutomaticConversationMemoryRecord(accept))).toBeUndefined();
  expect(JSON.stringify(trace.events)).not.toContain("Zephyr");
});
it("goes by the words of /forget too, and names no text when it refuses", async () => {
  await rememberVerifiedUserFact(memory, "the cat is called minka", SCOPE, "user");
  const { erased } = await forgetUserFactsReport(memory, "minka", SCOPE);
  forgotten.erased(erased, "minka");
  forgotten.turnStarts();
  const error: unknown = await memory
    .put(note("Feed minka the cat"))
    .catch((reason: unknown) => reason);
  expect(isForgottenTextRefusal(error)).toBe(true);
  expect(String(error)).not.toContain("minka");
  expect(JSON.stringify(error)).not.toContain("minka");
});

it("takes no text of the model, a tool or a file for the person's own words", async () => {
  await erase();
  forgotten.turnStarts("Go on, please.");
  await rememberVerifiedUserFact(memory, "The boat Zephyr is green", SCOPE, "tool"); // saved, but the person did not say it
  await writers["the lesson of a failed tool"]!("no Zephyr.txt");
  expect(await saved()).not.toContain("AVOID");
  forgotten.states([{ content: "The boat Zephyr is green" }]); // /remember
  await writers["the lesson of a failed tool"]!("no Zephyr.txt");
  expect(await saved()).toContain("AVOID");
});

it("leaves out one note only, and line mode does not call it a failure", async () => {
  await erase();
  forgotten.turnStarts();
  const refused = await writers["the project note of line mode"]!("Paint Zephyr");
  expect(refused).toMatchObject({ memoryRecorded: false, memorySkipped: true });
  expect(refused).not.toHaveProperty("memoryWarning");
  expect(await writers["the project note of line mode"]!("Paint the fence")).toMatchObject({
    memoryRecorded: true,
  });
});

it.each(Object.keys(writers))(
  "lets a write wait for an erase that still runs: %s",
  async (name) => {
    let end = (): void => undefined;
    const work = forgotten.erasing(async () => {
      await new Promise<void>((resolve) => (end = resolve));
      await erase();
    });
    forgotten.turnStarts(); // the turn it was typed beside is over
    const write = writers[name]!("no Zephyr.txt").catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await saved()).not.toContain("no Zephyr.txt");
    end();
    await work;
    await write;
    expect(await saved()).not.toContain("no Zephyr.txt");
  },
);
it("goes on when an erase fails", async () => {
  await forgotten.erasing(() => Promise.reject(new Error("busy"))).catch(() => undefined);
  await writers["the lesson of a failed tool"]!("no Zephyr.txt");
  expect(await saved()).toContain("no Zephyr.txt");
});

it("keeps each chat to itself", async () => {
  await erase();
  const other = createForgottenText().store(inner); // another person, in another chat with the same memory
  await other.put(note("The mast of Zephyr is green"));
  expect(await saved()).toContain("Zephyr");
});

describe("a forgotten fact in another text", () => {
  const facts: [fact: string, query: string, holding: string[], other: string[]][] = [
    [
      "I like tea",
      "tea",
      ["You like tea.", "i like TEA!"],
      ["The team met.", "Steam is hot.", "Make tea for the guests.", "The teapot is blue."],
    ],
    [
      "The staging port is 5439",
      "port",
      ["psql -p 5439", "Staging uses that port.", "the STAGING port is 5439"],
      ["The server listens on port 3000.", "Export the report.", "Line 543 fails."],
    ],
    [
      "My boat is called Zephyr",
      "boat",
      ["No such file: boats/Zephyr.txt", "zephyr sails", "My boat is called zephyr"],
      ["Clean the boat.", "She called my office.", "Zephyrs are winds."],
    ],
    [
      "my name is nikhil",
      "my name",
      ["Dear Nikhil,", "nikhil/notes.md"],
      ["Rename the file.", "The name of the file is a.txt."],
    ],
    [
      "The user moved to Oslo in 2024",
      "",
      ["Trains from Oslo", "The user moved to oslo in 2024"],
      ["Copyright 2024", "The user moved the file.", "Oslobodjenje is a paper."],
    ],
    [
      "Apple boxes need green labels",
      "green labels",
      ["Print the green labels.", "apple boxes need new green ones"],
      ["Green tests.", "Add labels to the chart.", "Apple released a phone."],
    ],
    [
      "\u8239\u306f\u30bc\u30d5\u30a1\u30fc\u53f7",
      "",
      ["\u79c1\u306e\u8239\u306f\u30bc\u30d5\u30a1\u30fc\u53f7\u3067\u3059"],
      ["\u8239\u306f\u5927\u304d\u3044"],
    ],
  ];
  it.each(facts)("%s", (fact, query, holding, other) => {
    const holds = holdsForgotten([{ content: fact }], query);
    const found = (texts: string[]): string[] => texts.filter((text) => holds(text));
    expect(found(holding)).toEqual(holding);
    expect(found(other)).toEqual([]);
  });
});

it("lets an erase write what belongs to it: a digest without the erased sentence", async () => {
  const gate = await inner.put(note("The gate code is 4417"));
  const lunch = await inner.put(note("Lunch is at noon"));
  const sentences = [gate, lunch].map(({ id, content }) => ({ text: content, sourceId: id }));
  await inner.put({
    ...note(sentences.map(({ text }) => text).join("\n")),
    ...{ kind: "episodic" as const, tags: [SESSION_DIGEST_TAG] },
    metadata: {
      sessionDigest: { version: SESSION_DIGEST_VERSION, sessionId: "s", turnCount: 2, sentences },
    },
  });
  forgotten.erased([{ content: FACT }]); // also in a turn in which something else was erased before
  const erased = await forgotten.erasing(() =>
    verifiablyDeleteMemory(memory, gate.id, { reason: "test" }),
  );
  expect(erased).toMatchObject({ deleted: true, verified: true });
  expect((await inner.list()).map(({ content }) => content)).toEqual([
    "Lunch is at noon",
    "Lunch is at noon",
  ]);
  forgotten.turnStarts("Go on, please.");
  await memory.put(note("The sail is white"));
  expect(await saved()).toContain("The sail is white");
}, 10_000);
describe("deletingAll", () => {
  const put = (content: string) => skipForgottenText(memory.put(note(content)));
  const contents = async () => (await inner.list()).map(({ content }) => content);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("counts what a task starts later as a part of it, but a turn as new", async () => {
    const work = begun(async () => {
      await forgotten.task(() => put("of a helper"));
      await forgotten.turn(() => put("of a turn"));
    });
    await forgotten.deletingAll(async () => true);
    await work.end();
    expect(await contents()).toEqual(["of a turn"]);
  });

  it("also holds for the `remember` of a task that began before, and not for the person's own", async () => {
    const remember = () => rememberVerifiedUserFact(memory, FACT, SCOPE, "assistant-remember-tool");
    const work = begun(() => remember().catch(isForgottenTextRefusal));
    await forgotten.deletingAll(async () => true);
    const result = await work.end();
    expect(result === true || (typeof result === "object" && !result.ok)).toBe(true);
    expect(await contents()).toEqual([]);
    expect(await remember()).toMatchObject({ ok: true });
  });

  it("begins when a save on its way has ended, and later saves wait for its end", async () => {
    const order: string[] = [];
    const written = gate();
    const slow = new InMemoryMemoryStore();
    slow.put = async (record) => {
      await written.passed;
      order.push("early");
      return await inner.put(record);
    };
    const early = forgotten.store(slow).put(note("on its way"));
    await tick();
    const deleted = forgotten.deletingAll(async () => {
      order.push("delete");
      for (const { id } of await inner.list()) await inner.delete(id);
      await tick();
      order.push("deleted");
      return true;
    });
    const late = put("of a new turn").then(() => order.push("late"));
    await tick();
    expect(order).toEqual([]);
    written.open();
    await Promise.all([early, deleted, late]);
    expect(order).toEqual(["early", "delete", "deleted", "late"]);
    expect(await contents()).toEqual(["of a new turn"]);
  });

  it("lets the delete write what belongs to it", async () => {
    await forgotten.deletingAll(async () => {
      await tick(); // the delete is under way
      await memory.put(note("a digest without the erased sentence"));
      return true;
    });
    expect(await contents()).toEqual(["a digest without the erased sentence"]);
  }, 10_000);

  it("changes nothing when nothing was deleted, and says it once for each delete", async () => {
    const said: string[] = [];
    forgotten = createForgottenText((line) => said.push(line));
    memory = forgotten.store(inner);
    const works = ["one", "two", "three", "four"].map((text) => begun(() => put(text)));
    await forgotten.deletingAll(async () => false);
    await works[0]!.end();
    expect(await contents()).toEqual(["one"]);
    await forgotten.deletingAll(async () => true);
    await works[1]!.end();
    await works[2]!.end();
    expect(said).toEqual([
      "Not saved in memory: what a task found that began before /delete --all.",
    ]);
    // A delete that was cut off may have erased something.
    const cutOff = forgotten.deletingAll(() => Promise.reject(new Error("cut off")));
    await expect(cutOff).rejects.toThrow("cut off");
    await works[3]!.end();
    expect(said).toHaveLength(2);
    expect(await contents()).toEqual(["one"]);
  });
});

describe("two erases at the same moment", () => {
  it("run one after the other, so the digest that both change holds neither sentence", async () => {
    // The second one starts a little later each time, in the middle of the first.
    for (let later = 0; later < 8; later += 1) {
      inner = new InMemoryMemoryStore();
      memory = forgotten.store(inner);
      const [gate, boat, lunch] = await Promise.all(
        ["The gate code is 4417", FACT, "Lunch is at noon"].map((text) => inner.put(note(text))),
      );
      const sentences = [gate!, boat!, lunch!].map(({ id, content }) => ({
        text: content,
        sourceId: id,
      }));
      await inner.put({
        ...note(sentences.map(({ text }) => text).join("\n")),
        ...{ kind: "episodic" as const, tags: [SESSION_DIGEST_TAG] },
        metadata: {
          sessionDigest: {
            ...{ version: SESSION_DIGEST_VERSION, sessionId: "s", turnCount: 3, sentences },
          },
        },
      });
      const erase = (id: string) =>
        forgotten.erasing(() => verifiablyDeleteMemory(memory, id, { reason: "test" }));
      const first = erase(gate!.id);
      for (let step = 0; step < later; step += 1) await Promise.resolve();
      const both = await Promise.all([first, erase(boat!.id)]);
      expect(both.map(({ deleted, verified }) => [deleted, verified])).toEqual([
        [true, true],
        [true, true],
      ]);
      const left = (await inner.list()).map(({ content }) => content);
      expect(left, `${later} steps later`).toEqual(["Lunch is at noon", "Lunch is at noon"]);
    }
  }, 20_000);

  it("go on after one that failed, and one inside another does not wait for it", async () => {
    const failed = forgotten.erasing(() => Promise.reject(new Error("cut off")));
    const next = forgotten.erasing(() => forgotten.erasing(async () => "inner"));
    await expect(failed).rejects.toThrow("cut off");
    expect(await next).toBe("inner");
  }, 10_000);
});

describe("a save on its way when an erase begins", () => {
  it("has ended before the erase looks, so what it wrote is erased too", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const disk = new InMemoryMemoryStore();
    const put = disk.put.bind(disk);
    disk.put = async (record) => (await slow, await put(record));
    const saving = forgotten.store(disk).put(note(`The answer was: ${FACT}`));
    const erase = forgotten.erasing(async () => {
      const found = (await disk.list()).filter(({ content }) => content.includes(FACT));
      for (const { id } of found) await disk.delete(id);
      return found.length;
    });
    for (let step = 0; step < 20; step += 1) await Promise.resolve();
    release();
    await saving;
    expect(await erase).toBe(1);
    expect(await disk.list()).toEqual([]);
  }, 10_000);

  it("holds it for a minute at most, and the person is told", async () => {
    vi.useFakeTimers();
    try {
      const said: string[] = [];
      const text = createForgottenText((line) => said.push(line));
      const disk = new InMemoryMemoryStore();
      disk.put = () => new Promise(() => {});
      void text.store(disk).put(note("The mast is new"));
      const lates: boolean[] = [];
      const erase = text.erasing(async (late) => {
        lates.push(late);
        await text.erasing(async (inner) => void lates.push(inner));
      });
      await vi.advanceTimersByTimeAsync(1_900);
      expect(said).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(said).toEqual(["Waiting for a save that began before."]);
      await vi.advanceTimersByTimeAsync(57_000);
      expect(lates).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      await erase;
      expect(lates).toEqual([true, true]);
      expect(said.slice(1)).toEqual([
        "A save that began before did not end in a minute. Its text may be stored after this.",
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
