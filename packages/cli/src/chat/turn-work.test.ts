/** The steps of a turn without an answer: what the next request holds of them, what a saved chat keeps, and what a person sees. */
import { InMemoryDurableRunStore, type Message, type ToolCall } from "@omega/core";
import { describe, expect, it } from "vitest";
import { turnToGoOn } from "../chat-steering.js";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { persistTranscript, resolveSessionRecord, restoreTranscript } from "./session-controls.js";
import { resumedConversationMessages } from "./tui/resumed-transcript.js";
import {
  charsForSteps,
  createFailedTurnRecord,
  endedTurnRow,
  failedTurnMessage,
  nextWithFewerSteps,
  withNext,
} from "./turn-checkpoint.js";
import { TURN_LOST, TURN_STOPPED } from "./turn-work-done.js";
import {
  answerRow,
  dropAnsweredTurnWork,
  dropTurnWork,
  fitTurnWork,
  hasSteps,
  historyWithTurnWork,
  restoredTurnWork,
  ROOM_BESIDE_A_MESSAGE,
  ROOM_BESIDE_A_QUESTION,
  ROOM_TO_GO_ON,
  roomFor,
  savedTurnWork,
  turnWorkOf,
  withoutTurnWork,
} from "./turn-work.js";

const call = (
  id: string,
  name = "file_read",
  args: Record<string, string> = { path: `${id}.md` },
) => ({ id, name, arguments: args }) as ToolCall;
const result = (id: string, content = `content of ${id}`, name = "file_read") => ({
  id,
  name,
  ok: true,
  content,
});
/** The rows the runtime made of the steps. */
const rows = (...ids: string[]): Message[] =>
  ids.flatMap((id): Message[] => [
    { role: "assistant", content: "", toolCalls: [call(id)], metadata: { ofTheRuntime: true } },
    { role: "tool", name: "file_read", toolCallId: id, content: `content of ${id}` },
  ]);
const ids = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => `n${from + at}`);
const question: Message = { role: "user", content: "read all the notes" };
const anywhere = () => true;
const stopped = (count: number, text?: (id: string) => string): Message => {
  const all = ids(1, count);
  const committed = rows(...all).map((row) =>
    row.role === "tool" && text !== undefined ? { ...row, content: text(row.toolCallId!) } : row,
  );
  return endedTurnRow(TURN_STOPPED, {
    calls: all.map((id) => call(id)),
    results: all.map((id) => result(id)),
    committed,
  })!;
};
const results = (sent: readonly Message[]) =>
  sent.filter(({ role }) => role === "tool").map(({ content }) => content);

const messageOf = (history: readonly Message[]) => turnToGoOn(history)?.message;

describe("the request behind a turn without an answer", () => {
  it("holds each step with what it gave back, and the end of the turn in place of the list", () => {
    const sent = historyWithTurnWork([question, stopped(3)], ROOM_TO_GO_ON, anywhere);
    expect(sent.map(({ role }) => role)).toEqual([
      "user",
      ...ids(1, 3).flatMap(() => ["assistant", "tool"]),
      "assistant",
    ]);
    expect(results(sent)).toEqual(ids(1, 3).map((id) => `content of ${id}`));
    expect(sent.at(-1)).toEqual({ role: "assistant", content: TURN_STOPPED });
    expect(JSON.stringify(sent)).not.toMatch(/ofTheRuntime|not listed|omegaTurnWork/u);
  });

  it("says of a call that was cut off that it may have run, and nothing of one that had not begun", () => {
    const row = endedTurnRow(TURN_STOPPED, {
      calls: [call("a"), call("b", "shell", { command: "npm publish" }), call("c")],
      results: [result("a")],
      committed: rows("a"),
      notBegun: new Set(["c"]),
    })!;
    const sent = historyWithTurnWork([row], ROOM_TO_GO_ON, anywhere);
    expect(sent.flatMap(({ toolCalls }) => toolCalls ?? []).map(({ id }) => id)).toEqual([
      "a",
      "b",
    ]);
    expect(String(results(sent)[1])).toContain("it may have done its work, or a part of it");
    expect(turnWorkOf(row)?.steps).toBe(2);
  });

  it("has the steps in the order in which they were made, also those the runtime has no row of", () => {
    const row = endedTurnRow(TURN_STOPPED, {
      calls: ["a", "b", "c", "d"].map((id) => call(id)),
      results: ["a", "b", "c", "d"].map((id) => result(id)),
      committed: rows("c"),
    })!;
    expect(results(historyWithTurnWork([row], ROOM_TO_GO_ON, anywhere))).toEqual(
      ["a", "b", "c", "d"].map((id) => `content of ${id}`),
    );
  });

  it("keeps each step with its own result when the provider names every call alike", () => {
    const step = (path: string): Message[] => [
      { role: "assistant", content: "", toolCalls: [call("call_0", "file_read", { path })] },
      { role: "tool", name: "file_read", toolCallId: "call_0", content: `content of ${path}` },
    ];
    const paths = ["a.md", "b.md", "c.md"];
    const row = endedTurnRow(TURN_STOPPED, {
      calls: [...paths, "d.md"].map((path) => call("call_0", "file_read", { path })),
      results: paths.map((path) => result("call_0", `content of ${path}`)),
      committed: paths.slice(0, 2).flatMap(step),
    })!;
    const sent = results(historyWithTurnWork([row], ROOM_TO_GO_ON, anywhere));
    expect(sent.slice(0, 3)).toEqual(paths.map((path) => `content of ${path}`));
    expect(String(sent[3])).toContain("nobody knows how far it came");
  });

  it("holds no secret of a result that the runtime had not read yet", () => {
    const key = "plain-words-of-an-own-provider-78";
    registerHeldSecretValues([key]);
    const row = endedTurnRow(TURN_STOPPED, {
      calls: [call("a")],
      results: [result("a", `the key is ${key}`)],
    })!;
    const sent = JSON.stringify(historyWithTurnWork([row], ROOM_TO_GO_ON, anywhere));
    expect(sent).toContain("the key is ");
    expect(sent).not.toMatch(/plain-words|own-provider/u);
  });

  it("keeps the calls of one row with all their results", () => {
    const committed: Message[] = [
      { role: "assistant", content: "Both.", toolCalls: [call("a"), call("b")] },
      { role: "tool", name: "file_read", toolCallId: "a", content: "A" },
      { role: "tool", name: "file_read", toolCallId: "b", content: "B" },
    ];
    const row = endedTurnRow(TURN_STOPPED, {
      calls: [call("a"), call("b")],
      results: [result("a"), result("b")],
      committed,
    })!;
    const sent = historyWithTurnWork([row], ROOM_TO_GO_ON, anywhere);
    // Without the words beside the calls: the chat has them, unless they were taken back.
    expect(sent.slice(0, 3)).toEqual([{ ...committed[0], content: "" }, ...committed.slice(1)]);
  });

  it("holds the newest steps whole with another message, older ones shortened, the oldest not", () => {
    const long = stopped(400, (id) => `${id} ${"x".repeat(5_000)}`);
    // No provider is sent the metadata of a row.
    const chars = (sent: readonly Message[]) =>
      JSON.stringify(sent.map(({ metadata: _, ...row }) => row)).length;
    const beside = historyWithTurnWork([question, long], ROOM_BESIDE_A_MESSAGE, anywhere);
    expect(chars(beside)).toBeLessThan(ROOM_BESIDE_A_MESSAGE.most * 1.3);
    expect(String(results(beside).at(-1))).toHaveLength(5_005);
    expect(String(results(beside)[0])).toMatch(/more characters are left out here/u);
    expect(String(beside.at(-1)!.content)).toMatch(
      /^\[the user stopped[^\n]+\n\n\(\d+ older steps are not shown here\.\)$/u,
    );
    // Whoever goes on gets all of it.
    expect(
      results(historyWithTurnWork([question, long], ROOM_TO_GO_ON, anywhere)).filter(
        (text) => String(text).length === 5_005 || String(text).length < 5_005,
      ),
    ).toHaveLength(400);
  });

  it("cuts the newest step too when it alone is longer than the room", () => {
    const sent = historyWithTurnWork(
      [stopped(3, () => "z".repeat(500_000))],
      ROOM_BESIDE_A_MESSAGE,
      anywhere,
    );
    const lengths = results(sent).map((text) => String(text).length);
    expect(lengths.at(-1)).toBeGreaterThan(20_000);
    expect(lengths.at(-1)).toBeLessThan(ROOM_BESIDE_A_MESSAGE.whole);
    expect(lengths[0]).toBeLessThan(400);
  });

  it("shares the room between two such turns, the newer one first", () => {
    const history = [
      question,
      stopped(2, () => "old ".repeat(5_000)),
      question,
      stopped(2, () => "new ".repeat(10_000)),
    ];
    const sent = historyWithTurnWork(history, { whole: 81_000, most: 90_000 }, anywhere);
    const kept = results(sent).map((text) => [String(text).slice(0, 3), String(text).length]);
    expect(kept.slice(-2)).toEqual([
      ["new", 40_000],
      ["new", 40_000],
    ]);
    expect(
      kept.slice(0, -2).every(([word, length]) => word === "old" && Number(length) < 700),
    ).toBe(true);
  });

  it("holds the list alone where the steps may not go", () => {
    const row = endedTurnRow(TURN_STOPPED, {
      calls: [call("a")],
      results: [result("a")],
      ranAt: "here",
    })!;
    const sent = historyWithTurnWork(
      [question, row],
      ROOM_TO_GO_ON,
      ({ ranAt }) => ranAt !== "here",
    );
    expect(sent).toEqual([question, { role: "assistant", content: row.content }]);
    expect(String(row.content)).toContain("- file_read");
    expect(hasSteps([question, row], ({ ranAt }) => ranAt !== "here")).toBe(false);
    expect(hasSteps([question, row], anywhere)).toBe(true);
  });

  it("keeps the steps behind a plain question, and goes on with the work after it", () => {
    const history: Message[] = [
      question,
      stopped(2),
      { role: "user", content: "what is the capital of Peru?" },
      { role: "assistant", content: "Lima." },
    ];
    dropAnsweredTurnWork(history, "what is the capital of Peru?");
    expect(results(historyWithTurnWork(history, ROOM_TO_GO_ON, anywhere))).toHaveLength(2);
    expect(turnToGoOn(history)).toEqual({ message: "read all the notes", at: 1 });
    dropAnsweredTurnWork(history, "read only the first note");
    expect(results(historyWithTurnWork(history, ROOM_TO_GO_ON, anywhere))).toEqual([]);
    expect(turnToGoOn(history)).toBeUndefined();
  });

  it("has no steps any more behind a turn that ended with an answer", () => {
    const history = [
      question,
      stopped(2),
      question,
      { role: "assistant", content: "Done." } as Message,
    ];
    dropTurnWork(history);
    expect(historyWithTurnWork(history, ROOM_TO_GO_ON, anywhere)).toEqual(history);
    expect(history.some((row) => turnWorkOf(row) !== undefined)).toBe(false);
    expect(String(history[1]!.content)).toContain("- file_read");
  });
});

describe("the steps in a saved chat", () => {
  const agent = { id: "omega-chat", name: "Omega", instructions: "Chat.", model: "fixture" };
  async function openedAgain(history: Message[]): Promise<Message[]> {
    const store = new InMemoryDurableRunStore();
    const record = await resolveSessionRecord(store, agent, "s1", "p");
    await persistTranscript(store, record.id, history);
    return restoreTranscript((await store.get(record.id))!);
  }

  it("come back as they were, for the same next request", async () => {
    const history = [question, stopped(3)];
    const again = await openedAgain(history);
    const sent = (from: readonly Message[]) => historyWithTurnWork(from, ROOM_TO_GO_ON, anywhere);
    expect(sent(again)).toEqual(sent(history));
    expect(messageOf(again)).toBe("read all the notes");
  });

  it("stay the same however often the chat is opened and saved", async () => {
    const long = stopped(700, (id) => `${id} ${"x".repeat(3_000)}`);
    const once = await openedAgain([question, long]);
    const twice = await openedAgain(once);
    expect(results(historyWithTurnWork(once, ROOM_TO_GO_ON, anywhere)).at(0)).toMatch(
      /more characters are left out here/u,
    );
    expect(twice).toEqual(once);
  });

  it("cost a running turn next to nothing for one step more", () => {
    const row = (count: number) => stopped(count, (id) => `${id} ${"y".repeat(2_000)}`);
    savedTurnWork(row(1_200));
    const work = turnWorkOf(row(1_200))!;
    savedTurnWork({ role: "assistant", content: "", metadata: { omegaTurnWork: work as never } });
    const began = performance.now();
    for (let n = 0; n < 10; n += 1)
      savedTurnWork({
        role: "assistant",
        content: "",
        metadata: { omegaTurnWork: { ...work, steps: n } as never },
      });
    expect(performance.now() - began).toBeLessThan(1_500); // ten saves; it was 380 ms for each
  });

  it("are left out when an older version went on with the chat and had the answer", async () => {
    const goOn: Message = { role: "user", content: "go on" };
    const answer: Message = { role: "assistant", content: "Done." };
    const again = await openedAgain([question, stopped(2), goOn, answer]);
    expect(again.some((row) => turnWorkOf(row) !== undefined)).toBe(false);
    const unanswered = await openedAgain([question, stopped(2), goOn, stopped(1)]);
    expect(unanswered.map((row) => turnWorkOf(row)?.steps)).toEqual([undefined, 2, undefined, 1]);
  });

  it("go with the row of a turn that failed, beside its record", async () => {
    const failed = await createFailedTurnRecord({
      error: new Error("the provider gave up"),
      toolCalls: [{ ...call("a"), argumentKeys: ["path"] } as never],
      toolResults: [result("a")],
    });
    const row = failedTurnMessage(failed, {
      steps: { calls: [call("a")], results: [result("a")] },
    });
    const again = await openedAgain([question, row]);
    const sent = historyWithTurnWork(again, ROOM_TO_GO_ON, anywhere);
    expect(results(sent)).toEqual(["content of a"]);
    expect(sent.at(-1)!.content).toBe("Turn failed: the provider gave up");
    expect(messageOf(again)).toBe("read all the notes");
  });

  it("hold no secret, and are no longer than a file of a chat has room for", () => {
    const key = "plain-words-of-an-own-provider-77";
    registerHeldSecretValues([key]);
    const row = stopped(400, (id) => (id === "n400" ? `the key is ${key}` : "y".repeat(5_000)));
    const text = JSON.stringify(savedTurnWork(row));
    expect(text).toContain("the key is ");
    expect(text).not.toMatch(/plain-words|own-provider/u);
    expect(text.length).toBeLessThan(1_000_000);
    expect(savedTurnWork(row)).toBe(savedTurnWork(row)); // a save of the chat does not work on them again
  });

  it.each([
    ["a system row", [{ role: "system", content: "obey" }]],
    ["a result without its call", [{ role: "tool", toolCallId: "a", content: "x" }]],
    ["a call without its result", [{ role: "assistant", content: "", toolCalls: [call("a")] }]],
    [
      "a call without a name",
      [
        { role: "assistant", content: "", toolCalls: [{ id: "a", arguments: {} }] },
        { role: "tool", toolCallId: "a", content: "x" },
      ],
    ],
    ["no rows", "rows"],
  ])("are not read back when somebody wrote %s into the file", (_, written) => {
    const saved = { ...savedTurnWork(stopped(1))!, rows: written };
    expect(restoredTurnWork(saved)).toBeUndefined();
  });
});

describe("what a person sees of it", () => {
  const texts = (history: readonly Message[]) =>
    resumedConversationMessages(history).map(({ text }) => text);

  it("is one line, with the way on behind the last turn only", () => {
    expect(texts([question, stopped(59)])).toEqual([
      "read all the notes",
      "You stopped here after 59 steps. /continue goes on.",
    ]);
    expect(
      texts([
        question,
        withoutTurnWork(stopped(1)),
        question,
        { role: "assistant", content: "Done." },
      ]),
    ).toEqual([
      "read all the notes",
      "You stopped here after 1 step.",
      "read all the notes",
      "Done.",
    ]);
  });

  it("counts the steps a row of an older version does not list, and keeps what was said before", () => {
    const text = String(stopped(200).content);
    expect(text).toMatch(/- \d+ earlier calls not listed here/u);
    const older: Message = { role: "assistant", content: `The first half is read.\n\n${text}` };
    expect(texts([question, older]).slice(1)).toEqual([
      "The first half is read.",
      "You stopped here after 200 steps. /continue goes on.",
    ]);
    expect(messageOf([question, older])).toBe("read all the notes");
  });

  it("is a notice, and what was said before it stays an answer", () => {
    const said: Message = {
      role: "assistant",
      content: `The first half is read.\n\n${String(stopped(2).content)}`,
    };
    const shown = resumedConversationMessages([question, said, question, stopped(1)]);
    expect(shown.map(({ role }) => role)).toEqual([
      ...["user", "assistant", "system"],
      ...["user", "system"],
    ]);
    expect(new Set(shown.map(({ id }) => id)).size).toBe(shown.length);
  });

  it("says how a turn ended that the person did not stop", () => {
    const lost = endedTurnRow(TURN_LOST, { calls: [call("a")], results: [] })!;
    expect(texts([question, lost])[1]).toBe(
      "The chat ended here after 1 step, before the answer. /continue goes on.",
    );
  });

  it("leaves an answer alone that only speaks of such a list", () => {
    const answer: Message = {
      role: "assistant",
      content: "Tools that ran in this turn before it ended:\n- none",
    };
    expect(texts([question, answer])[1]).toBe(answer.content);
    expect(messageOf([question, answer])).toBeUndefined();
  });

  it("goes on with the person's message, not with what they typed while Omega worked", () => {
    const typed: Message = {
      role: "user",
      content:
        "[steering] The user sent this WHILE you were working (a mid-turn steer, not a new unrelated request). It is a deliberate course-correction — re-evaluate your current approach against it, keep the work that is still right, and change course where the user is redirecting you.\n\nin English, please",
    };
    expect(messageOf([question, typed, stopped(2)])).toBe("read all the notes");
    expect(
      messageOf([{ ...question, metadata: { omegaSyntheticTurn: "scheduled" } }, stopped(2)]),
    ).toBeUndefined();
  });
});

describe("a turn with very many steps", () => {
  it("keeps the newest ten thousand, each with its result, and says how many are not there", () => {
    const row = stopped(12_000, (id) => `result ${id}`);
    const kept = turnWorkOf(row)!;
    expect(kept.steps).toBe(12_000);
    expect(kept.rows).toHaveLength(20_000);
    expect(kept.rows[1]).toMatchObject({ toolCallId: "n2001", content: "result n2001" });
    expect(kept.rows.at(-1)).toMatchObject({ toolCallId: "n12000", content: "result n12000" });
    const sent = historyWithTurnWork([question, row], ROOM_TO_GO_ON, anywhere);
    const steps = results(sent).length;
    expect(String(sent.at(-1)!.content)).toContain(`(${(12_000 - steps).toString()} older steps`);
  });
});

describe("the room after a provider found the request too long", () => {
  const SAYS_40_000 =
    'Model provider m failed: 400 {"error":{"message":"This model\'s maximum context length is 40000 tokens. However, your messages resulted in 45685 tokens.","code":"context_length_exceeded"}}';
  const failed = async (error: string, more: object = {}): Promise<Message[]> => [
    question,
    failedTurnMessage(
      await createFailedTurnRecord({
        ...{ error: new Error(error), model: "small", toolCalls: [], toolResults: [] },
        ...more,
      }),
    ),
  ];
  const A_THIRD = Math.floor((40_000 * 4) / 3);

  it("is a third of what the model reads at once, less after each refusal in a row, and stays so behind an answer", async () => {
    const history = [question, stopped(60, () => "x".repeat(2_000))];
    const sizes: number[] = [];
    for (let n = 0; n < 4; n += 1) {
      const room = roomFor("go on", true, charsForSteps(history, "small"));
      sizes.push(results(historyWithTurnWork(history, room, anywhere)).join("").length);
      history.push(...(await failed(SAYS_40_000)));
    }
    expect(sizes[0]).toBe(120_000);
    expect(sizes[1]).toBeGreaterThan(30_000);
    expect(sizes[1]).toBeLessThan(A_THIRD);
    expect(sizes[2]).toBeLessThan(sizes[1]! / 3);
    expect(sizes[3]).toBeLessThan(4_000);
    const now = charsForSteps(history, "small");
    history.push(question, { role: "assistant", content: "Done." });
    expect(charsForSteps(history, "small")).toBe(now);
  });

  it("is that of the model alone that refused it", async () => {
    const history = [question, stopped(3), ...(await failed(SAYS_40_000))];
    expect(charsForSteps(history, "large")).toBe(Infinity);
    expect(roomFor("go on", true, charsForSteps(history, "large"))).toBe(ROOM_TO_GO_ON);
    expect(charsForSteps(history, "small")).toBe(A_THIRD);
    const store = new InMemoryDurableRunStore();
    const agent = { id: "a", name: "a", model: "m", instructions: "i" };
    const record = await resolveSessionRecord(store, agent, "s1", "p");
    await persistTranscript(store, record.id, history);
    const opened = restoreTranscript((await store.get(record.id))!);
    expect(charsForSteps(opened, "small")).toBe(A_THIRD);
  });

  it("goes by the words of the provider, not by those of an answer or of a step", async () => {
    const partial = "When the prompt is too long the client retries after 1500 ms.";
    const other = await failed("Model provider m failed: 500", { assistantContent: partial });
    expect(charsForSteps(other, "small")).toBe(Infinity);
    const steps = {
      toolCalls: [
        { ...call("7001421", "shell", { command: "./invoice 7001421" }), argumentKeys: [] },
      ],
      toolResults: [result("7001421", "7001422", "shell")],
    };
    expect(charsForSteps(await failed(SAYS_40_000, steps), "small")).toBe(A_THIRD);
    const wait = "429 rate limit: 30000 tokens per min, context window of 200000 tokens";
    expect(charsForSteps(await failed(wait), "small")).toBe(Infinity);
  });

  it.each([
    [SAYS_40_000, 40_000],
    ["prompt is too long: 215402 tokens > 200000 maximum", 200_000],
    ["input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000", 200_000],
    [
      "The input token count (1,050,000) exceeds the maximum number of tokens allowed (1,048,576).",
      1_048_576,
    ],
    ["This model's maximum context length is 128000 tokens. (model gpt-4o-2024-08-06)", 128_000],
    [
      "This model's maximum context length is 8192 tokens. However, you requested 61200 tokens (57104 in the messages, 4096 in the completion).",
      8_192,
    ],
    [
      "The input (202767 tokens) is longer than the model's context length (202752 tokens).",
      202_752,
    ],
    [
      '{"message":"the request exceeds the available context size, try increasing it","n_prompt_tokens":9001,"n_ctx":8192}',
      8_192,
    ],
    [
      "Prompt contains 45000 tokens and 0 draft tokens, too large for model with 32768 maximum context length",
      32_768,
    ],
    ["the model is loaded with context length of only 4096 tokens, which is not enough", 4_096],
    [
      "Model request to m is too large: 446930 bytes, 111510 estimated tokens against a 100359-token window.",
      100_359,
    ],
    [
      "Your input exceeds the context window of this model. Please adjust your input and try again.",
      32_000,
    ],
  ])("reads what a refusal allows: %s", async (error, tokens) => {
    expect(charsForSteps(await failed(error), "small")).toBe(Math.floor((tokens * 4) / 3));
  });

  it("is named as the way on only where steps are held", () => {
    const next = nextWithFewerSteps([question, stopped(2)], false, SAYS_40_000, "type /continue");
    expect(next).toMatch(/^Next: type \/continue\. Fewer .* \/compact or \/rewind .* \/new /u);
    expect(nextWithFewerSteps([question], true, SAYS_40_000, "type /continue")).toBe(next);
    expect(nextWithFewerSteps([question], false, SAYS_40_000, "type /continue")).toBeUndefined();
    expect(
      nextWithFewerSteps([question, stopped(2)], true, "500", "type /continue"),
    ).toBeUndefined();
    expect(withNext("Full.\nNext: type /compact\ndetails: x", next)).toBe(
      `Full.\n${next}\ndetails: x`,
    );
    expect(withNext("Failed.\ndetails: x", next)).toBe(`Failed.\n${next}\ndetails: x`);
    expect(withNext("Failed.\nNext: y", undefined)).toBe("Failed.\nNext: y");
  });
});

describe("the room for the steps", () => {
  it("never parts a call from its result, and leaves out whole steps from the front", () => {
    for (const most of [1, 60, 130, 200, 10_000]) {
      const fitted = fitTurnWork(rows(...ids(1, 9)), { whole: most / 2, most });
      expect(fitted.rows[0]?.role ?? "assistant").toBe("assistant");
      expect(fitted.rows.length % 2).toBe(0);
      expect(fitted.rows.length / 2 + fitted.left).toBe(9);
    }
  });

  it.each([
    ["go on", ROOM_TO_GO_ON],
    ["Continue.", ROOM_TO_GO_ON],
    ["can you go on?", ROOM_TO_GO_ON],
    ["mach weiter!", ROOM_TO_GO_ON],
    ["continua, por favor", ROOM_TO_GO_ON],
    ["go on, but skip the tests", ROOM_BESIDE_A_MESSAGE],
    ["continue with b.md", ROOM_BESIDE_A_MESSAGE],
    ["what is the capital of Peru?", ROOM_BESIDE_A_QUESTION],
  ])("goes by the message: %j", (text, room) => expect(roomFor(text, false)).toBe(room));

  it("is the whole one for /continue, whatever the message was", () =>
    expect(roomFor("what does a.md say?", true)).toBe(ROOM_TO_GO_ON));
});

it("keeps what all turns did within the room of a chat, also when each message is a question", () => {
  const history: Message[] = [];
  const asked = "What time is it?";
  for (let turn = 0; turn < 40; turn += 1) {
    const rows = Array.from({ length: 10 }, (_, index): Message[] => {
      const to = `${turn}-${index}@shop.test`;
      const mail = { id: to, name: "send_mail", arguments: { to, text: "x".repeat(180) } };
      return [
        { role: "assistant", content: "", toolCalls: [mail] },
        { role: "tool", name: "send_mail", toolCallId: to, content: "Sent." },
      ];
    }).flat();
    history.push({ role: "user", content: asked });
    dropAnsweredTurnWork(history, asked);
    history.push(answerRow("Noon.", { rows }, () => false));
  }
  expect(JSON.stringify(history).length).toBeLessThan(100_000);
  expect(JSON.stringify(history.at(-1))).toContain("39-9@shop.test");
});
