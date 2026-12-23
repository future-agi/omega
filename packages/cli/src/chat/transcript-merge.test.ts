import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@omega/core";
import { foldSteeringInput } from "../chat-steering.js";
import { liveSessionsDir } from "./live-sessions.js";
import {
  adoptSavedTranscript,
  persistTranscriptToRecord,
  resolveSessionRecord,
  restoreTranscript,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { frameSocietySteer, frameTurnSteer, isSteerIntoRunningTurn } from "./steer-delivery.js";
import { mergeTranscript, type TranscriptSync } from "./transcript-merge.js";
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
      }),
    );
    chmodSync(file, 0o600);
    const line = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(line.out).toContain(
      `This session is also open in another window (process ${process.ppid}).`,
    );
    // The notice about the folder is for a chat with another session (another-chat.pty.test.ts).
    expect(line.out).not.toContain("Another chat is open");
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    expect(printed(window.seen)).toContain(
      `This session is also open in another window (process ${process.ppid}).`,
    );
    const other = await runLineChat(workspace, echo(), ["/resume shared", "/exit"]);
    expect(other.out).toContain(
      `This session is also open in another window (process ${process.ppid}).`,
    );
  });
});
