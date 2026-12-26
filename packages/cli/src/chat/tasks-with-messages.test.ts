/** A chat is deleted only when no background task works with its messages any more, and the person is told before one is stopped. */
import { describe, expect, it } from "vitest";
import {
  askBeforeDeletion,
  stopTasksForDeletion,
  stoppedLines,
  type TaskAtWork,
  worksWithMessagesOf,
} from "./tasks-with-messages.js";

const at = (over: Partial<TaskAtWork> = {}): TaskAtWork => ({
  id: "bg-1",
  task: "count the\nfiles",
  status: "running",
  carriedTurns: 2,
  chat: "s",
  ...over,
});

describe("which tasks work with the messages of a chat", () => {
  it.each([
    ["one that runs in it", at(), true],
    ["one that another window runs", at({ status: "stale", elsewhere: true }), true],
    ["one of an older version, which names no chat", { ...at(), chat: undefined }, true],
    ["one of another chat", at({ chat: "t" }), false],
    ["one that was given none", at({ carriedTurns: 0 }), false],
    ["one that has ended", at({ status: "done" }), false],
    ["one that was cut off", at({ status: "stale" }), false],
  ])("%s", (_, task, is) => {
    expect(worksWithMessagesOf(task as TaskAtWork, "s")).toBe(is);
  });

  it("one that was stopped and has not ended yet", () => {
    expect(worksWithMessagesOf(at({ status: "cancelled" }), "s")).toBe(false);
    expect(worksWithMessagesOf(at({ status: "cancelled" }), "s", true)).toBe(true);
  });
});

describe("/delete confirm while such a task works", () => {
  const chat = (
    first: readonly TaskAtWork[],
    {
      left = [],
      began = [],
      json = false,
    }: {
      readonly left?: readonly TaskAtWork[];
      readonly began?: readonly TaskAtWork[];
      readonly json?: boolean;
    } = {},
  ) => {
    let tasks = first;
    const stopped: string[] = [];
    const told = new Set<string>();
    const stop = async (which: readonly TaskAtWork[]) => {
      stopped.push(...which.map(({ id }) => id));
      tasks = [...left, ...began];
      return { left, notSaved: new Map() };
    };
    const confirm = async () =>
      await stopTasksForDeletion({ look: async () => tasks, sessionId: "s", json, told, stop });
    return { stopped, confirm, ask: () => askBeforeDeletion({ tasks, told }) };
  };

  it("names it and stops nothing, and stops it when the person confirms again", async () => {
    const { stopped, confirm } = chat([at()]);
    expect((await confirm()).instead).toBe(
      [
        "",
        "  Not deleted yet: 1 background task still works with this chat's messages.",
        '    "count the files" (bg-1)',
        "  Deleting stops it; files it has changed stay. To keep the work, let it end first.",
        "  /delete confirm again stops it and deletes the chat.",
        "",
      ].join("\n"),
    );
    expect(stopped).toEqual([]);
    expect((await confirm()).stopped).toMatchObject([{ task: at(), hadCheckout: false }]);
    expect(stopped).toEqual(["bg-1"]);
  });

  it("names the goal and the side notes in the same place", () => {
    const goToo = "Your goal and your side notes go too.";
    const told = new Set<string>();
    const lines = askBeforeDeletion({ tasks: [at()], told, goToo }).split("\n");
    expect(lines.slice(-3)).toEqual([
      `  ${goToo}`,
      "  /delete confirm stops it and deletes the chat.",
      "",
    ]);
    expect(askBeforeDeletion({ tasks: [], told, goToo })).toBe(
      `\n  This deletes all messages of this chat. ${goToo}\n  /delete confirm deletes them.\n`,
    );
  });

  it("asks no second time when /delete alone has said it", async () => {
    const { stopped, confirm, ask } = chat([at(), at({ id: "bg-2" })]);
    expect(ask()).toContain("  2 background tasks still work with this chat's messages.\n");
    expect((await confirm()).instead).toBeUndefined();
    expect(stopped).toEqual(["bg-1", "bg-2"]);
  });

  it("deletes nothing when it runs in another window", async () => {
    const other = chat([at({ status: "stale", elsewhere: true })]);
    expect(other.ask()).toContain("still works with this chat's messages in another window.");
    expect(other.ask()).not.toContain("Deleting stops it");
    for (const _ of [1, 2])
      expect((await other.confirm()).instead).toMatch(
        /Not deleted: 1 background task still works with this chat's messages in another window\.[\s\S]*Nothing was deleted\./u,
      );
    expect(other.stopped).toEqual([]);
  });

  it("deletes nothing when it does not end", async () => {
    const { ask, confirm } = chat([at()], { left: [at()] });
    ask();
    expect((await confirm()).instead).toMatch(
      /Not deleted: 1 background task still works with this chat's messages, and could not be stopped\.[\s\S]*Nothing was deleted\./u,
    );
  });

  it("asks once more when another one began while it was stopped", async () => {
    const { ask, confirm, stopped } = chat([at()], { began: [at({ id: "bg-2", task: "more" })] });
    ask();
    const { instead } = await confirm();
    expect(instead).toContain('"more" (bg-2)');
    expect(instead).toContain('Stopped for it: "count the files" (bg-1).');
    expect(stopped).toEqual(["bg-1"]);
  });

  it("does not ask a script, and names what is in the way", async () => {
    const script = chat([at()], { json: true });
    expect((await script.confirm()).instead).toBeUndefined();
    expect(script.stopped).toEqual(["bg-1"]);
    const { instead } = await chat([at()], { left: [at()], json: true }).confirm();
    expect(JSON.parse(instead!).delete).toMatchObject({
      ok: false,
      backgroundTasksAtWork: ["bg-1"],
    });
  });

  it("says what becomes of the changes, before and after", () => {
    const asked = (...tasks: TaskAtWork[]) => askBeforeDeletion({ tasks, told: new Set() });
    const worktree = { path: "/c", branch: "b" } as NonNullable<TaskAtWork["worktree"]>;
    const apart = at({ id: "bg-2", worktree });
    expect(asked(at(), at())).toContain("stops them; files they have changed stay.");
    expect(asked(apart)).toContain("stops it; what it has changed is saved as a patch.");
    expect(asked(apart, apart)).toContain("what they have changed is saved as patches.");
    expect(asked(at(), apart)).toContain("what they have changed stays, some of it as a patch.");

    expect(stoppedLines([])).toEqual([]);
    const inFolder = { task: at(), hadCheckout: false };
    expect(stoppedLines([inFolder])).toEqual([
      '  Stopped for it: "count the files" (bg-1). Files it has changed stay.',
    ]);
    const { chat: _, ...older } = at();
    expect(stoppedLines([{ ...inFolder, task: older }])[0]).toContain(
      "(bg-1), maybe with those of another chat",
    );
    const recoveryPatch = { path: "/p/bg-2.patch", createdAt: "", files: 2, bytes: 9 };
    const saved = { task: at({ id: "bg-2", recoveryPatch }), hadCheckout: true, notSaved: "a.log" };
    expect(stoppedLines([saved])).toEqual([
      '  Stopped for it: "count the files" (bg-2).',
      "  The changes of bg-2 are saved in /p/bg-2.patch (to take them: git apply <patch>).",
      "  Not saved: a.log (ignored by git, removed with the checkout of bg-2).",
    ]);
    expect(stoppedLines([inFolder, saved])[0]).toContain("(bg-2). Files bg-1 has changed stay.");
    expect(stoppedLines([{ task: apart, hadCheckout: true }])[1]).toBe(
      "  The files of bg-2 are in /c.",
    );
  });
});
