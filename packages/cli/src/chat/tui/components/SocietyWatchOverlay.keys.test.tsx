import { Box } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { SocietyBoardModel, type SocietyBoardEvent } from "@omega/studio-protocol";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import type { TuiSocietyControl } from "../society-control.js";
import { ESC_SPLIT_CHAR_DELAY_MS } from "../terminal-input-guard.js";
import { defaultTuiTheme } from "../theme.js";
import { useTerminalInputGuard } from "../use-terminal-input-guard.js";
import { SocietyWatchOverlay } from "./SocietyWatchOverlay.js";
import { splitBoardKeys } from "./society-board-question.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

/**
 * The society board under keys that arrive together, faster than it is drawn, or while its members change.
 * Every case checks which task a control went to.
 */

const DOWN = "\u001B[B";
const UP = "\u001B[A";
const ESC = "\u001B";
const paste = (text: string): string => `\u001B[200~${text}\u001B[201~`;

let sequence = 0;
function apply(
  board: SocietyBoardModel,
  kind: string,
  memberId: string,
  metadata: Record<string, unknown> = {},
): void {
  sequence += 1;
  board.apply({
    protocol: "omega-society-tree-event/v0",
    runId: "run",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind,
    nodeId: "team",
    metadata: { memberId, ...metadata },
  } as SocietyBoardEvent);
}

/** A board with three running members: `build the parser` (task-1), `write the docs` (task-2), `run the checks` (task-3). */
function threeMembers(): SocietyBoardModel {
  const board = new SocietyBoardModel({ clock: () => 2_000 });
  for (const [index, objective] of [
    "build the parser",
    "write the docs",
    "run the checks",
  ].entries())
    apply(board, "agent.task.delegated", `member-${index + 1}`, {
      objective,
      taskId: `task-${index + 1}`,
    });
  return board;
}

/** Let React draw what the last key did. */
async function drawn(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** The board behind the input guard of the chat, which hands Esc and the key read with it over one after the other. */
function Guarded(props: Parameters<typeof SocietyWatchOverlay>[0]) {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => {}, metaChordIsLive: () => false });
  return <SocietyWatchOverlay {...props} />;
}

async function open(
  board: SocietyBoardModel,
  extra: Partial<TuiSocietyControl> = {},
  fullScreenRows?: number,
) {
  const calls: string[] = [];
  const control: TuiSocietyControl = {
    pause: (id) => {
      calls.push(`pause ${id}`);
    },
    resume: (id) => {
      calls.push(`resume ${id}`);
    },
    stop: (id) => {
      calls.push(`stop ${id}`);
    },
    hold: () => {
      calls.push("hold");
    },
    release: () => {
      calls.push("release");
    },
    steer: (id, note) => {
      calls.push(`steer ${id}: ${note}`);
    },
    approve: (id) => {
      calls.push(`approve ${id}`);
    },
    reject: (id) => {
      calls.push(`reject ${id}`);
    },
    ...extra,
  };
  const onClose = vi.fn();
  let screenRows = fullScreenRows;
  const ui = (shown: SocietyBoardModel) => (
    <Box
      flexDirection="column"
      {...(screenRows === undefined ? {} : { height: screenRows, overflow: "hidden" })}
    >
      <Box flexDirection="column" flexShrink={0}>
        <Guarded theme={defaultTuiTheme} board={shown} control={control} onClose={onClose} />
      </Box>
    </Box>
  );
  const view = render(ui(board));
  await drawn();
  const press = async (...writes: readonly string[]): Promise<void> => {
    for (const write of writes) view.stdin.write(write);
    await drawn();
  };
  await press("\r"); // open the team: its first member is selected
  expect(selectedRow(view.lastFrame())).toContain(board.members.get("member-1")?.task);
  return {
    calls,
    onClose,
    press,
    frame: () => (view.lastFrame() ?? "").replace(/\s+/gu, " "),
    selected: () => selectedRow(view.lastFrame()),
    windowRows: (rows: number) => {
      if (screenRows !== undefined) screenRows = rows;
      Object.defineProperty(view.stdout, "rows", { value: rows, configurable: true });
    },
    redraw: async (shown: SocietyBoardModel = board) => {
      view.rerender(ui(shown));
      await drawn();
    },
  };
}

function selectedRow(frame: string | undefined): string {
  return (frame ?? "").split("\n").find((line) => /▸ [◐✓✗Ⅱ…▸]/u.test(line)) ?? "";
}

const later = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

describe("SocietyWatchOverlay keys", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["one write", [`${DOWN}p`]],
    ["two writes before a draw", [DOWN, "p"]],
    ["text keys in one write", ["jp"]],
    ["down, down, up, p", [DOWN, DOWN, UP, "p"]],
  ])("pauses the member the arrows chose: %s", async (_name, writes) => {
    const { calls, press } = await open(threeMembers());
    await press(...writes);
    expect(calls).toEqual(["pause task-2"]);
  });

  it("opens the team and pauses its first member in one write", async () => {
    const board = threeMembers();
    const calls: string[] = [];
    const nothing = () => false;
    const view = render(
      <SocietyWatchOverlay
        theme={defaultTuiTheme}
        board={board}
        onClose={() => {}}
        control={{
          pause: (id) => {
            calls.push(id);
          },
          resume: nothing,
          stop: nothing,
          hold: nothing,
          release: nothing,
          steer: () => {},
        }}
      />,
    );
    await drawn();
    view.stdin.write("\r");
    view.stdin.write("p");
    await drawn();
    expect(calls).toEqual(["task-1"]);
  });

  it.each([
    ["one write", [`${DOWN}x`]],
    ["two writes", [DOWN, "x"]],
  ])("asks about the member the arrows chose, and names it: %s", async (_name, writes) => {
    const { calls, press, frame } = await open(threeMembers());
    await press(...writes);
    expect(frame()).toContain("stop member-2 · write the docs? y/n");
    later(CONSENT_SHORTCUT_ARM_MS);
    await press("y");
    expect(calls).toEqual(["stop task-2"]);
    expect(frame()).toContain("stopping write the docs…");
  });

  it.each([
    ["one write", [`${DOWN}xy`]],
    ["x and y in one write", [DOWN, "xy"]],
    ["quick writes", [DOWN, "x", "y"]],
  ])("a y that comes with the x stops nothing: %s", async (_name, writes) => {
    const { calls, press, frame } = await open(threeMembers());
    await press(...writes);
    expect(calls).toEqual([]);
    expect(frame()).toContain("stop member-2 · write the docs? y/n");
    expect(frame()).toContain("read the question first, then press y");
    later(CONSENT_SHORTCUT_ARM_MS);
    await press("y");
    expect(calls).toEqual(["stop task-2"]);
  });

  it("takes y only once the question has been on the screen for a moment", async () => {
    const { calls, press } = await open(threeMembers());
    await press("x");
    later(CONSENT_SHORTCUT_ARM_MS - 1);
    await press("y");
    expect(calls).toEqual([]);
    later(1);
    await press("y");
    expect(calls).toEqual(["stop task-1"]);
  });

  it("asks once: a second y, or an Enter behind it, does nothing more", async () => {
    const { calls, press } = await open(threeMembers());
    await press("x");
    later(CONSENT_SHORTCUT_ARM_MS);
    await press("y\r", "y");
    expect(calls).toEqual(["stop task-1"]);
  });

  it.each([
    ["n", "n"],
    ["Esc", ESC],
    ["other text", "so"],
    ["a pasted y", paste("y")],
  ])("does not stop on %s", async (name, keys) => {
    const { calls, press, frame, onClose } = await open(threeMembers());
    await press("x");
    later(CONSENT_SHORTCUT_ARM_MS);
    await press(keys);
    if (keys === ESC) await vi.waitFor(() => expect(frame()).not.toContain("y/n"));
    expect(frame().includes("y/n")).toBe(name === "a pasted y");
    expect(calls).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    [
      "ends",
      (board: SocietyBoardModel) => apply(board, "agent.task.completed", "member-1", { ok: true }),
      "build the parser has ended: nothing was stopped",
    ],
    [
      "gets another task",
      (board: SocietyBoardModel) =>
        apply(board, "agent.task.delegated", "member-1", {
          objective: "ship it",
          taskId: "task-9",
        }),
      "build the parser has moved on to another task: nothing was stopped",
    ],
  ])("cancels the question when its member %s, drawn or not", async (_name, change, notice) => {
    for (const redrawn of [true, false]) {
      const board = threeMembers();
      const { calls, press, frame, redraw } = await open(board);
      await press("x");
      later(CONSENT_SHORTCUT_ARM_MS);
      change(board);
      if (redrawn) {
        await redraw();
        expect(frame()).not.toContain("y/n");
        expect(frame()).toContain(notice);
      }
      await press("y");
      expect(calls).toEqual([]);
      expect(frame()).not.toContain("y/n");
      expect(frame()).toContain(notice);
    }
  });

  it("keeps the question while only other members change", async () => {
    const board = threeMembers();
    const { calls, press, frame, redraw } = await open(board);
    await press("x");
    later(CONSENT_SHORTCUT_ARM_MS);
    apply(board, "agent.task.completed", "member-2", { ok: false });
    apply(board, "agent.task.delegated", "member-4", { objective: "new work", taskId: "task-4" });
    await redraw();
    expect(frame()).toContain("stop member-1 · build the parser? y/n");
    await press("y");
    expect(calls).toEqual(["stop task-1"]);
  });

  it("cancels the question of an earlier run, whose task ids can come again", async () => {
    const { calls, press, frame, redraw } = await open(threeMembers());
    await press("x");
    later(CONSENT_SHORTCUT_ARM_MS);
    await redraw(threeMembers());
    expect(frame()).toContain("build the parser belongs to an earlier run: nothing was stopped");
    await press("y");
    expect(calls).toEqual([]);
  });

  it("keeps the selection on the member when rows move above it", async () => {
    const board = threeMembers();
    const { calls, press, selected, redraw } = await open(board);
    await press(DOWN);
    expect(selected()).toContain("write the docs");
    apply(board, "agent.task.completed", "member-3", { ok: false }); // it needs a decision: first row now
    await redraw();
    expect(selected()).toContain("write the docs");
    await press("p");
    expect(calls).toEqual(["pause task-2"]);
  });

  it("keeps the first member selected, too, when no arrow was pressed", async () => {
    const board = threeMembers();
    const { calls, press, selected, redraw } = await open(board);
    apply(board, "agent.task.completed", "member-3", { ok: false });
    await redraw();
    expect(selected()).toContain("build the parser");
    await press("p");
    expect(calls).toEqual(["pause task-1"]);
  });

  it.each([
    ["p", ""],
    ["x", ""],
    ["s", ""],
  ])("sends nothing to a member that has ended: %s", async (key) => {
    const board = threeMembers();
    const { calls, press, frame } = await open(board);
    apply(board, "agent.task.completed", "member-1", { ok: true });
    await press(key);
    expect(calls).toEqual([]);
    expect(frame()).toContain("build the parser has ended");
    expect(frame()).not.toContain("y/n");
  });

  it("resumes or pauses by the state of now, not by the drawn one", async () => {
    const board = threeMembers();
    const { calls, press } = await open(board);
    apply(board, "agent.control", "member-1", { action: "paused", taskId: "task-1" });
    await press("p");
    expect(calls).toEqual(["resume task-1"]);
  });

  it("filter, Enter and p in quick writes act on the match", async () => {
    const { calls, press, selected } = await open(threeMembers());
    await press("/checks", "\r", "p");
    expect(calls).toEqual(["pause task-3"]);
    expect(selected()).toContain("run the checks");
  });

  it("regrouping keeps the selected member", async () => {
    const { calls, press, selected } = await open(threeMembers());
    await press(DOWN, "g", "p");
    expect(calls).toEqual(["pause task-2"]);
    expect(selected()).toContain("write the docs");
  });

  it.each(["paused", "exit", "approve", paste("p"), paste("x")])(
    "text is not a row of board keys: %j",
    async (text) => {
      const { calls, press, frame } = await open(threeMembers());
      await press(text);
      expect(calls).toEqual([]);
      expect(frame()).not.toContain("y/n");
    },
  );

  it("takes `y` only while the window is high enough to show the question", async () => {
    const { calls, frame, press, redraw, windowRows } = await open(threeMembers());
    await press("x");
    later(CONSENT_SHORTCUT_ARM_MS * 2);
    windowRows(2);
    await press("y");
    expect(calls).toEqual([]);
    // At both ends of the board: a full screen shows the top, scrollback the end.
    expect(frame().split("the window is too small to show the question")).toHaveLength(3);
    expect(frame()).not.toContain("society board");
    windowRows(6); // less than the board, enough for its end
    await redraw();
    await press("y"); // the question came back a moment ago
    expect(calls).toEqual([]);
    expect(frame()).toContain("read the question first");
    later(CONSENT_SHORTCUT_ARM_MS * 2);
    await press("y");
    expect(calls).toEqual(["stop task-1"]);
  });

  it("says at `x` that a full screen is too small for the question, and shows it in a higher one", async () => {
    const { calls, frame, press, redraw, windowRows } = await open(threeMembers(), {}, 7);
    windowRows(7);
    await press("x");
    expect(frame()).toContain("the window is too small to show the question");
    later(CONSENT_SHORTCUT_ARM_MS * 2);
    await press("y");
    expect(calls).toEqual([]);
    windowRows(20);
    await redraw();
    expect(frame()).not.toContain("too small");
    expect(frame()).toContain("stop member-1 · build the parser? y/n");
    later(CONSENT_SHORTCUT_ARM_MS * 2);
    await press("y");
    expect(calls).toEqual(["stop task-1"]);
  });

  it("a `y` right behind the `x` is told to read the question, not that the window is too small", async () => {
    const { calls, frame, press, windowRows } = await open(threeMembers());
    windowRows(40);
    await press("xy");
    expect(calls).toEqual([]);
    expect(frame()).toContain("y/n");
    expect(frame()).toContain("read the question first");
    expect(frame()).not.toContain("too small");
  });

  it.each([
    ["the steer line", "s", "hello"],
    ["the steer line", "s", "please"],
    ["the steer line", "s", "hp"],
    ["the steer line", "s", "x\r"],
    ["the filter line", "/", "please"],
    ["the question", "x", "hello"],
  ])(
    "text that came in one read with an Esc is no key of the board: %s, %j then %j",
    async (_name, opens, text) => {
      const { calls, onClose, press, frame } = await open(threeMembers());
      await press(opens);
      await press(`${ESC}${text}`);
      await new Promise((resolve) => setTimeout(resolve, ESC_SPLIT_CHAR_DELAY_MS + 50));
      await drawn();
      expect(calls).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();
      expect(frame()).not.toContain("▌");
      expect(frame()).not.toContain("y/n");
      await press("p"); // the next read is for the board again
      expect(calls).toEqual(["pause task-1"]);
    },
  );

  describe("steer", () => {
    it.each([
      ["one write", ["go on\r"]],
      ["quick writes", ["go ", "on", "\r"]],
    ])("sends what was written, to the chosen member: %s", async (_name, writes) => {
      const { calls, press } = await open(threeMembers());
      await press(`${DOWN}s`);
      await press(...writes);
      expect(calls).toEqual(["steer task-2: go on"]);
    });

    it("never sends pasted lines by itself, bracketed or not", async () => {
      const { calls, press, frame } = await open(threeMembers());
      await press("s");
      await press("one\rtwo\r", "\r");
      expect(frame()).toContain("steer build the parser: one two");
      await press(paste("three\r"));
      expect(calls).toEqual([]);
      later(1_000);
      await press("\r");
      expect(calls).toEqual(["steer task-1: one two three"]);
    });

    it.each([["\u0003\r"], ["\u0003hello\r"], ["o\u0003 hello\r"]])(
      "Ctrl-C closes the board, and an Enter behind it in the same read sends nothing: %j",
      async (keys) => {
        const { calls, onClose, press } = await open(threeMembers());
        await press("s");
        await press("go on");
        await press(keys);
        expect(calls).toEqual([]);
        expect(onClose).toHaveBeenCalledTimes(1);
      },
    );

    it("Esc drops the line, and an Enter behind it in the same read sends nothing", async () => {
      const { calls, onClose, press, frame } = await open(threeMembers());
      await press("s");
      await press("go on");
      await press("\u001B\r");
      expect(calls).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();
      expect(frame()).not.toContain("steer build the parser");
    });

    it("shows a steer that was opened and written in one read, and does not send it unseen", async () => {
      const { calls, press, frame } = await open(threeMembers());
      await press("so do that\r");
      expect(calls).toEqual([]);
      expect(frame()).toContain("steer build the parser: o do that");
    });

    it("sends nothing when the member ended while it was written", async () => {
      const board = threeMembers();
      const { calls, press, frame } = await open(board);
      await press("s", "go on");
      apply(board, "agent.task.completed", "member-1", { ok: true });
      await press("\r");
      expect(calls).toEqual([]);
      expect(frame()).toContain("build the parser has ended: the steer was not sent");
    });
  });

  describe("approvals", () => {
    const ask = (board: SocietyBoardModel, member: string, id: string, command: string): void =>
      apply(board, "agent.approval.requested", member, {
        approvalId: id,
        toolName: "shell",
        risk: "high",
        command,
      });
    const asked = async () => {
      const board = threeMembers();
      const ui = await open(board);
      ask(board, "member-2", "approval-1", "make docs");
      await ui.redraw();
      return { board, ...ui };
    };

    it.each([
      ["a", "approve", "approval"],
      ["r", "reject", "rejection"],
    ])(
      "%s asks first, names tool, member and task, and y sends it once",
      async (key, verb, sent) => {
        const { calls, press, frame } = await asked();
        await press(UP, key); // the member that waits stands above the selected one now
        expect(calls).toEqual([]);
        expect(frame()).toContain(`${verb} shell for member-2 · write the docs? y/n`);
        await press("y");
        expect(calls).toEqual([]);
        later(CONSENT_SHORTCUT_ARM_MS);
        await press("y");
        expect(calls).toEqual([`${verb} task-2`]);
        expect(frame()).toContain(`${sent} sent for write the docs`);
      },
    );

    it("says that a member waits for nothing", async () => {
      const { calls, press, frame } = await asked();
      await press("a");
      expect(calls).toEqual([]);
      expect(frame()).toContain("build the parser does not wait for an approval");
    });

    it.each([
      [
        "was decided elsewhere",
        (board: SocietyBoardModel) =>
          apply(board, "agent.approval.decided", "member-2", { approvalId: "approval-1" }),
      ],
      [
        "is another one now",
        (board: SocietyBoardModel) => {
          apply(board, "agent.approval.decided", "member-2", { approvalId: "approval-1" });
          ask(board, "member-2", "approval-2", "rm -r docs");
        },
      ],
    ])("does not answer when the request %s", async (_name, change) => {
      const { board, calls, press, frame, redraw } = await asked();
      await press(UP, "a");
      later(CONSENT_SHORTCUT_ARM_MS);
      change(board);
      await press("y");
      expect(calls).toEqual([]);
      expect(frame()).toContain(
        "write the docs no longer waits for this approval: nothing was approved",
      );
      await press(UP, UP, "a");
      later(CONSENT_SHORTCUT_ARM_MS);
      await redraw();
      expect(frame().includes("y/n")).toBe(_name === "is another one now");
    });

    it("an approval of another member does not cancel the question", async () => {
      const { board, calls, press, redraw } = await asked();
      await press(UP, "a");
      ask(board, "member-3", "approval-3", "make docs");
      await redraw();
      later(CONSENT_SHORTCUT_ARM_MS);
      await press("y");
      expect(calls).toEqual(["approve task-2"]);
    });
  });
});

describe("splitBoardKeys", () => {
  it.each([
    ["jjx", { keys: ["j", "j", "x"], text: "" }],
    ["xy", { keys: ["x", "y"], text: "" }],
    ["jq", { keys: ["j", "q"], text: "" }],
    ["jsgo on", { keys: ["j", "s"], text: "go on" }],
    ["k/docs", { keys: ["k", "/"], text: "docs" }],
    ["paused", undefined],
    ["xar", undefined],
    ["yes", undefined],
    ["quit", undefined],
  ])("%j", (chunk, expected) => {
    expect(splitBoardKeys(chunk)).toEqual(expected);
  });
});
