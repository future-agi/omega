import { afterEach, describe, expect, it, vi } from "vitest";
import {
  noteTranscriptNotSaved,
  noteTranscriptSaveRuns,
  runningTranscriptSaves,
  noteTranscriptOnDisk,
  sessionExitForScript,
  sessionExitLine,
  transcriptSaveIsOpen,
  unansweredMessageNote,
} from "./session-saves.js";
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
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { currentLiveChatSessionRef } from "./session-switch.js";

afterEach(cleanSessionSaveFixtures);

const never = (): Promise<string> => new Promise(() => {});

describe("a message is saved when it is sent", () => {
  it("the full-screen chat has it on disk while the model is still answering", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(never);
    const window = await openWindow(workspace, model);
    window.controller.submit("first question");
    await vi.waitFor(() => expect(model.requests).toHaveLength(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(savedTexts(workspace)).toEqual(["first question"]));
  });

  it("line mode has it on disk before the model is called", async () => {
    const workspace = sessionWorkspace();
    const onDisk: string[][] = [];
    await runLineChat(
      workspace,
      new ScriptedModel((_request, call) => {
        onDisk.push(savedTexts(workspace));
        return `answer ${call}`;
      }),
      ["first question", "second question", "/exit"],
    );
    expect(onDisk).toEqual([["first question"], ["first question", "answer 1", "second question"]]);
    expect(savedTexts(workspace)).toEqual([
      "first question",
      "answer 1",
      "second question",
      "answer 2",
    ]);
  });

  it("closing mid-answer keeps the question and the reply so far", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(never);
    model.stream = async function* () {
      yield { kind: "model.stream.delta" as const, content: "The capital of France is Pa" };
      await never();
    };
    const window = await openWindow(workspace, model);
    window.controller.submit("first question");
    await vi.waitFor(() => expect(JSON.stringify(window.seen)).toContain("France"), {
      timeout: 20_000,
    });
    await window.controller.shutdown?.();
    expect(savedTexts(workspace)[0]).toBe("first question");
    expect(savedTexts(workspace)[1]).toContain("The capital of France");
  });

  it("closing between Enter and the start of the turn keeps the question", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel((_request, call) => `answer ${call}`);
    const window = await openWindow(workspace, model);
    await window.ask("first question");
    window.controller.willSubmit?.("second question");
    await window.controller.shutdown?.();
    window.controller.submit("second question");
    expect(savedTexts(workspace)).toEqual([
      "first question",
      "answer 1",
      "second question",
      "[cut off: the chat closed before this turn finished]",
    ]);
    expect(model.requests).toHaveLength(1);
  });

  it("closing between Enter and the start of the first turn of a new chat keeps the question", async () => {
    const workspace = sessionWorkspace();
    const window = await openWindow(
      workspace,
      new ScriptedModel((_request, call) => `answer ${call}`),
    );
    window.controller.willSubmit?.("only question");
    await window.controller.shutdown?.();
    expect(savedTexts(workspace)).toEqual([
      "only question",
      "[cut off: the chat closed before this turn finished]",
    ]);
  });

  it("the next chat says which message was never answered", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(never);
    const window = await openWindow(workspace, model);
    window.controller.submit("first question");
    await vi.waitFor(() => expect(savedTexts(workspace)).toEqual(["first question"]), {
      timeout: 20_000,
    });
    const sessionId = savedTranscripts(workspace)[0]!.sessionId;
    const line = await runLineChat(
      workspace,
      new ScriptedModel(() => "hello"),
      ["/exit"],
      ["--session", sessionId],
    );
    expect(line.out).toContain("Your last message has no saved answer");
    const again = await openWindow(workspace, new ScriptedModel(() => "hello"), [
      "--session",
      sessionId,
    ]);
    expect(printed(again.seen)).toContain("Your last message has no saved answer");
    expect(again.seen.messages.map((message) => message.text)).toContain("first question");
  });
});

describe("a save that failed", () => {
  const texts = ["first question", "answer 1", "second question", "answer 2"];
  const full = (): { mockRestore: () => void } =>
    vi
      .spyOn(ChatSessionStoreV2.prototype, "updateFrom")
      .mockRejectedValue(Object.assign(new Error("no space left"), { code: "ENOSPC" }));

  it("is made again when line mode closes", async () => {
    const workspace = sessionWorkspace();
    let disk: { mockRestore: () => void } | undefined;
    const lines = async function* () {
      yield "first question\n";
      disk = full();
      yield "second question\n";
      expect(savedTexts(workspace)).toEqual(texts.slice(0, 2));
      disk.mockRestore();
      yield "/exit\n";
    };
    const { out } = await runLineChat(
      workspace,
      new ScriptedModel((_request, call) => `answer ${call}`),
      lines(),
    );
    expect(out).toContain("not saved to session transcript: no space left on the disk (ENOSPC)");
    expect(savedTexts(workspace)).toEqual(texts);
    expect(out).toContain("session saved — resume:");
  });

  it("is made again when the full-screen chat closes", async () => {
    const workspace = sessionWorkspace();
    const window = await openWindow(
      workspace,
      new ScriptedModel((_request, call) => `answer ${call}`),
    );
    window.controller.submit(texts[0]!);
    await vi.waitFor(() => expect(savedTexts(workspace)).toEqual(texts.slice(0, 2)), {
      timeout: 20_000,
    });
    const disk = full();
    // Until the turn is over: closed before that, the chat saves the answer as one that was cut off.
    await window.ask(texts[2]!);
    await vi.waitFor(() => expect(printed(window.seen)).toContain("(ENOSPC)"), { timeout: 20_000 });
    expect(JSON.stringify(window.seen)).toContain("answer 2");
    expect(savedTexts(workspace)).toEqual(texts.slice(0, 2));
    disk.mockRestore();
    await window.controller.shutdown?.();
    expect(savedTexts(workspace)).toEqual(texts);
  });
});

describe("the exit line", () => {
  const resume = "resume: omega chat --continue";

  it("says saved only after a save", () => {
    noteTranscriptOnDisk("r1", []);
    expect(sessionExitLine({ recordId: "r1", resume })).toMatch(
      /^session not saved — .*nothing to resume/u,
    );
    noteTranscriptOnDisk("r1", [{ role: "user" }]);
    expect(sessionExitLine({ recordId: "r1", resume })).toBe(`session saved — ${resume}\n`);
    const user = { role: "user" } as const;
    const answer = { role: "assistant" } as const;
    noteTranscriptNotSaved("r1", [user, answer, user], "disk full (ENOSPC)");
    expect(sessionExitLine({ recordId: "r1", resume })).toBe(
      `session saved without your last message (disk full (ENOSPC)) — ${resume}\n`,
    );
    noteTranscriptNotSaved("r1", [user, answer, user, answer, user], "disk full (ENOSPC)");
    expect(sessionExitLine({ recordId: "r1", resume })).toBe(
      `session saved without your last 2 messages (disk full (ENOSPC)) — ${resume}\n`,
    );
    // Only the answer is missing, or a summary made the chat shorter than what is saved.
    noteTranscriptNotSaved("r1", [user, answer], "disk full (ENOSPC)");
    expect(sessionExitLine({ recordId: "r1", resume })).toBe(
      `session saved only up to an earlier message (disk full (ENOSPC)) — ${resume}\n`,
    );
    noteTranscriptNotSaved("r2", [user], "disk full (ENOSPC)");
    expect(sessionExitLine({ recordId: "r2", resume })).toBe(
      "session not saved — disk full (ENOSPC), so there is nothing to resume\n",
    );
  });

  it("a script reads the line of 1.x on stdout, and the rest on stderr", () => {
    const plainResume = `${resume} (or --session s1)`;
    const named = `${resume} --backend px (or --session s1 --backend px)`;
    noteTranscriptOnDisk("r3", [{ role: "user" }]);
    expect(sessionExitForScript({ recordId: "r3", resume: named, plainResume })).toEqual({
      stdout: "session saved — resume: omega chat --continue (or --session s1)\n",
      stderr: `with the same model — ${named}\n`,
    });
    expect(sessionExitForScript({ recordId: "r3", resume: plainResume, plainResume }).stderr).toBe(
      "",
    );
    noteTranscriptNotSaved("r3", [{ role: "user" }, { role: "assistant" }], "disk full (ENOSPC)");
    expect(sessionExitForScript({ recordId: "r3", resume: named, plainResume })).toEqual({
      stdout: "session saved — resume: omega chat --continue (or --session s1)\n",
      stderr: `session saved only up to an earlier message (disk full (ENOSPC)) — ${named}\n`,
    });
    noteTranscriptNotSaved("r4", [{ role: "user" }], "disk full (ENOSPC)");
    expect(sessionExitForScript({ recordId: "r4", resume: named, plainResume })).toEqual({
      stdout: "",
      stderr: "session not saved — disk full (ENOSPC), so there is nothing to resume\n",
    });
  });

  it("waits for a save that runs, and for the one that is tried again on exit", async () => {
    let finish = (): void => {};
    noteTranscriptOnDisk("r3", [{ role: "user" }]);
    expect(transcriptSaveIsOpen("r3")).toBe(false);
    const save = new Promise<void>((resolve) => {
      finish = resolve;
    });
    noteTranscriptSaveRuns("r3", save);
    expect(transcriptSaveIsOpen("r3")).toBe(true);
    finish();
    await save;
    await Promise.resolve();
    expect(transcriptSaveIsOpen("r3")).toBe(false);
    noteTranscriptNotSaved("r3", [{ role: "user" }], "disk full (ENOSPC)");
    expect(transcriptSaveIsOpen("r3")).toBe(true);
  });

  it("does not say saved while the last save still runs", async () => {
    let finish = (): void => {};
    const run = (recordId: string): void =>
      noteTranscriptSaveRuns(
        recordId,
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
    noteTranscriptOnDisk("r5", [{ role: "user" }]);
    expect(runningTranscriptSaves("r5")).toBeUndefined();
    run("r5");
    expect(sessionExitLine({ recordId: "r5", resume })).toBe(
      `session saved only up to an earlier message (the last save did not finish before the chat closed) — ${resume}\n`,
    );
    const first = finish;
    const saves = runningTranscriptSaves("r5");
    run("r5"); // one more, started while the first still runs
    let ended = false;
    void saves?.then(() => {
      ended = true;
    });
    first();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ended).toBe(false);
    finish();
    await saves;
    expect(sessionExitLine({ recordId: "r5", resume })).toBe(`session saved — ${resume}\n`);
    noteTranscriptOnDisk("r6", []);
    run("r6");
    expect(sessionExitLine({ recordId: "r6", resume })).toMatch(/^session not saved — /u);
    finish();
  });

  it("knows of the save of a turn from the moment the turn has settled", async () => {
    const workspace = sessionWorkspace();
    const window = await openWindow(
      workspace,
      new ScriptedModel((_request, call) => `answer ${call}`),
    );
    await window.ask("first question");
    await vi.waitFor(() => expect(savedTexts(workspace)).toHaveLength(2), { timeout: 20_000 });
    const recordId = currentLiveChatSessionRef()!.recordId;
    const open: boolean[] = [];
    const onStatus = window.seen.handlers.onStatus;
    window.seen.handlers.onStatus = (status) => {
      onStatus(status);
      if (status.settledTurn === true)
        queueMicrotask(() => open.push(transcriptSaveIsOpen(recordId)));
    };
    await window.ask("second question");
    await vi.waitFor(() => expect(open).toEqual([true]));
    await runningTranscriptSaves(recordId);
    expect(savedTexts(workspace)).toEqual([
      "first question",
      "answer 1",
      "second question",
      "answer 2",
    ]);
  });

  it("the brief a carried session starts with is not an unanswered message", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(() => "answer");
    await runLineChat(workspace, model, [
      "first question",
      "/new --carry --brief Goal: ship the fix",
      "/exit",
    ]);
    const carried = savedTranscripts(workspace).find((record) =>
      record.rows.every((row) => row.synthetic !== undefined),
    );
    expect(carried?.rows).toHaveLength(1);
    const args = ["--session", carried!.sessionId];
    const line = await runLineChat(workspace, model, ["/exit"], args);
    const window = await openWindow(workspace, model, args);
    for (const said of [line.out, printed(window.seen)])
      expect(said).not.toContain("has no saved answer");
  });

  it("a finished conversation has no unanswered message", () => {
    expect(unansweredMessageNote([])).toBeUndefined();
    expect(
      unansweredMessageNote([
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
      ]),
    ).toBeUndefined();
  });
});
