/**
 * What one turn of a long chat costs the session record: strings scanned for secrets, record files written and bytes
 * written, counted rather than timed. The masking guarantees that the saved work must not weaken are checked here too.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSpec, Message } from "@omega/core";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { maskChatAhead, type ChatActivity } from "./mask-ahead.js";
import { persistTranscriptToRecord, persistWorkflowReceipt } from "./session-controls.js";
import {
  ChatSessionStoreV2,
  chatSessionRecordFileName,
  chatSessionStoreV2Root,
} from "./session-store-v2.js";
import {
  CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  type ChatWorkflowTurnReceipt,
} from "./workflow-turn-receipt.js";

const work = vi.hoisted(() => ({ strings: 0, writes: 0, bytes: 0 }));
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    redactSecretsInText: (...args: Parameters<typeof actual.redactSecretsInText>) => {
      work.strings += 1;
      return actual.redactSecretsInText(...args);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      if (/[/\\]records[/\\]/.test(String(args[0]))) {
        work.writes += 1;
        work.bytes += Buffer.byteLength(String(args[1]));
      }
      return actual.writeFile(...args);
    },
  };
});

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};
const receipt = (reason: string): ChatWorkflowTurnReceipt => ({
  protocol: CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  routeMode: "auto",
  source: "auto",
  classifier: { route: "direct", reason, signalCount: 0, signals: [] },
  routeControl: false,
  execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } },
});
const history = (turns: number): Message[] =>
  Array.from({ length: turns }, (_, turn): Message[] => [
    { role: "user", content: `Question ${turn} about the build` },
    { role: "assistant", content: `Answer ${turn}: the build passed` },
  ]).flat();

let directory: string;
let storePath: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-session-turn-cost-"));
  storePath = path.join(directory, "chat-sessions.json");
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const open = () => new ChatSessionStoreV2(storePath, { notify: () => {} });
const recordPath = (id: string) =>
  path.join(chatSessionStoreV2Root(storePath), "records", chatSessionRecordFileName(id));
const recordText = (id: string) => readFile(recordPath(id), "utf8");
const start = async (store: ChatSessionStoreV2): Promise<string> =>
  (
    await store.create({
      agent,
      input: { input: "", sessionId: "long", workspaceId: "project" },
      metadata: { chatSessionId: "long", transcript: [] },
    })
  ).id;

/** The three saves of a turn: what was dispatched, the workflow receipt when the turn settles, then the transcript. */
async function saveTurn(
  store: ChatSessionStoreV2,
  id: string,
  turn: number,
): Promise<{ strings: number; writes: number; bytes: number }> {
  Object.assign(work, { strings: 0, writes: 0, bytes: 0 });
  await store.update(id, { metadata: { dispatched: `turn-${turn}` } });
  await persistWorkflowReceipt(store, id, receipt("no signals"));
  expect((await persistTranscriptToRecord(store, id, history(turn))).saved).toBe(true);
  return { ...work };
}

async function turnCost(
  turns: number,
): Promise<{ strings: number; writes: number; bytes: number; size: number }> {
  const store = open();
  const id = await start(store);
  await saveTurn(store, id, turns - 1);
  const cost = await saveTurn(store, id, turns);
  return { ...cost, size: (await stat(recordPath(id))).size };
}

describe("the cost of saving one turn", () => {
  it("scans only the new strings, however long the chat is", async () => {
    const short = await turnCost(20);
    const long = await turnCost(600);
    // The save's three times are scanned as well, and times of the same millisecond are one string.
    expect(Math.abs(long.strings - short.strings)).toBeLessThanOrEqual(2);
    expect(long.strings).toBeLessThan(20);
  });

  it("writes the record twice, not three times, when the workflow receipt is the one already saved", async () => {
    const cost = await turnCost(600);
    expect(cost.writes).toBe(2);
    expect(cost.bytes).toBeLessThanOrEqual(2 * cost.size);
  });

  it("scans the whole chat once when it is opened again, then only new strings", async () => {
    const id = await start(open());
    await persistTranscriptToRecord(open(), id, history(300));
    const reopened = open();
    expect((await saveTurn(reopened, id, 301)).strings).toBeGreaterThan(600);
    expect((await saveTurn(reopened, id, 302)).strings).toBeLessThan(20);
  });
});

describe("what the saved work must not weaken", () => {
  it("masks a key learned later in turns that were saved before it was known", async () => {
    const learned = "Kd3Vh8Tn5Wq1Zc7Lm9Xb2Rf6Yp4Js0Ga";
    const store = open();
    const id = await start(store);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The deployment uses ${learned}.` },
      ...history(3),
    ]);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The deployment uses ${learned}.` },
      ...history(4),
    ]);
    expect(await recordText(id)).toContain(learned);
    registerHeldSecretValues([learned]);
    await store.update(id, { metadata: { unrelated: true } });
    expect(await recordText(id)).not.toContain(learned);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The deployment uses ${learned}.` },
      ...history(5),
    ]);
    expect(await recordText(id)).not.toContain(learned);
    expect(await recordText(id)).toContain("The deployment uses [redacted].");
  });

  it("writes an unchanged workflow receipt when a key was learned since the last write", async () => {
    const learned = "Pw5Bn2Rk8Hd4Sx9Qe1Ug7Cv3Mj6Zt0Lf";
    const store = open();
    const id = await start(store);
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The gateway uses ${learned}.` },
    ]);
    registerHeldSecretValues([learned]);
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    expect(await recordText(id)).not.toContain(learned);
  });

  it("writes an unchanged workflow receipt when a window that does not know a key wrote the record since", async () => {
    const known = "Tz6Fw3Gy9Np2Vb8Xk5Ja1Sr7Qd4Hm0Ue";
    registerHeldSecretValues([known]);
    const store = open();
    const id = await start(store);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The worker uses ${known}.` },
    ]);
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    const masked = await recordText(id);
    expect(masked).toContain("The worker uses [redacted].");
    // Known keys are shared by the whole process, so the other window's write is made by hand.
    await writeFile(recordPath(id), masked.replace("[redacted]", known), "utf8");
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    expect(await recordText(id)).not.toContain(known);
  });

  it("writes a workflow receipt that is new, fail-closed, or replaced by another window", async () => {
    const store = open();
    const id = await start(store);
    const writes = async (run: () => Promise<void>): Promise<number> => {
      work.writes = 0;
      await run();
      return work.writes;
    };
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("first")))).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("first")))).toBe(0);
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("second")))).toBe(1);
    expect(
      await writes(() =>
        persistWorkflowReceipt(store, id, receipt("second"), { failClosed: true }),
      ),
    ).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(open(), id, receipt("other window")))).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("second")))).toBe(1);
    expect((await open().get(id))?.metadata?.["workflowReceipt"]).toEqual(receipt("second"));
    expect(await writes(() => persistWorkflowReceipt(store, id, undefined))).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(store, id, undefined))).toBe(0);
  });

  it("does not write the record again for an unchanged receipt when a search wrote its index in between", async () => {
    const store = open();
    const id = await start(store);
    await saveTurn(store, id, 3);
    expect((await store.searchCandidates("question")).records).toHaveLength(1);
    work.writes = 0;
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    expect(work.writes).toBe(0);
  });

  it("keeps the turns another window saved when this one saves something else", async () => {
    const first = open();
    const id = await start(first);
    await persistTranscriptToRecord(first, id, history(2));
    await persistTranscriptToRecord(open(), id, history(9));
    await first.update(id, { metadata: { dispatched: "next" } });
    expect(((await first.get(id))?.metadata?.["transcript"] as unknown[]).length).toBe(18);
  });
});

describe("masking an opened chat before its first save", () => {
  const always = async (): Promise<boolean> => true;
  const texts = (messages: readonly Message[]) =>
    messages.map((message) => String(message.content));
  /** A chat with a masked key on disk, and the bytes a first save writes when nothing was done ahead. */
  async function savedChat(): Promise<{ id: string; messages: Message[] }> {
    const messages: Message[] = [
      { role: "user", content: `Use sk-${"a1B2".repeat(8)} for the build` },
      ...history(300),
    ];
    const id = await start(open());
    await persistTranscriptToRecord(open(), id, messages);
    return { id, messages };
  }
  const withoutTime = (text: string) =>
    text.replace(/"(?:updatedAt|chatSavedAt|lastMessageAt)": "[^"]*"/g, "");

  it("leaves only the new strings to the first save, which writes the same bytes", async () => {
    const { id, messages } = await savedChat();
    await persistTranscriptToRecord(open(), id, [...messages, ...history(1)]);
    const plain = await recordText(id);
    const store = open();
    await store.maskAhead(texts(messages), always);
    work.strings = 0;
    await persistTranscriptToRecord(store, id, [...messages, ...history(1)]);
    expect(work.strings).toBeLessThan(40);
    expect(withoutTime(await recordText(id))).toBe(withoutTime(plain));
    expect(plain).not.toContain("a1B2a1B2");
  });

  it("keeps the work for the first save of a chat of more than a million characters", async () => {
    const store = open();
    const id = await start(store);
    const messages = history(40).map((message) => ({
      ...message,
      content: `${message.content} ${"word ".repeat(6_000)}`,
    }));
    await store.maskAhead(texts(messages), always);
    work.strings = 0;
    await persistTranscriptToRecord(store, id, messages);
    expect(work.strings).toBeLessThan(40);
  });

  it("masks a key that is learned after the work was done", async () => {
    const learned = "Hq8Nc3Wz6Ts1Vk9Gb4Yx7Lp2Dm5Rf0Ja";
    const store = open();
    const id = await start(store);
    const messages: Message[] = [
      { role: "user", content: `The queue uses ${learned}.` },
      ...history(3),
    ];
    await store.maskAhead(texts(messages), always);
    registerHeldSecretValues([learned]);
    await persistTranscriptToRecord(store, id, messages);
    expect(await recordText(id)).toContain("The queue uses [redacted].");
  });

  it("ends when a save that knows another key comes in between, and leaves that save's work alone", async () => {
    const learned = "Zr4Jt7Bv2Mw9Fs6Kc1Xg8Qn3Ph5Ud0Le";
    const store = open();
    const id = await start(store);
    const messages: Message[] = [
      ...history(30).map((message) => ({
        ...message,
        content: `${message.content} ${"word ".repeat(4_000)}`,
      })),
      { role: "user", content: `The cache uses ${learned}.` },
    ];
    let slices = 0;
    await store.maskAhead(texts(messages), async () => {
      slices += 1;
      if (slices === 2) {
        registerHeldSecretValues([learned]);
        await persistTranscriptToRecord(store, id, messages);
      }
      return slices < 100;
    });
    expect(slices).toBe(2);
    work.strings = 0;
    await persistTranscriptToRecord(store, id, messages);
    expect(work.strings).toBeLessThan(20);
    expect(await recordText(id)).not.toContain(learned);
  });

  it("masks a message that another window changed or added after the work was done", async () => {
    const key = `sk-${"c3D4".repeat(8)}`;
    const store = open();
    const id = await start(store);
    const messages: Message[] = [{ role: "user", content: "The first question" }, ...history(3)];
    await persistTranscriptToRecord(open(), id, messages);
    await store.maskAhead(texts(messages), always);
    const changed: Message[] = [
      { role: "user", content: `The first question ${key}` },
      ...history(3),
    ];
    await persistTranscriptToRecord(open(), id, changed);
    // This window saves something else: it writes the record as the other window left it.
    await store.update(id, { metadata: { dispatched: "next" } });
    const saved = (await store.get(id))?.metadata?.["transcript"] as unknown as Message[];
    expect(saved[0]?.content).toBe("The first question [redacted]");
    expect(await recordText(id)).not.toContain(key);
  });

  it("leaves a very long message or word to the save, and does nothing before it may start", async () => {
    const store = open();
    const id = await start(store);
    const long = `start ${"word ".repeat(20_000)}`;
    work.strings = 0;
    const oneWord = `after ${"secret_token_key.".repeat(59)}`;
    const manyFlags = `run ${"--password ".repeat(600)}`;
    await store.maskAhead([long, oneWord, manyFlags], always);
    await store.maskAhead(["a short one"], async () => false);
    expect(work.strings).toBe(0);
    await store.maskAhead(
      [`after ${"secret_token_key.".repeat(58)}`, `run ${"--password ".repeat(400)}`],
      always,
    );
    expect(work.strings).toBe(2);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: long },
      { role: "user", content: oneWord },
    ]);
    expect(await recordText(id)).toContain(long);
    expect(await recordText(id)).toContain(oneWord);
  });

  it.each([
    ["a zero-width space", "\u200b"],
    ["a no-break space", "\u00a0"],
    ["an escape sequence", "\u001b[0m"],
    ["a JSON escape", "\\u200b"],
  ])("leaves a long message with %s to the save", async (_name, hidden) => {
    const store = open();
    const id = await start(store);
    const long = `start ${hidden} ${"word ".repeat(1_700)}`;
    work.strings = 0;
    await store.maskAhead([long], always);
    expect(work.strings).toBe(0);
    await store.maskAhead([long.slice(0, 7_900)], always);
    expect(work.strings).toBeGreaterThan(0);
    work.strings = 0;
    await store.maskAhead([`start\t\r\n ${"wörter — 日本 ".repeat(1_700)}`], always);
    expect(work.strings).toBeGreaterThan(0);
    await persistTranscriptToRecord(store, id, [{ role: "user", content: long }]);
    const saved = (await store.get(id))?.metadata?.["transcript"] as unknown as Message[];
    expect(saved[0]?.content).toContain("word word");
  });

  it("masks nothing while a command runs, goes on after it, and stops for good when a turn begins", async () => {
    const answers: ChatActivity[] = [
      "busy",
      "busy",
      "idle",
      "idle",
      "busy",
      "idle",
      "over",
      "idle",
    ];
    const masked: number[] = [];
    const long = Array.from(
      { length: 400 },
      (_, at): Message => ({ role: "user", content: `${at} ${"word ".repeat(6_000)}` }),
    );
    work.strings = 0;
    await maskChatAhead(open(), long, () => {
      masked.push(work.strings);
      return answers[masked.length - 1]!;
    });
    // One answer before the known values are read and one before each slice; the last "idle" is never asked for.
    expect(masked).toHaveLength(7);
    const [first, second, third, fourth, fifth, sixth, atTurn] = masked;
    expect([first, second, third, fourth]).toEqual([0, 0, 0, 0]);
    expect(fifth).toBeGreaterThan(0);
    expect(sixth).toBe(fifth);
    expect(atTurn).toBeGreaterThan(sixth!);
    expect(work.strings).toBe(atTurn);
    expect(atTurn).toBeLessThan(long.length);
  });
});
