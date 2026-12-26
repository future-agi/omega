/** The finished steps of a running turn: each one is written once, and a chat whose process ended finds them again. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DurableRunRecord, Message, ToolCall } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { createRunningSteps, withStepsFromFiles } from "./running-steps.js";
import {
  adoptSavedTranscript,
  chatSessionSummaries,
  createForkedSession,
  listChatSessionSummaries,
  peekChatSessions,
  persistTranscriptToRecord,
  resolveSessionRecord,
  restoreTranscript,
  stepsFolder,
  withKeptSteps,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { endedTurnRow } from "./turn-checkpoint.js";
import {
  dropAnsweredTurnWork,
  historyWithTurnWork,
  LAST_STEPS_CAN_BE_MISSING,
  ROOM_TO_GO_ON,
  savedTurnWork,
  turnWorkOf,
} from "./turn-work.js";
import { TURN_LOST } from "./turn-work-done.js";
import { LIVE_SESSION_PROTOCOL, liveSessionsDir } from "./live-sessions.js";
import { resolveContinueTarget } from "./session-switch.js";
import { resumedTranscriptMessages } from "./transcript-turns.js";
import { createUnfinishedTurn, STEPS_NOT_KEPT } from "./unfinished-turn.js";

vi.setConfig({ testTimeout: 30_000 });
const folders: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const folder of folders.splice(0)) {
    chmodSync(folder, 0o700);
    rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});
const home = (): string => {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-running-steps-"));
  folders.push(folder);
  return folder;
};

const question: Message = { role: "user", content: "read all the notes" };
const agent = { id: "a", name: "a", model: "m", instructions: "i" };
const call = (n: number) =>
  ({ id: `n${n}`, name: "file_read", arguments: { path: `${n}.md` } }) as unknown as ToolCall;

/** A turn that runs: its steps come one after the other, and the runtime keeps its rows of them. */
class Turn {
  readonly calls: ToolCall[] = [];
  readonly results: { id: string; name: string; ok: boolean; content: string }[] = [];
  readonly committed: Message[] = [];
  constructor(private readonly content = (n: number) => `content of ${n}`) {}
  begin(): void {
    this.calls.push(call(this.calls.length + 1));
  }
  end(): void {
    const n = this.calls.length;
    const content = this.content(n);
    this.results.push({ id: `n${n}`, name: "file_read", ok: true, content });
    this.committed.push(
      { role: "assistant", content: "", toolCalls: [call(n)] },
      { role: "tool", name: "file_read", toolCallId: `n${n}`, content },
    );
  }
  steps(count = 1): this {
    for (let at = 0; at < count; at += 1) {
      this.begin();
      this.end();
    }
    return this;
  }
  now = () => ({
    calls: [...this.calls],
    results: [...this.results],
    committed: [...this.committed],
  });
  row = (): Message => endedTurnRow(TURN_LOST, this.now(), { note: LAST_STEPS_CAN_BE_MISSING })!;
}

const filesIn = (folder: string) =>
  existsSync(folder) ? readdirSync(folder).filter((name) => name.startsWith("steps-")) : [];
const allLinesIn = (folder: string) =>
  filesIn(folder)
    .sort()
    .flatMap((name) => readFileSync(path.join(folder, name), "utf8").trimEnd().split("\n"));
/** The finished ones. */
const linesIn = (folder: string) => allLinesIn(folder).filter((line) => !line.includes(',"open":'));
/** What the next request holds of the results. */
const results = (messages: readonly Message[]) =>
  historyWithTurnWork(messages, ROOM_TO_GO_ON, () => true)
    .filter(({ role }) => role === "tool")
    .map(({ content }) => String(content));
const contents = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => `content of ${from + at}`);
const again = (row: Message, folder: string | undefined) =>
  withStepsFromFiles([question, row], folder, "r");

describe("the steps of a running turn", () => {
  it("are written once each, and the chat holds the running one alone", () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn();
    const steps = createRunningSteps(() => folder);
    let row = steps.keep(turn.row.call(turn.steps()));
    for (let n = 2; n <= 60; n += 1) {
      const before = linesIn(folder).join("\n").length;
      row = steps.keep(turn.steps().row());
      expect(linesIn(folder).join("\n").length - before).toBeLessThan(400);
      expect(turnWorkOf(row)!.rows).toHaveLength(0);
    }
    expect(linesIn(folder)).toHaveLength(60);
    turn.begin();
    row = steps.keep(turn.row());
    expect(turnWorkOf(row)!.rows).toHaveLength(2);
    expect(linesIn(folder)).toHaveLength(60);
    expect(JSON.stringify(savedTurnWork(row)).length).toBeLessThan(1_500);
    expect(results(again(row, folder))).toEqual([
      ...contents(1, 60),
      expect.stringContaining("nobody knows how far it came"),
    ]);
  });

  it("are written in a straight line: three times the steps, three times the bytes", () => {
    const bytesOf = (count: number): number => {
      const folder = path.join(home(), "chat");
      const turn = new Turn((n) => `${n} `.repeat(400));
      const steps = createRunningSteps(() => folder);
      let bytes = 0;
      const sizes = new Map<string, number>();
      for (let n = 0; n < count; n += 10) {
        bytes += JSON.stringify(savedTurnWork(steps.keep(turn.steps(10).row()))).length;
        for (const name of filesIn(folder)) {
          const { size } = statSync(path.join(folder, name));
          bytes += size - (sizes.get(name) ?? 0);
          sizes.set(name, size);
        }
      }
      expect(filesIn(folder).length).toBeLessThanOrEqual(3);
      return bytes / count;
    };
    expect(bytesOf(900) / bytesOf(300)).toBeLessThan(1.4);
  });

  it("stand in two files at the most, the newest of them, and the next request says how many are not there", () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn((n) => `${n}:${"x".repeat(100_000)}`);
    const steps = createRunningSteps(() => folder);
    let row = question;
    for (let n = 1; n <= 45; n += 1) row = steps.keep(turn.steps().row());
    const files = turnWorkOf(row)!.files!;
    expect(files).toHaveLength(2);
    const opened = again(row, folder);
    const kept = turnWorkOf(opened[1]!)!.rows.length / 2;
    expect(kept).toBeGreaterThan(10);
    expect(kept).toBeLessThan(24);
    const sent = historyWithTurnWork(opened, ROOM_TO_GO_ON, () => true);
    expect(sent.at(-2)!.content).toBe(`45:${"x".repeat(100_000)}`);
    expect(sent.at(-1)!.content).toContain("older steps are not shown here.)");
  });

  it("keep their numbers in a turn so long that the oldest are not held any more", () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn().steps(10_050);
    const steps = createRunningSteps(() => folder);
    steps.keep(turn.row());
    const row = steps.keep(turn.steps(2).row());
    expect(linesIn(folder).at(-1)).toContain('"at":10051,');
    const opened = turnWorkOf(again(row, folder)[1]!)!;
    expect(opened.steps).toBe(10_052);
    expect(opened.rows.at(-1)!.content).toBe("content of 10052");
    expect(new Set(opened.rows.map(({ toolCallId }) => toolCallId)).size).toBe(
      opened.rows.length / 2 + 1,
    );
  });

  it("of many calls at once are written when all of them have come back", () => {
    const folder = path.join(home(), "chat");
    const steps = createRunningSteps(() => folder);
    const calls = [call(1), call(2), call(3)];
    const back = (n: number) => ({ id: `n${n}`, name: "file_read", ok: true, content: `r${n}` });
    const half = endedTurnRow(TURN_LOST, { calls, results: [back(3), back(1)] })!;
    const row = steps.keep(half);
    expect(linesIn(folder)).toEqual([]);
    expect(results(again(row, folder))).toEqual(["r1", expect.any(String), "r3"]);
    const whole = steps.keep(
      endedTurnRow(TURN_LOST, {
        calls,
        results: [back(3), back(1), back(2)],
        committed: [
          { role: "assistant", content: "", toolCalls: calls },
          ...calls.map(({ id }): Message => ({ role: "tool", toolCallId: id, content: `r${id}` })),
        ],
      })!,
    );
    expect(linesIn(folder)).toHaveLength(1);
    expect(results(again(whole, folder))).toEqual(["rn1", "rn2", "rn3"]);
  });

  /** 60 short steps, then one of many calls whose long results come one by one. The runtime has none of it yet. */
  const longStep = (count: number, long: (n: number) => string) => {
    const folder = path.join(home(), "chat");
    const steps = createRunningSteps(() => folder);
    const turn = new Turn();
    let saved = steps.keep(turn.steps(60).row());
    const calls = Array.from({ length: count }, (_, at) => call(61 + at));
    const back: Turn["results"] = [];
    const now = (committed: readonly Message[] = []): Message => {
      const before = turn.now();
      const row = endedTurnRow(TURN_LOST, {
        calls: [...before.calls, ...calls],
        results: [...before.results, ...back],
        committed: [...before.committed, ...committed],
      })!;
      const kept = steps.keep(row);
      if (steps.isDue()) {
        saved = kept;
        steps.isSaved();
      }
      return kept;
    };
    steps.isSaved();
    now();
    for (const { id, name } of calls) {
      back.push({ id, name, ok: true, content: long(Number(id.slice(1))) });
      now();
    }
    const commit = () =>
      now([
        { role: "assistant", content: "", toolCalls: calls },
        ...back.map(
          ({ id, content }): Message => ({
            role: "tool",
            name: "file_read",
            toolCallId: id,
            content,
          }),
        ),
      ]);
    const known = () => results(again(JSON.parse(JSON.stringify(saved)) as Message, folder));
    return { folder, known, commit };
  };

  it.each([
    [6, (n: number) => `${n}:${"x".repeat(300_000)}`],
    [12, (n: number) => `${n}:${"x".repeat(100_000)}`],
    [5, (n: number) => `${n}:${"注文".repeat(150_000)}`],
  ])("before a long step of %i calls stay, while it runs and when it has ended", (count, long) => {
    const { folder, known, commit } = longStep(count, long);
    const heads = () => known().map((text) => text.slice(0, 13));
    const expected = [
      ...contents(1, 60),
      ...Array.from({ length: count }, (_, at) => long(61 + at)),
    ].map((text) => text.slice(0, 13));
    expect(heads()).toEqual(expected);
    // Each result stands there once.
    const running = filesIn(folder).find((name) => name.startsWith("steps-0-"))!;
    const size = statSync(path.join(folder, running)).size;
    expect(size).toBeLessThan(1.1 * count * Buffer.byteLength(long(61)) + 2_000);
    commit();
    expect(heads()).toEqual(expected);
  });

  it("of more than a file is read again for are cut, and none is missing", () => {
    const { folder, known, commit } = longStep(14, (n) => `${n}:${"x".repeat(390_000)}`);
    const heads = [...contents(1, 60), ...Array.from({ length: 14 }, (_, at) => `${61 + at}:xx`)];
    expect(known().map((text) => text.slice(0, text.startsWith("c") ? undefined : 5))).toEqual(
      heads,
    );
    commit();
    expect(known().map((text) => text.slice(0, text.startsWith("c") ? undefined : 5))).toEqual(
      heads,
    );
    for (const name of filesIn(folder).filter((file) => !file.startsWith("steps-0-")))
      expect(statSync(path.join(folder, name)).size).toBeLessThan(4_000_000);
  });

  it("that all come in one write stand in a file that is read again", () => {
    const folder = path.join(home(), "chat");
    const steps = createRunningSteps(() => folder);
    const turn = new Turn((n) =>
      n > 90 ? `${n}:${"x".repeat(390_000)}` : `${n}:${"x".repeat(10_000)}`,
    );
    steps.keep(turn.steps(90).row());
    const row = steps.keep(turn.steps(9).row());
    for (const name of filesIn(folder))
      expect(statSync(path.join(folder, name)).size).toBeLessThan(4_000_000);
    const known = results(again(row, folder));
    expect(known.at(-1)).toMatch(/^99:x/u);
    expect(known.length).toBeGreaterThan(50);
  });

  it("keep a step whose arguments alone are longer than that", () => {
    const folder = path.join(home(), "chat");
    const long = { ...call(1), arguments: { path: "1.md", content: "y".repeat(3_000_000) } };
    const row = endedTurnRow(TURN_LOST, {
      calls: [long, call(2)],
      results: [],
      committed: [
        { role: "assistant", content: "", toolCalls: [long] },
        { role: "tool", name: "file_read", toolCallId: "n1", content: "written" },
      ],
    })!;
    const kept = createRunningSteps(() => folder).keep(row);
    const opened = turnWorkOf(again(kept, folder)[1]!)!;
    expect(opened.steps).toBe(2);
    expect(opened.rows[0]!.toolCalls![0]!.arguments).toMatchObject({ path: "1.md" });
    expect(opened.rows[1]!.content).toBe("written");
  });

  it("are read back but for a last line that the end of the process cut", () => {
    const folder = path.join(home(), "chat");
    const row = createRunningSteps(() => folder).keep(new Turn().steps(5).row());
    const file = path.join(folder, filesIn(folder)[0]!);
    truncateSync(file, statSync(file).size - 40);
    expect(results(again(row, folder))).toEqual(contents(1, 4));
    writeFileSync(file, `${readFileSync(file, "utf8")}\n[1,2]\n{"role":"system"}\nnull\n`);
    expect(results(again(row, folder))).toEqual(contents(1, 4));
  });

  it("are read once when the process ended between the file and the saved chat", () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn().steps(3);
    const steps = createRunningSteps(() => folder);
    turn.begin();
    const saved = steps.keep(turn.row()); // the fourth still runs, so it stands in the chat
    turn.end();
    steps.keep(turn.steps(2).row()); // and in the file, with two more; the chat is not saved again
    expect(turnWorkOf(saved)!.rows).toHaveLength(2);
    const opened = again(saved, folder);
    expect(results(opened)).toEqual(contents(1, 6));
    expect(savedTurnWork(opened[1]!, "r")).toEqual(savedTurnWork(saved, "r"));
  });

  it("stand in the files alone while the saved chat is not written again, the running one too", { timeout: 120_000 }, () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn();
    const steps = createRunningSteps(() => folder);
    const saves: number[] = [];
    let saved = question;
    for (let n = 1; n <= 100; n += 1) {
      turn.begin();
      const begun = steps.keep(turn.row());
      if (steps.isDue()) {
        saved = begun;
        steps.isSaved();
        saves.push(n);
      }
      turn.end();
      steps.keep(turn.row());
    }
    expect(saves).toEqual([1, 2, 4, 8, 16, 32, 64]);
    // Beside them only what ran last, in a file of its own.
    expect(linesIn(folder)).toHaveLength(100);
    expect(allLinesIn(folder)).toHaveLength(101);
    expect(results(again(saved, folder))).toEqual(contents(1, 100));
    turn.begin();
    steps.keep(turn.row());
    steps.keep(turn.row());
    expect(linesIn(folder)).toHaveLength(100);
    expect(allLinesIn(folder)).toHaveLength(101);
    const opened = again(saved, folder);
    expect(turnWorkOf(opened[1]!)!.steps).toBe(101);
    expect(results(opened).at(-1)).toContain("nobody knows how far it came");
  });

  it("ask for a save for the first file, after one that failed, and when nothing can be written; a later file is found without", () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn((n) => `${n}:${"x".repeat(100_000)}`);
    const steps = createRunningSteps(() => folder);
    const saves: number[] = [];
    let saved = question;
    for (let n = 1; n <= 45; n += 1) {
      const row = steps.keep(turn.steps().row());
      expect(filesIn(folder).length).toBeLessThanOrEqual(2);
      if (!steps.isDue()) continue;
      saves.push(n);
      if (n === 8) continue; // this one failed
      steps.isSaved();
      saved = row;
    }
    expect(saves).toEqual([1, 2, 4, 8, 9, 18, 36]);
    const opened = again(saved, folder);
    expect(turnWorkOf(opened[1]!)!.steps).toBe(45);
    expect(results(opened).at(-1)).toMatch(/^45:x/u);
    const none = createRunningSteps(() => undefined);
    for (let n = 1; n <= 3; n += 1) {
      none.keep(turn.row());
      expect(none.isDue()).toBe(true);
      none.isSaved();
    }
  });

  it("leave the list in the row when their files are gone", () => {
    const folder = path.join(home(), "chat");
    const row = createRunningSteps(() => folder).keep(new Turn().steps(3).row());
    rmSync(folder, { recursive: true });
    const sent = historyWithTurnWork(again(row, folder), ROOM_TO_GO_ON, () => true);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.content).toContain('- file_read {"path":"3.md"}: finished');
  });

  it("are masked while they run, also with a key that became known since", () => {
    const folder = path.join(home(), "chat");
    const key = "words-of-an-own-provider-0815";
    const steps = createRunningSteps(() => folder);
    const calls = [call(1), call(2)];
    const back = (n: number, content: string) => ({
      id: `n${n}`,
      name: "file_read",
      ok: true,
      content,
    });
    steps.keep(endedTurnRow(TURN_LOST, { calls, results: [back(1, `the key is ${key}`)] })!);
    expect(allLinesIn(folder).join()).toContain(key);
    registerHeldSecretValues([key]);
    steps.keep(
      endedTurnRow(TURN_LOST, { calls, results: [back(1, `the key is ${key}`), back(2, "r2")] })!,
    );
    expect(allLinesIn(folder).join()).not.toContain("own-provider");
    expect(allLinesIn(folder).join()).toContain("r2");
  });

  it("are masked, also with a key that became known after they were written", () => {
    const folder = path.join(home(), "chat");
    const key = "words-of-an-own-provider-4711";
    const turn = new Turn((n) => (n === 2 ? `the key is ${key}` : `content of ${n}`));
    const steps = createRunningSteps(() => folder);
    steps.keep(turn.steps(3).row());
    expect(linesIn(folder).join()).toContain(key);
    registerHeldSecretValues([key]);
    const row = steps.keep(turn.steps().row());
    expect(filesIn(folder)).toHaveLength(1);
    expect(linesIn(folder)).toHaveLength(4);
    expect(linesIn(folder).join()).not.toContain("own-provider");
    expect(results(again(row, folder))[3]).toBe("content of 4");
  });

  it.skipIf(process.platform === "win32")(
    "are for the person alone, and nothing is written through a link",
    () => {
      const root = home();
      const folder = path.join(root, "tool-output", "chat");
      createRunningSteps(() => folder).keep(new Turn().steps().row());
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(folder, filesIn(folder)[0]!)).mode & 0o777).toBe(0o600);
      const elsewhere = home();
      const linked = path.join(root, "linked");
      symlinkSync(elsewhere, linked);
      const steps = createRunningSteps(() => path.join(linked, "chat"));
      const row = steps.keep(new Turn().steps(2).row());
      expect(steps.hasFailed()).toBe(true);
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(results([question, row])).toEqual(contents(1, 2));
    },
  );

  it("stay with the chat, the newest of them, when nothing can be written, and one sentence says so", async () => {
    vi.useFakeTimers();
    const root = home();
    writeFileSync(path.join(root, "chat"), "a file where the folder should be");
    const saved: Message[] = [];
    const said = vi.fn();
    const running = createUnfinishedTurn(
      async (row) => void saved.push(row),
      () => path.join(root, "chat"),
      said,
    );
    const turn = new Turn((n) => `${n}:${"x".repeat(1_000)}`);
    for (let n = 10; n <= 200; n += 10) {
      running.note(turn.steps(10).now);
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(said).toHaveBeenCalledTimes(1);
    expect(STEPS_NOT_KEPT).toContain("Omega works on.");
    const length = JSON.stringify(savedTurnWork(saved.at(-1)!)).length;
    expect(length).toBeGreaterThan(50_000);
    expect(length).toBeLessThan(150_000);
    expect(results([question, saved.at(-1)!]).at(-1)).toMatch(/^200:x/u);
  });

  it("are named by the next save when the store was busy", async () => {
    vi.useFakeTimers();
    const folder = path.join(home(), "chat");
    let saved = question;
    let tries = 0;
    const running = createUnfinishedTurn(
      async (row) => {
        tries += 1;
        if (tries <= 2) return { saved: false, warning: "the session store is busy" };
        saved = row;
        return { saved: true };
      },
      () => folder,
    );
    const turn = new Turn();
    running.note(turn.steps(20).now);
    for (let n = 21; n <= 32; n += 1) {
      await vi.advanceTimersByTimeAsync(600);
      running.note(turn.steps().now);
    }
    await vi.advanceTimersByTimeAsync(600);
    expect(tries).toBe(3);
    expect(results(again(saved, folder))).toEqual(contents(1, 32));
  });

  it("that stand in a file already stay there when the disk is full later", () => {
    const folder = path.join(home(), "chat");
    const turn = new Turn();
    const steps = createRunningSteps(() => folder);
    steps.keep(turn.steps(3).row());
    const file = path.join(folder, filesIn(folder)[0]!);
    const text = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file); // no line can be appended to it
    let row = steps.keep(turn.steps().row());
    row = steps.keep(turn.steps().row());
    rmSync(file, { recursive: true });
    writeFileSync(file, text);
    expect(steps.hasFailed()).toBe(true);
    expect(results(again(row, folder))).toEqual(contents(1, 5));
  });
});

describe("a saved chat with a running turn", () => {
  /** A window on the chat "s1" of a project, as another program has it. */
  const window = async (root: string, sessionId = "s1") => {
    const store = new ChatSessionStoreV2(path.join(root, ".omega", "chat-sessions.json"));
    const record = await resolveSessionRecord(store, agent, sessionId, "p");
    const messages = restoreTranscript(record);
    adoptSavedTranscript(store, record, messages);
    const history = withKeptSteps(store, record, messages);
    const save = (rows: readonly Message[]) => persistTranscriptToRecord(store, record.id, rows);
    return { store, record, history, save, folder: stepsFolder(store, sessionId)! };
  };
  const rowsOf = (record: DurableRunRecord | undefined) =>
    record?.metadata?.["transcript"] as { content: string; turnWork?: { files?: string[] } }[];
  const killedAt = async (root: string, count: number) => {
    const one = await window(root);
    const steps = createRunningSteps(() => one.folder);
    const turn = new Turn();
    const { save } = one;
    await save([question, steps.keep(turn.steps(count - 1).row())]);
    await save([question, steps.keep(turn.steps().row())]);
    return { ...one, steps, turn };
  };

  it("gives every step to the program that opens it after the end of the first one, and saves it as it stood", async () => {
    const root = home();
    const { record } = await killedAt(root, 30);
    const second = await window(root);
    expect(results(second.history)).toEqual(contents(1, 30));
    const before = rowsOf(await second.store.get(record.id));
    expect(before[1]!.turnWork!.files).toHaveLength(1);
    await persistTranscriptToRecord(second.store, record.id, [
      ...second.history,
      { role: "user", content: "/continue" },
    ]);
    expect(rowsOf(await second.store.get(record.id)).slice(0, 2)).toEqual(before);
    expect(filesIn(second.folder)).toHaveLength(1);
    expect(results((await window(root)).history)).toEqual(contents(1, 30));
  });

  it("tells the person of the steps that only the file holds", async () => {
    const root = home();
    const one = await window(root);
    const steps = createRunningSteps(() => one.folder);
    const turn = new Turn();
    await one.save([question, steps.keep(turn.steps(1).row())]);
    steps.keep(turn.steps(29).row());
    const shown = resumedTranscriptMessages((await window(root)).history);
    expect(shown.at(-1)?.text).toContain("after 30 steps");
  });

  it("has no file any more when the turn is over", async () => {
    const root = home();
    const { save, folder, record, store } = await killedAt(root, 12);
    await save([question, new Turn().steps(12).row()]);
    expect(filesIn(folder)).toEqual([]);
    expect(rowsOf(await store.get(record.id))[1]!.turnWork!.files).toBeUndefined();
    expect(results((await window(root)).history)).toEqual(contents(1, 12));
    await save([question, { role: "assistant", content: "All are read." }]);
    expect(rowsOf(await store.get(record.id))[1]!.turnWork).toBeUndefined();
  });

  it("is not changed by a second window that opens it meanwhile", async () => {
    const root = home();
    const first = await killedAt(root, 5);
    const second = await window(root);
    await persistTranscriptToRecord(second.store, second.record.id, [
      ...second.history,
      { role: "user", content: "and what is the time?" },
      { role: "assistant", content: "Noon." },
    ]);
    const row = first.steps.keep(first.turn.steps(4).row());
    expect(first.steps.hasFailed()).toBe(false);
    await first.save([question, row]);
    expect(results((await window(root)).history)).toEqual(contents(1, 9));
    await first.save([question, { role: "assistant", content: "All are read." }]);
    const rows = rowsOf(await first.store.get(first.record.id)).map(({ content }) => content);
    expect(rows.filter((content) => content.includes("the chat ended before"))).toEqual([]);
    expect(rows).toEqual(expect.arrayContaining(["All are read.", "Noon."]));
    expect(filesIn(first.folder)).toEqual([]);
  });

  it("loses the files that it never came to name too when the turn is over", async () => {
    const root = home();
    const { folder, save } = await window(root);
    const steps = createRunningSteps(() => folder);
    const turn = new Turn((n) => `${n}:${"x".repeat(100_000)}`);
    await save([question, steps.keep(turn.steps().row())]);
    for (let n = 2; n <= 30; n += 1) steps.keep(turn.steps().row());
    expect(filesIn(folder)).toHaveLength(2);
    expect(results((await window(root)).history).at(-1)).toMatch(/^30:x/u);
    await save([question, { role: "assistant", content: "All are read." }]);
    expect(filesIn(folder)).toEqual([]);
    steps.keep(turn.steps().row());
    expect(filesIn(folder)).toEqual([]);
  });

  it("is the newest one while a message runs in it, also for --continue", async () => {
    const root = home();
    const { steps, turn } = await killedAt(root, 3);
    const other = await window(root, "s2");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await other.save([question, { role: "assistant", content: "Done." }]);
    const newest = async () => [
      resolveContinueTarget(await listChatSessionSummaries(other.store, "p", "")),
      resolveContinueTarget(chatSessionSummaries(await peekChatSessions([], root, {}), "p", "")),
    ];
    expect(await newest()).toMatchObject([{ sessionId: "s2" }, { sessionId: "s2" }]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    steps.keep(turn.steps().row());
    expect(await newest()).toMatchObject([{ sessionId: "s1" }, { sessionId: "s1" }]);
  });

  it("keeps its steps when a second window has its answer and the first one is still open", async () => {
    const root = home();
    vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
    try {
      const open = path.join(liveSessionsDir(), `${process.ppid}.json`);
      mkdirSync(path.dirname(open), { recursive: true });
      const startedAt = new Date().toISOString();
      const entry = { protocol: LIVE_SESSION_PROTOCOL, pid: process.ppid, sessionId: "s1" };
      writeFileSync(open, JSON.stringify({ ...entry, workspace: root, startedAt }));
      const { folder, record, steps, turn } = await killedAt(root, 30);
      const answered = async (words: string) => {
        const { store, history, save } = await window(root);
        const messages: Message[] = [...history, { role: "user", content: words }];
        dropAnsweredTurnWork(messages, words);
        // They are paid for no more in this window.
        expect(results(messages)).toEqual([]);
        await save([...messages, { role: "assistant", content: "Written." }]);
        return rowsOf(await store.get(record.id))[1]!.turnWork?.files;
      };
      expect(await answered("write it down")).toHaveLength(1);
      expect(await answered("write that down too")).toHaveLength(1);
      expect(filesIn(folder)).toHaveLength(1);
      steps.keep(turn.steps().row());
      expect(steps.hasFailed()).toBe(false);
      expect(linesIn(folder)).toHaveLength(31);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives a fork the steps themselves, and none of its files", async () => {
    const root = home();
    await killedAt(root, 8);
    const second = await window(root);
    const fork = await createForkedSession(second.store, agent, "s1", "p", second.history, "s2");
    const recordId = (fork as { durableRunId: string }).durableRunId;
    const row = rowsOf(await second.store.get(recordId))[1]!;
    expect(row.turnWork!.files).toBeUndefined();
    await persistTranscriptToRecord(second.store, recordId, [
      ...second.history,
      { role: "user", content: "go on" },
    ]);
    expect(rowsOf(await second.store.get(recordId))[1]!.turnWork!.files).toBeUndefined();
    rmSync(second.folder, { recursive: true });
    const text = JSON.stringify(rowsOf(await second.store.get(recordId)));
    for (const content of contents(1, 8)) expect(text).toContain(content);
  });

  it("loses its files with the chat, and a turn that still runs in another window brings none back", async () => {
    const root = home();
    const first = await killedAt(root, 6);
    const second = await window(root);
    await persistTranscriptToRecord(second.store, second.record.id, [], undefined, {
      replace: true,
      deletedAt: new Date().toISOString(),
    });
    expect(filesIn(first.folder)).toEqual([]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const said = vi.fn();
    const running = createUnfinishedTurn(
      (row) => first.save([question, row]),
      () => first.folder,
      said,
    );
    running.note(first.turn.steps().now);
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    await running.end();
    expect(rowsOf(await first.store.get(first.record.id))).toEqual([]);
    expect(filesIn(first.folder)).toEqual([]);
    expect(said).not.toHaveBeenCalled();
  });

  it.each([
    ["deleted", { replace: true, deletedAt: "2026-12-26T00:00:00.000Z" }, 0],
    ["answered", undefined, 1],
  ])(
    "that another window has %s in the middle of a turn is no full disk",
    async (_how, options, rows) => {
      const root = home();
      const first = await window(root);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const said = vi.fn();
      const turn = new Turn();
      let saves = 0;
      const running = createUnfinishedTurn(
        async (row) => {
          const done = await first.save([question, row]);
          saves += 1;
          return done;
        },
        () => first.folder,
        said,
      );
      /** A save writes real files, however fast the clock of the test goes. */
      const saveWith = async (count: number): Promise<void> => {
        const before = saves;
        running.note(turn.steps(count).now);
        await vi.waitFor(() => expect(saves).toBeGreaterThan(before), { timeout: 20_000 });
      };
      await saveWith(5);
      expect(linesIn(first.folder)).toHaveLength(5);
      const second = await window(root);
      const answered: Message[] = [question, { role: "assistant", content: "Seen." }];
      await persistTranscriptToRecord(
        second.store,
        second.record.id,
        options === undefined ? answered : [],
        undefined,
        options,
      );
      expect(filesIn(first.folder)).toEqual([]);
      for (let n = 0; n < 3; n += 1) await saveWith(2);
      vi.useRealTimers();
      await running.end();
      expect(said).not.toHaveBeenCalled();
      expect(filesIn(first.folder)).toEqual([]);
      const saved = rowsOf(await first.store.get(first.record.id)).filter(
        ({ turnWork }) => turnWork,
      );
      expect(saved).toHaveLength(rows);
      if (rows > 0) expect(results((await window(root)).history)).toEqual(contents(1, 11));
    },
  );

  it("that an older version saved forgets its file, and the file goes", async () => {
    const root = home();
    const { record, folder, store } = await killedAt(root, 4);
    const [file] = filesIn(folder);
    // It reads the row's text and saves the row without a field that it does not know.
    const saved = (await store.get(record.id))!;
    const rows = rowsOf(saved).map(({ turnWork: _, ...row }) => row);
    const at = path.join(root, ".omega", "chat-sessions.v2", "records", `${record.id}.json`);
    writeFileSync(
      at,
      JSON.stringify({ ...saved, metadata: { ...saved.metadata, transcript: rows } }),
    );
    const after = await killedAt(root, 3);
    expect(results((await window(root)).history)).toEqual(contents(1, 3));
    expect(filesIn(folder)).toContain(file);
    const old = Date.now() / 1000 - 2 * 24 * 60 * 60;
    utimesSync(path.join(folder, file!), old, old);
    await after.save([question, { role: "assistant", content: "Done." }]);
    expect(filesIn(folder)).toEqual([]);
  });
});
