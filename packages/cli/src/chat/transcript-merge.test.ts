import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type JsonValue, type Message, withFileStoreLock } from "@omega/core";
import { foldSteeringInput } from "../chat-steering.js";
import { liveSessionsDir } from "./live-sessions.js";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import {
  adoptSavedTranscript,
  dropWhatWasDeleted,
  followDeletion,
  noteDeletedMessages,
  persistTranscriptToRecord,
  resolveSessionRecord,
  restoreModelHistory,
  restoreTranscript,
  saveTranscriptsOnClose,
  updateSessionMetadata,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { frameSocietySteer, frameTurnSteer, isSteerIntoRunningTurn } from "./steer-delivery.js";
import { mergeTranscript, withRowsWrittenOver, type TranscriptSync } from "./transcript-merge.js";
import { withTurnOrigin } from "./transcript-turns.js";
import { TURN_INTERRUPTED_NO_REPLY_MARKER } from "./turn-history-markers.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTexts,
  savedTranscripts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const synced = (rows: readonly string[]): TranscriptSync => ({
  mine: rows,
  at: rows.map((_, index) => index),
  disk: rows,
});
/** Rows starting with "u" are questions; "note" rows are user rows the chat wrote itself, which open no turn. */
const merge = (sync: TranscriptSync, disk: readonly string[], mine: readonly string[]) => {
  const merged = mergeTranscript(
    sync,
    disk,
    mine,
    (index) => /^(?:u|note)/u.test(disk[index]!),
    (index) => mine[index]!.startsWith("u"),
  );
  const rows = merged.rows.map((row) => ("disk" in row ? disk[row.disk]! : mine[row.mine]!));
  expect(merged.at.map((index) => (index === undefined ? undefined : rows[index]))).toEqual(
    mine.map((row, index) => (merged.at[index] === undefined ? undefined : row)),
  );
  return { ...merged, rows };
};

describe("mergeTranscript", () => {
  it("writes this window's rows as they are when nobody else saved", () => {
    expect(merge(synced(["u1", "a1"]), ["u1", "a1"], ["u1", "a1", "u2"]).rows).toEqual([
      "u1",
      "a1",
      "u2",
    ]);
    expect(
      merge(synced(["u1", "a1", "u2", "a2"]), ["u1", "a1", "u2", "a2"], ["u1", "a1"]).rows,
    ).toEqual(["u1", "a1"]);
    expect(
      merge(synced(["u1", "a1", "u2", "a2"]), ["u1", "a1", "u2", "a2"], ["usummary", "u2", "a2"])
        .rows,
    ).toEqual(["usummary", "u2", "a2"]);
    expect(merge(synced(["u1", "a1"]), ["u1", "a1"], []).rows).toEqual([]);
  });

  it("keeps the other window's rows and each question beside its answer", () => {
    const sync = synced(["u1", "a1", "uA"]);
    expect(merge(sync, ["u1", "a1", "uA", "uB"], ["u1", "a1", "uA", "aA"]).rows).toEqual([
      "u1",
      "a1",
      "uA",
      "aA",
      "uB",
    ]);
    expect(merge(sync, ["u1", "a1", "uA", "uB", "aB"], ["u1", "a1", "uA", "aA"])).toMatchObject({
      foreign: [3, 4],
      rewrittenElsewhere: false,
    });
    expect(merge(synced(["u1", "a1"]), ["u1", "a1", "uB", "aB"], ["u1", "a1", "uA"]).rows).toEqual([
      "u1",
      "a1",
      "uB",
      "aB",
      "uA",
    ]);
  });

  it("never puts a new turn between another window's question and its answer", () => {
    // This window opened while the other one was still answering "uA".
    const sync = synced(["u1", "a1", "uA"]);
    const answered = ["u1", "a1", "uA", "aA"];
    expect(merge(sync, answered, ["u1", "a1", "uA", "uB"]).rows).toEqual([...answered, "uB"]);
    expect(merge(sync, answered, ["u1", "a1", "uA", "uB", "aB"]).rows).toEqual([
      ...answered,
      "uB",
      "aB",
    ]);
  });

  it("a note the chat added while it was answering stays with the question and its answer", () => {
    expect(merge(synced(["uA"]), ["uA", "uB", "aB"], ["uA", "note", "aA"]).rows).toEqual([
      "uA",
      "note",
      "aA",
      "uB",
      "aB",
    ]);
  });

  it("a rewind or a summary here leaves the other window's turn", () => {
    expect(
      merge(synced(["u1", "a1", "u2", "a2"]), ["u1", "a1", "u2", "a2", "uB", "aB"], ["u1", "a1"])
        .rows,
    ).toEqual(["u1", "a1", "uB", "aB"]);
    expect(
      merge(
        synced(["u1", "a1", "u2", "a2"]),
        ["u1", "a1", "u2", "a2", "uB", "aB"],
        ["usummary", "u2", "a2"],
      ).rows,
    ).toEqual(["usummary", "u2", "a2", "uB", "aB"]);
  });

  it("a summary in the other window is not undone by a new turn here", () => {
    expect(
      merge(
        synced(["u1", "a1", "u2", "a2"]),
        ["usummary", "u2", "a2"],
        ["u1", "a1", "u2", "a2", "u3"],
      ),
    ).toMatchObject({ rows: ["usummary", "u2", "a2", "u3"], rewrittenElsewhere: true });
    expect(merge(synced(["u1", "a1"]), [], ["u1", "a1", "u2"]).rows).toEqual(["u2"]);
  });

  it("a summary here does not bring back turns the other window removed", () => {
    const sync = synced(["u1", "a1", "u2", "a2", "u3", "a3"]);
    // The other window rewound "u2"; and it folded "u1" and "u2" while this one folds only "u1".
    expect(
      merge(sync, ["u1", "a1", "u3", "a3"], ["note summary", "u2", "a2", "u3", "a3"]).rows,
    ).toEqual(["note summary", "u3", "a3"]);
    expect(
      merge(sync, ["note other", "u3", "a3"], ["note summary", "u2", "a2", "u3", "a3"]).rows,
    ).toEqual(["note other", "note summary", "u3", "a3"]);
  });

  it("a summary here leaves the other window's answer beside its question", () => {
    // This window loaded "uA" while the other one was answering it; a third window's turn came in before that.
    expect(
      merge(
        { mine: ["u1", "a1", "uA"], at: [0, 1, 2], disk: ["u1", "a1", "uA"] },
        ["u1", "a1", "uX", "aX", "uA", "aA"],
        ["note summary", "uA"],
      ).rows,
    ).toEqual(["note summary", "uX", "aX", "uA", "aA"]);
  });

  it("a summary and a new question in one save go to the start and to the end", () => {
    const disk = ["u1", "a1", "u2", "a2", "uB", "aB"];
    const sync = synced(["u1", "a1", "u2", "a2"]);
    expect(merge(sync, disk, ["note summary", "u2", "a2", "u3"]).rows).toEqual([
      "note summary",
      "u2",
      "a2",
      "uB",
      "aB",
      "u3",
    ]);
    expect(merge(sync, disk, ["note summary", "u3"]).rows).toEqual([
      "note summary",
      "uB",
      "aB",
      "u3",
    ]);
  });

  it("the same question in two windows keeps its answer in each", () => {
    // This window asked "u go on" while the other one was answering "uB"; then that one asked "u go on", too.
    const sync = { ...synced(["uB", "u go on"]), asked: true };
    const disk = ["uB", "aB", "u go on", "u go on"];
    expect(merge(sync, disk, ["uB", "u go on", "aA"]).rows).toEqual([
      "uB",
      "aB",
      "u go on",
      "aA",
      "u go on",
    ]);
  });

  it("a note of this window goes into its own turn, never into the other window's answered one", () => {
    const sync = synced(["uA"]);
    const mine = ["uA", "note", "aB"];
    expect(merge(sync, ["uA", "aA"], mine).rows).toEqual(["uA", "aA", "note", "aB"]);
    expect(merge({ ...sync, asked: true }, ["uA", "aX"], mine).rows).toEqual([
      "uA",
      "note",
      "aB",
      "aX",
    ]);
    // Only a row this window wrote counts as asked here, also after a summary.
    expect(merge(sync, ["uA"], ["uA", "uB"]).asked).toBe(true);
    expect(merge(sync, ["uA"], ["uA"]).asked).toBe(false);
    expect(
      merge(
        { ...synced(["u1", "a1", "uB"]), asked: true },
        ["u1", "a1", "uB"],
        ["note summary", "uB"],
      ).asked,
    ).toBe(true);
  });
});

describe("withRowsWrittenOver", () => {
  /** "u1" is a question, "s1" a summary, and "a1+" the answer "a1" with a field that an older version drops. */
  const row = (text: string) => JSON.stringify(text.endsWith("+") ? { text, extra: 1 } : { text });
  const text = (saved: string) => (JSON.parse(saved) as { text: string }).text;
  const back = (known: readonly string[], disk: readonly string[], emptied = false) =>
    withRowsWrittenOver(known.map(row), disk.map(row), {
      isUser: (saved) => /^[us]/u.test(text(saved)),
      emptied,
      sameMessage: (saved) => text(saved).replace("+", ""),
    }).map(text);

  it("puts a lost turn after the one it followed", () => {
    expect(back(["u1", "a1", "u2", "a2"], ["u1", "a1", "o1", "b1"])).toEqual(
      ["u1", "a1", "o1", "b1", "u2", "a2"], // "o1" is no question here, so it belongs to the turn before
    );
    expect(back(["u1", "a1", "u2", "a2"], ["u1", "a1", "u3", "a3"])).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
      "u3",
      "a3",
    ]);
    expect(back(["u1", "a1", "u2", "a2", "u3", "a3"], ["u1", "a1", "u3", "a3", "u4"])).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
      "u3",
      "a3",
      "u4",
    ]);
  });

  it("fills no transcript again that was emptied, also after a new turn in it", () => {
    expect(back(["u1", "a1"], [], true)).toEqual([]);
    expect(back(["u1", "a1"], ["u2", "a2"], true)).toEqual(["u2", "a2"]);
    expect(back(["u1", "a1+", "u2", "a2"], ["u1", "a1"], true)).toEqual(["u1", "a1"]);
    // A summary, or a window that opened the session before its first turn, is no deletion.
    expect(back(["u1", "a1"], ["s1"])).toEqual(["u1", "a1", "s1"]);
    expect(back(["u1", "a1"], ["u2", "a2"])).toEqual(["u1", "a1", "u2", "a2"]);
  });

  it("keeps one row of a message, the one with more fields", () => {
    expect(back(["u1", "a1+", "u2", "a2"], ["u1", "a1", "u3"])).toEqual([
      "u1",
      "a1+",
      "u2",
      "a2",
      "u3",
    ]);
    expect(back(["u1", "a1"], ["u1", "a1+"])).toEqual(["u1", "a1+"]);
    expect(back(["u1", "a1+", "u2", "a2+"], ["u2", "a2", "u1", "a1"]).sort()).toEqual([
      "a1+",
      "a2+",
      "u1",
      "u2",
    ]);
  });

  it("never comes between a question and its answer, and gives a question its lost answer back", () => {
    expect(back(["u1", "u2", "a2"], ["u1", "a1"])).toEqual(["u1", "a1", "u2", "a2"]);
    expect(back(["u1", "a1"], ["u1", "u3", "a3"])).toEqual(["u1", "a1", "u3", "a3"]);
  });

  it("repeats no row that is still there", () => {
    expect(back(["u1", "a1", "u2", "a2"], ["u2", "a2", "u1", "a1"])).toHaveLength(4);
    const many = Array.from({ length: 2_100 }, (_, index) => `u${index}`);
    expect(back(many, ["x", ...[...many].reverse(), "y"])).toHaveLength(many.length + 2);
  });
});

interface OlderRow {
  role: string;
  content: string;
  compactedTurns?: number;
  author?: string;
}
type Rows = OlderRow[];

/**
 * A window of 1.9.0: it knows the rows it opened with and its own, and writes them over the record. It takes the lock of
 * the store as 1.9.0 does, so it never writes in the middle of a save of the other window.
 */
function olderWindow(
  workspace: string,
  records = path.join(workspace, ".omega", "chat-sessions.v2", "records"),
) {
  const file = path.join(records, readdirSync(records).find((name) => name.endsWith(".json"))!);
  const read = () =>
    JSON.parse(readFileSync(file, "utf8")) as {
      updatedAt: string;
      metadata: { transcript?: Rows };
    };
  // It keeps these four fields of a row and drops the others.
  let own: Rows = (read().metadata.transcript ?? []).map(
    ({ role, content, compactedTurns, author }) => ({
      role,
      content,
      ...(compactedTurns !== undefined ? { compactedTurns } : {}),
      ...(author !== undefined ? { author } : {}),
    }),
  );
  const index = path.join(records, "..", "index.json");
  return async (act: string | ((rows: Rows) => Rows)): Promise<void> => {
    own =
      typeof act === "string"
        ? [...own, { role: "user", content: act }, { role: "assistant", content: `old: ${act}` }]
        : act(own);
    await withFileStoreLock(index, "chat session store v2", async () => {
      const record = read();
      const updatedAt = new Date(
        Math.max(Date.now(), Date.parse(record.updatedAt) + 1),
      ).toISOString();
      // `/delete confirm` there also leaves its time in the record.
      const deleted = own.length === 0 ? { deletedAt: updatedAt } : {};
      const metadata = { ...record.metadata, ...deleted, transcript: own };
      writeFileSync(file, JSON.stringify({ ...record, updatedAt, metadata }));
    });
  };
}
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("a window of an older version on the same session", () => {
  const echo = () =>
    new ScriptedModel(
      (request) =>
        `reply to ${String(request.messages.filter((message) => message.role === "user").at(-1)?.content)}`,
    );
  const questions = (workspace: string) =>
    savedTexts(workspace, "shared").filter((text) => !/^(?:reply to|old:)/u.test(text));
  /** A turn is saved a moment after its answer is on screen. */
  const askAndSave = async (
    window: Awaited<ReturnType<typeof openWindow>>,
    workspace: string,
    text: string,
  ) => {
    await window.ask(text);
    await vi.waitFor(() => expect(savedTexts(workspace, "shared")).toContain(`reply to ${text}`));
    await pause();
  };

  it("loses no word of this window, keeps the order, and is named once", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const old = olderWindow(workspace);
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    for (const round of [1, 2, 3]) {
      await askAndSave(window, workspace, `new-${round}`);
      await old(`old-${round}`);
      expect(questions(workspace)).not.toContain(`new-${round}`);
      await pause();
    }
    await askAndSave(window, workspace, "new-4");
    expect(questions(workspace)).toHaveLength(8);
    expect(new Set(questions(workspace))).toEqual(
      new Set(["seed", "new-1", "new-2", "new-3", "new-4", "old-1", "old-2", "old-3"]),
    );
    const mine = questions(workspace).filter((text) => text.startsWith("new"));
    expect(mine).toEqual(["new-1", "new-2", "new-3", "new-4"]);
    const texts = savedTexts(workspace, "shared");
    for (const text of questions(workspace)) {
      const answer = text.startsWith("old") ? `old: ${text}` : `reply to ${text}`;
      expect(texts[texts.indexOf(text) + 1]).toBe(answer);
    }
    expect(
      printed(window.seen).split("An older version of Omega has this session open"),
    ).toHaveLength(2);
  }, 20_000);

  it("does not bring back what a window of this version removed", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const old = olderWindow(workspace);
    await old("old-1");
    const first = await openWindow(workspace, echo(), ["--session", "shared"]);
    await askAndSave(first, workspace, "first-1");
    const second = await openWindow(workspace, echo(), ["--session", "shared"]);
    await runLineChat(workspace, echo(), ["/rewind 1", "/exit"], ["--session", "shared"]);
    expect(questions(workspace)).toEqual(["seed", "old-1"]);
    await askAndSave(second, workspace, "second-1");
    expect(questions(workspace)).toEqual(["seed", "old-1", "second-1"]);
  });

  it("puts the turns back at the exit when the older window saved last", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const old = olderWindow(workspace);
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    await askAndSave(window, workspace, "new-1");
    await old("old-1");
    expect(questions(workspace)).toEqual(["seed", "old-1"]);
    await window.controller.shutdown!();
    expect(new Set(questions(workspace))).toEqual(new Set(["seed", "new-1", "old-1"]));
    expect(questions(workspace)).toHaveLength(3);
    // Nothing was missing for the next window, so it says nothing.
    const next = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(next.out).not.toContain("can be missing here");
  });

  it("says that turns can be missing when the older window saved after the newer one closed", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const old = olderWindow(workspace);
    await runLineChat(workspace, echo(), ["new-1", "/exit"], ["--session", "shared"]);
    await pause();
    await old("old-1");
    const note =
      "An older version of Omega saved this session last. Messages sent from a newer window can be missing here.";
    const line = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(line.out).toContain(note);
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    expect(printed(window.seen)).toContain(note);
    const other = await runLineChat(workspace, echo(), ["/resume shared", "/exit"]);
    expect(other.out).toContain(note);
    // The next save knows the session as it is now.
    await askAndSave(window, workspace, "new-2");
    const after = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(after.out).not.toContain("can be missing here");
  }, 20_000);

  it("does not say so when the older version only went on with the session", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "new-1", "/exit"], ["--session", "shared"]);
    await pause();
    await olderWindow(workspace)("old-1");
    const line = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(line.out).not.toContain("can be missing here");
  });

  /** Two turns in a session, an older window on it, and a window of this version that added a third turn. */
  const threeTurns = async () => {
    const dir = sessionWorkspace();
    const file = path.join(dir, "chat-sessions.json");
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const user = (content: string): Message => ({ role: "user", content });
    const answer = (content: string): Message => ({ role: "assistant", content });
    const store = new ChatSessionStoreV2(file);
    const record = await resolveSessionRecord(store, agent, "shared", "p", undefined);
    const scheduled = withTurnOrigin(user("q2"), "scheduled");
    const history = [user("q1"), answer("A1"), scheduled, answer("A2")];
    await persistTranscriptToRecord(store, record.id, history);
    const old = olderWindow(dir, path.join(dir, "chat-sessions.v2", "records"));
    const ask = async (question: string) => {
      await dropWhatWasDeleted(store, record.id); // as the chat does before each turn
      history.push(user(question), answer(`to ${question}`));
      await pause();
      expect(await persistTranscriptToRecord(store, record.id, history)).toEqual({ saved: true });
      await pause();
    };
    await ask("q3");
    const texts = async () => {
      const now = await new ChatSessionStoreV2(file).get(record.id);
      const rows = (now?.metadata?.transcript ?? []) as unknown as (OlderRow & {
        synthetic?: string;
      })[];
      return rows.map(
        (saved) => saved.content + (saved.synthetic !== undefined ? " (scheduled)" : ""),
      );
    };
    return { store, file, agent, record, history, old, ask, texts, user, answer, workspace: dir };
  };
  const whole = ["q1", "A1", "q2 (scheduled)", "A2", "q3", "to q3"];

  it("leaves a session empty that the older window deleted, at the exit and with the next turn", async () => {
    const { store, old, ask, texts } = await threeTurns();
    await old(() => []);
    await saveTranscriptsOnClose(store);
    expect(await texts()).toEqual([]);
    await ask("q4");
    expect(await texts()).toEqual(["q4", "to q4"]);
    await old(() => []);
    await old("o1");
    await saveTranscriptsOnClose(store);
    expect(await texts()).toEqual(["o1", "old: o1"]);
    // The same question again after the deletion does not bring the old turns back.
    await ask("q5");
    await old(() => []);
    await old("q5");
    await saveTranscriptsOnClose(store);
    expect(await texts()).toEqual(["q5", "old: q5"]);
  });

  it("keeps the turns of a session that the older window opened before its first turn, also after an earlier /delete", async () => {
    for (const deleted of [false, true]) {
      const { store, record, history, ask, texts, workspace } = await threeTurns();
      const stamp = { deletedAt: new Date().toISOString() };
      history.length = 0;
      expect(
        await persistTranscriptToRecord(store, record.id, [], undefined, { replace: true }),
      ).toEqual({ saved: true });
      if (deleted) {
        const { metadata } = (await store.get(record.id))!;
        await store.update(record.id, { metadata: { ...metadata, ...stamp } });
      }
      const old = olderWindow(workspace, path.join(workspace, "chat-sessions.v2", "records"));
      await ask("n1");
      await ask("n2");
      await old("o1");
      await saveTranscriptsOnClose(store);
      expect((await texts()).sort()).toEqual(["n1", "n2", "o1", "old: o1", "to n1", "to n2"]);
    }
  });

  it("leaves a session empty that a window of this version deleted after the older one saved", async () => {
    const { store, file, record, old, texts } = await threeTurns();
    await old("o1");
    await pause();
    const other = new ChatSessionStoreV2(file);
    adoptSavedTranscript(other, (await other.get(record.id))!);
    await persistTranscriptToRecord(other, record.id, [], undefined, { replace: true });
    await saveTranscriptsOnClose(store);
    expect(await texts()).toEqual([]);
  });

  it("repeats no message that has a field the older version drops, and keeps the field", async () => {
    const { store, old, ask, texts } = await threeTurns();
    for (const round of [1, 2]) {
      await old(`o${round}`);
      await pause();
      await (round === 1 ? ask("q4") : saveTranscriptsOnClose(store));
    }
    const now = await texts();
    expect(now).toHaveLength(12);
    expect(now.slice(0, 6)).toEqual(whole);
    expect(new Set(now).size).toBe(12);
  });

  it("puts the turns back in every session the window wrote, and in none it only opened", async () => {
    const { store, file, agent, record, old, texts, user, answer } = await threeTurns();
    const next = await resolveSessionRecord(store, agent, "next", "p", undefined);
    await persistTranscriptToRecord(store, next.id, [user("n1"), answer("N1")]);
    const reader = new ChatSessionStoreV2(file);
    adoptSavedTranscript(reader, (await reader.get(record.id))!);
    await old("o1");
    expect(await texts()).toEqual(["q1", "A1", "q2", "A2", "o1", "old: o1"]);
    await saveTranscriptsOnClose(reader);
    expect(await texts()).toHaveLength(6);
    await saveTranscriptsOnClose(store);
    expect((await texts()).slice(0, 6)).toEqual(whole);
  });

  it("names a window that can remove turns, at the start and under the last line", async () => {
    const workspace = sessionWorkspace();
    const dir = liveSessionsDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${process.ppid}.json`);
    const entry = {
      protocol: "omega-live-session/v1",
      pid: process.ppid,
      sessionId: "shared",
      workspace,
      surface: "line",
      state: "idle",
    };
    writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
    let err = "";
    const stderr = { write: (text: string) => ((err += text), true) };
    const chat = (isTty = false) =>
      runLineChat(workspace, echo(), ["hello", "/exit"], ["--session", "shared"], undefined, {
        stderr,
        isTty,
      });
    const line = await chat();
    expect(line.out).toContain(
      `An older version of Omega has this session open too (process ${process.ppid}).`,
    );
    expect(line.out).toContain(
      "Type /restart in that window now, while this one is open. A /rewind or /compact there does not hold while this window is open.",
    );
    expect(line.out).not.toContain("Turns from both are saved");
    // A script reads the last line of 1.x on stdout; what is new goes to stderr.
    const note = `An older version of Omega still has this session open (process ${process.ppid}). Close it without sending a message there`;
    expect(line.out.slice(line.out.indexOf("session saved"))).not.toContain(note);
    expect(err).toContain(note);
    const { out } = await chat(true);
    expect(out.slice(out.indexOf("Saved. "))).toContain(note);
    writeFileSync(file, JSON.stringify({ ...entry, mergesSaves: true }), { mode: 0o600 });
    err = "";
    expect((await chat()).out + err).not.toContain("An older version of Omega");
  });
});

describe("one session open in two windows", () => {
  const echo = () =>
    new ScriptedModel(
      (request) =>
        `reply to ${String(request.messages.filter((message) => message.role === "user").at(-1)?.content)}`,
    );

  it("keeps every turn of both, in the full-screen chat", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const first = await openWindow(workspace, echo(), ["--session", "shared"]);
    const second = await openWindow(workspace, echo(), ["--session", "shared"]);
    await first.ask("first-1");
    await second.ask("second-1");
    await first.ask("first-2");
    await second.ask("second-2");
    await first.controller.shutdown?.();
    await second.controller.shutdown?.();
    const texts = savedTexts(workspace, "shared");
    expect(texts.filter((_, index) => index % 2 === 0)).toEqual([
      "seed",
      "first-1",
      "second-1",
      "first-2",
      "second-2",
    ]);
    expect(texts).toHaveLength(10);
    expect(printed(second.seen)).toContain("Another window is also saving to this session.");
    expect(printed(first.seen).split("Another window is also saving")).toHaveLength(2);
    const reopened = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(reopened.out).toContain("5 turns restored");
  });

  it("keeps what another window adds to a session that was taken up with /resume", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const window = await openWindow(workspace, echo(), ["--session", "another"]);
    window.controller.dispatchSlash!("/resume shared");
    await vi.waitFor(() => expect(window.controller.currentSessionId?.()).toBe("shared"), 20_000);
    await vi.waitFor(() => expect(printed(window.seen)).toContain("is open again: "), 20_000);
    await runLineChat(workspace, echo(), ["next door", "/exit"], ["--session", "shared"]);
    await window.ask("here");
    await vi.waitFor(() => expect(savedTexts(workspace, "shared")).toContain("reply to here"));
    expect(savedTexts(workspace, "shared").filter((text) => !text.startsWith("reply"))).toEqual([
      "seed",
      "next door",
      "here",
    ]);
  }, 40_000);

  it("a /compact in both windows brings no turn back and repeats none", async () => {
    const workspace = sessionWorkspace();
    const details = " with enough words to be worth a summary".repeat(40); // a short history is not folded
    const model = () =>
      new ScriptedModel((request) => {
        const last = String(request.messages.filter((row) => row.role === "user").at(-1)?.content);
        return last.endsWith(details) ? `reply to ${last}` : "a summary of the turns before";
      });
    const seed = ["one", "two", "three", "four"].map((name) => name + details);
    await runLineChat(workspace, model(), [...seed, "/exit"], ["--session", "shared"]);
    const first = await openWindow(workspace, model(), ["--session", "shared"]);
    const second = await openWindow(workspace, model(), ["--session", "shared"]);
    /** Every saved row but the summaries. */
    const saved = () => {
      const texts = savedTexts(workspace, "shared").filter((text) => !text.startsWith("[Earlier"));
      return texts.map((text) => text.replace(details, ""));
    };
    const compact = async (window: typeof first, keep: number) => {
      const before = savedTexts(workspace, "shared").join();
      window.controller.dispatchSlash!(`/compact --keep-recent ${keep}`);
      await vi.waitFor(() => {
        const now = savedTexts(workspace, "shared").join();
        expect(now.length > 0 && now !== before).toBe(true);
      }, 20_000);
    };
    await compact(first, 1);
    expect(saved()).toEqual(["four", "reply to four"]);
    await compact(second, 3); // this window still shows "two" and "three"
    expect(saved()).toEqual(["four", "reply to four"]);
    await first.ask(`five${details}`);
    await second.ask(`six${details}`);
    const turns = ["four", "reply to four", "five", "reply to five", "six", "reply to six"];
    await vi.waitFor(() => expect(saved()).toEqual(turns), 20_000); // the answer is saved after its turn has settled
  }, 60_000);

  it("keeps turns that overlap, and each question beside its answer", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    await Promise.all([
      runLineChat(workspace, echo(), ["one", "two", "/exit"], ["--session", "shared"]),
      runLineChat(workspace, echo(), ["three", "four", "/exit"], ["--session", "shared"]),
    ]);
    const texts = savedTexts(workspace, "shared");
    expect(texts.filter((_, index) => index % 2 === 0).sort()).toEqual([
      "four",
      "one",
      "seed",
      "three",
      "two",
    ]);
    for (let index = 0; index < texts.length; index += 2)
      expect(texts[index + 1]).toContain(texts[index]!);
  });

  it("a window opened during the other one's turn adds its own turn after that turn", async () => {
    const file = path.join(sessionWorkspace(), "sessions.json");
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const open = async () => {
      const saved = new ChatSessionStoreV2(file);
      const record = await resolveSessionRecord(saved, agent, "shared", "p", undefined);
      adoptSavedTranscript(saved, record);
      const history: Message[] = [...restoreTranscript(record)];
      return async (...rows: Message[]) => {
        history.push(...rows);
        expect(await persistTranscriptToRecord(saved, record.id, history)).toEqual({ saved: true });
        const now = await saved.get(record.id);
        return restoreTranscript(now!).map((row) => String(row.content));
      };
    };
    const user = (content: string): Message => ({ role: "user", content });
    const answer = (content: string): Message => ({ role: "assistant", content });
    const first = await open();
    await first(user("one"));
    const second = await open();
    await first(answer("reply to one"));
    await second(user("two"));
    expect(await second(answer("reply to two"))).toEqual([
      "one",
      "reply to one",
      "two",
      "reply to two",
    ]);
    // A message sent into a running turn is saved with that turn's answer, and stays with its question.
    await first(user("three"));
    await second(user("four"), answer("reply to four"));
    for (const steered of [
      frameTurnSteer("shorter"),
      frameSocietySteer("writer", "shorter"),
      frameSocietySteer("writer [draft]", "shorter"),
    ])
      expect(isSteerIntoRunningTurn(steered)).toBe(true);
    const steered = frameTurnSteer("shorter");
    expect((await first(user(steered), answer("reply to three"))).slice(4)).toEqual([
      "three",
      steered,
      "reply to three",
      "four",
      "reply to four",
    ]);
    // A message sent after an interrupt looks similar, but it is a turn of its own.
    const afterInterrupt = foldSteeringInput("shorter", { interruptedTurn: 1, partialChars: 9 });
    expect(isSteerIntoRunningTurn(afterInterrupt)).toBe(false);
  });

  it("a /delete confirm in one window empties the other one too, before its next turn", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["the secret", "/exit"], ["--session", "shared"]);
    const model = echo();
    const first = await openWindow(workspace, echo(), ["--session", "shared"]);
    const second = await openWindow(workspace, model, ["--session", "shared"]);
    await second.ask("before");
    await vi.waitFor(() => expect(savedTexts(workspace, "shared")).toHaveLength(4));
    first.controller.dispatchSlash!("/delete confirm");
    await vi.waitFor(() => expect(savedTexts(workspace, "shared")).toEqual([]));

    await second.ask("after");
    await vi.waitFor(() =>
      expect(savedTexts(workspace, "shared")).toEqual(["after", "reply to after"]),
    );
    const sent = model.lastConversation().filter(({ role }) => role !== "system");
    expect(sent.map(({ text }) => text)).toEqual(["after"]);
    expect(printed(second.seen)).toContain("This chat was deleted in another window");
    // The same words as before the deletion are new ones now.
    await second.ask("before");
    await vi.waitFor(() =>
      expect(savedTexts(workspace, "shared")).toEqual([
        "after",
        "reply to after",
        "before",
        "reply to before",
      ]),
    );
    expect(printed(second.seen).split("This chat was deleted in another window")).toHaveLength(2);
  }, 40_000);

  it("a /fork after a deletion in the other window takes nothing of the deleted chat along", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["the secret", "/exit"], ["--session", "shared"]);
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    await runLineChat(workspace, echo(), ["/delete confirm", "/exit"], ["--session", "shared"]);
    window.controller.dispatchSlash!("/fork copy");
    await vi.waitFor(() => expect(printed(window.seen)).toContain("deleted in another window"));
    await window.ask("after");
    await vi.waitFor(() => expect(savedTexts(workspace)).toContain("reply to after"));
    expect(savedTexts(workspace).filter((text) => text.includes("the secret"))).toEqual([]);
  }, 40_000);

  /** A session with one turn, and a window on it that holds this turn. */
  const held = async () => {
    const file = path.join(sessionWorkspace(), "sessions.json");
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const store = new ChatSessionStoreV2(file);
    const record = await resolveSessionRecord(store, agent, "shared", "p", undefined);
    adoptSavedTranscript(store, record);
    const user = (content: string): Message => ({ role: "user", content });
    const answer = (content: string): Message => ({ role: "assistant", content });
    const history = [user("the secret"), answer("a secret answer")];
    followDeletion(store, history, () => undefined);
    expect(await persistTranscriptToRecord(store, record.id, history)).toEqual({ saved: true });
    const texts = async () =>
      restoreTranscript((await store.get(record.id))!).map((row) => row.content);
    const deleteElsewhere = async () => {
      const other = new ChatSessionStoreV2(file);
      adoptSavedTranscript(other, (await other.get(record.id))!);
      await persistTranscriptToRecord(other, record.id, [], undefined, { replace: true });
      await updateSessionMetadata(other, record.id, { deletedAt: new Date().toISOString() });
    };
    const openStore = () => new ChatSessionStoreV2(file);
    return { store, record, history, user, answer, texts, deleteElsewhere, openStore };
  };

  it("a summary of a deleted session is not saved, and the words leave the open conversation", async () => {
    const { store, record, history, user, answer, texts, deleteElsewhere } = await held();
    await deleteElsewhere();
    history.splice(0, 2, user(`${COMPACT_SUMMARY_HEADER} the secret`), answer("a secret answer"));
    history.push(user("next"));
    await persistTranscriptToRecord(store, record.id, history);
    expect(await texts()).toEqual([]);
    expect(history).toEqual([]);
  });

  it("an answer that was under way when the other window deleted the session is not saved", async () => {
    for (const isAskedBefore of [true, false]) {
      const { store, record, history, user, answer, texts, deleteElsewhere } = await held();
      history.push(user("what did I tell you?"));
      if (isAskedBefore) await persistTranscriptToRecord(store, record.id, history);
      await deleteElsewhere();
      history.push(answer("You told me: the secret"));
      await persistTranscriptToRecord(store, record.id, history);
      expect(await texts()).toEqual([]);
      expect(history).toEqual([]);
      history.push(user("hello"), answer("Hello!"));
      await persistTranscriptToRecord(store, record.id, history);
      expect(await texts()).toEqual(["hello", "Hello!"]);
    }
  });

  it("nor is one that comes after this window has deleted the session itself", async () => {
    const { store, record, history, user, answer, texts } = await held();
    history.push(user("what did I tell you?"));
    noteDeletedMessages(history);
    history.length = 0;
    const deletedAt = new Date().toISOString();
    await persistTranscriptToRecord(store, record.id, [], undefined, { replace: true, deletedAt });
    history.push(answer("You told me: the secret"));
    await persistTranscriptToRecord(store, record.id, history);
    expect(await texts()).toEqual([]);
    expect(history).toEqual([]);
  });

  it("keeps a summary that the other window made after this one deleted the session", async () => {
    const { store, record, history, user, answer, texts, openStore } = await held();
    noteDeletedMessages(history);
    history.length = 0;
    const deletedAt = new Date().toISOString();
    await persistTranscriptToRecord(store, record.id, [], undefined, { replace: true, deletedAt });
    const other = openStore();
    adoptSavedTranscript(other, (await other.get(record.id))!);
    const summary = `${COMPACT_SUMMARY_HEADER} we chose blue`;
    await persistTranscriptToRecord(other, record.id, [
      user(summary),
      user("next"),
      answer("fine"),
    ]);
    // `/resume` here, and a turn after it.
    const saved = (await store.get(record.id))!;
    history.push(...restoreTranscript(saved));
    adoptSavedTranscript(store, saved, history);
    history.push(user("go on"), answer("done"));
    await persistTranscriptToRecord(store, record.id, history);
    const now = await texts();
    expect(now.slice(1)).toEqual(["next", "fine", "go on", "done"]);
    expect(now[0]).toContain("we chose blue");
  });

  it("keeps a plan that was loaded between the deletion and the late answer", async () => {
    const { store, record, history, user, answer, texts } = await held();
    history.push(user("what did I tell you?"));
    noteDeletedMessages(history);
    history.length = 0;
    const deletedAt = new Date().toISOString();
    await persistTranscriptToRecord(store, record.id, [], undefined, { replace: true, deletedAt });
    const plan: Message = {
      role: "user",
      content: "the plan",
      metadata: { omegaSyntheticTurn: "saved-plan" },
    };
    history.push(plan, answer("You told me: the secret"));
    await persistTranscriptToRecord(store, record.id, history);
    expect(await texts()).toEqual(["the plan"]);
    expect(history).toEqual([plan]);
    history.push(user("start"), answer("ok"));
    await persistTranscriptToRecord(store, record.id, history);
    expect(await texts()).toEqual(["the plan", "start", "ok"]);
  });

  it("in the full screen, the answer under way goes with the session that is deleted next door", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["the secret", "/exit"], ["--session", "shared"]);
    let release = (): void => undefined;
    const answers = new Promise<void>((resolve) => (release = resolve));
    const model = new ScriptedModel(async (_, call) => {
      if (call > 1) return "Hello!";
      await answers;
      return "You told me: the secret";
    });
    const window = await openWindow(workspace, model, ["--session", "shared"]);
    const asked = window.ask("what did I tell you?");
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await runLineChat(workspace, echo(), ["/delete confirm", "/exit"], ["--session", "shared"]);
    release();
    await asked;
    await vi.waitFor(() => expect(printed(window.seen)).toContain("deleted in another window"));
    expect(savedTexts(workspace, "shared")).toEqual([]);
    await window.ask("hello");
    await vi.waitFor(() => expect(savedTexts(workspace, "shared")).toEqual(["hello", "Hello!"]));
  }, 40_000);

  it("a save that was already on its way does not bring back what this or another window deleted", async () => {
    for (const isHere of [true, false]) {
      const { store, record, history, user, texts, deleteElsewhere } = await held();
      history.push(user("the last question before it"));
      const onItsWay = [...history];
      if (isHere) {
        noteDeletedMessages(onItsWay);
        history.length = 0;
        await persistTranscriptToRecord(store, record.id, history, undefined, { replace: true });
        await updateSessionMetadata(store, record.id, { deletedAt: new Date().toISOString() });
      } else {
        await deleteElsewhere();
        await dropWhatWasDeleted(store, record.id);
        expect(history).toEqual([]);
      }
      await persistTranscriptToRecord(store, record.id, onItsWay);
      expect(await texts()).toEqual([]);
      history.push(user("the secret")); // the same words, said again
      await persistTranscriptToRecord(store, record.id, history);
      expect(await texts()).toEqual(["the secret"]);
    }
  });

  it("two saves of one window in the same moment repeat nothing", async () => {
    const { store, record, history, user, answer, texts } = await held();
    const saves = ["one", "two", "three"].map((name) => {
      history.push(user(name), answer(`to ${name}`));
      return persistTranscriptToRecord(store, record.id, history);
    });
    await Promise.all(saves);
    expect(await texts()).toEqual(history.map((row) => row.content));
  });

  it("the message that is about to be sent stays when the rest was deleted in the other window", async () => {
    const { store, record, history, user, deleteElsewhere } = await held();
    await deleteElsewhere();
    const asked = user("hello");
    history.push(asked);
    await dropWhatWasDeleted(store, record.id, asked);
    expect(history).toEqual([asked]);
  });

  it("saved messages that cannot be read stay where they are kept, once, however often both windows save", async () => {
    const { store, record, history, user, answer, texts, openStore } = await held();
    const saved = (await store.get(record.id))!.metadata!;
    const damaged = { role: "user", content: { from: "a later version" } };
    await openStore().update(record.id, {
      metadata: { transcript: [damaged, ...(saved.transcript as JsonValue[])] },
    });
    for (const name of ["one", "two"]) {
      history.push(user(name), answer(`to ${name}`));
      await persistTranscriptToRecord(store, record.id, history);
    }
    expect(await texts()).toEqual(history.map((row) => row.content));
    expect((await store.get(record.id))!.metadata).toMatchObject({ unreadMessages: [damaged] });
    expect(JSON.stringify(await store.get(record.id)).split("a later version")).toHaveLength(2);
  });

  it("line mode says once that another window is saving too", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const lines = async function* () {
      yield "one\n";
      const saved = () => savedTexts(workspace, "shared");
      await vi.waitFor(() => expect(saved()).toContain("reply to one"), 20_000);
      await runLineChat(workspace, echo(), ["next door", "/exit"], ["--session", "shared"]);
      yield "two\n";
      await vi.waitFor(() => expect(seen).toContain("Another window is also saving"), 20_000);
      yield "/exit\n";
    };
    let seen = "";
    const stdout = { write: (text: string) => ((seen += text), true) };
    await runLineChat(workspace, echo(), lines(), ["--session", "shared"], undefined, { stdout });
    expect(seen.split("Another window is also saving to this session.")).toHaveLength(2);
  }, 40_000);

  it("a masked value in a saved message does not repeat the message", async () => {
    const workspace = sessionWorkspace();
    const key = `sk-${"a1B2c3D4".repeat(5)}`;
    await runLineChat(
      workspace,
      new ScriptedModel(() => "ok"),
      [`my key is ${key}`, "next", "/exit"],
      ["--session", "shared"],
    );
    const texts = savedTexts(workspace, "shared");
    expect(texts).toHaveLength(4);
    expect(texts[0]).not.toContain(key);
  });

  it("/delete confirm still empties the record", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(
      workspace,
      echo(),
      ["seed", "/delete confirm", "/exit"],
      ["--session", "shared"],
    );
    expect(savedTranscripts(workspace)[0]!.rows).toEqual([]);
  });

  it("says at the start that another running chat has the session open", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const dir = liveSessionsDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${process.ppid}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        protocol: "omega-live-session/v1",
        pid: process.ppid,
        sessionId: "shared",
        workspace,
        surface: "line",
        startedAt: "",
        updatedAt: "",
        state: "idle",
        mergesSaves: true,
      }),
    );
    chmodSync(file, 0o600);
    const line = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(line.out).toContain(
      "This chat is also open in another window. What you write in one does not show in the other. Choose this chat in /resume to bring in what was written there, or /fork to go on here alone.",
    );
    // The notice about the folder is for a chat with another session (another-chat.pty.test.ts).
    expect(line.out).not.toContain("Another chat is open");
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    expect(printed(window.seen)).toContain("This chat is also open in another window.");
    const other = await runLineChat(workspace, echo(), ["/resume shared", "/exit"]);
    expect(other.out).toContain("This chat is also open in another window.");
  });
});

describe("a resumed chat with a turn marker", () => {
  it("saves each row once after the resume: the marker row keeps its place", async () => {
    const file = path.join(sessionWorkspace(), "sessions.json");
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const first = new ChatSessionStoreV2(file);
    const record = await resolveSessionRecord(first, agent, "marked", "p", undefined);
    adoptSavedTranscript(first, record);
    const marker: Message = { role: "system", content: TURN_INTERRUPTED_NO_REPLY_MARKER };
    const before: Message[] = [{ role: "user", content: "q1" }, marker, { role: "user", content: "q2" }, { role: "assistant", content: "a2" }];
    expect(await persistTranscriptToRecord(first, record.id, before)).toEqual({ saved: true });

    const resumed = new ChatSessionStoreV2(file);
    const saved = (await resumed.get(record.id))!;
    const history = restoreModelHistory(saved);
    expect(history.map((row) => row.content)).toEqual(["q1", TURN_INTERRUPTED_NO_REPLY_MARKER, "q2", "a2"]);
    adoptSavedTranscript(resumed, saved, history);
    history.push({ role: "user", content: "q3" }, { role: "assistant", content: "a3" });
    expect(await persistTranscriptToRecord(resumed, record.id, history)).toEqual({ saved: true });

    expect(restoreModelHistory((await new ChatSessionStoreV2(file).get(record.id))!).map((row) => row.content)).toEqual([
      "q1", TURN_INTERRUPTED_NO_REPLY_MARKER, "q2", "a2", "q3", "a3",
    ]);
  });
});
