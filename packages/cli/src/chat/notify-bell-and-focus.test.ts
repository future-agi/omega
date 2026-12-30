import { afterEach, describe, expect, it } from "vitest";
import { createNotifyRouter, showsDesktopNotices } from "./notify-sinks.js";
import {
  decideTurnNotification,
  LONG_TURN_NOTIFY_MS,
  type TuiNotifyDecision,
  type TuiNotifyEvent,
} from "./tui/notify-policy.js";
import { notifyTerminal } from "./tui/notify.js";
import { noteTerminalFocus } from "./tui/terminal-focus.js";

const LONG = LONG_TURN_NOTIFY_MS,
  BELL = "\u0007";
const done = (elapsedMs: number, toolCalls = 1): TuiNotifyEvent => ({
  kind: "turn-complete",
  elapsedMs,
  toolCalls,
  replyPreview: "All tests pass.",
});
const failed = (elapsedMs: number): TuiNotifyEvent => ({
  kind: "turn-failed",
  elapsedMs,
  toolCalls: 1,
  headline: "",
});
const EVENTS: readonly TuiNotifyEvent[] = [
  done(LONG),
  failed(LONG),
  { kind: "lane-settled", laneId: "bg-1", status: "done", task: "scan" },
  { kind: "schedule-fired", taskId: "s1", prompt: "report" },
  { kind: "merge-pending", taskId: "bg-1" },
];
const APPROVAL: TuiNotifyEvent = { kind: "approval", command: "git push" };

/** What a terminal with `env` gets for these events. */
function written(
  env: NodeJS.ProcessEnv,
  events: readonly TuiNotifyEvent[],
  isFocused?: () => boolean | undefined,
): readonly string[] {
  const out: string[] = [];
  const route = createNotifyRouter({
    loadSettings: () => ({ events: {} }),
    env,
    ...(isFocused === undefined ? {} : { isFocused }),
    writeTerminal: (decision: TuiNotifyDecision) =>
      notifyTerminal(decision, (text) => out.push(text)),
  });
  for (const event of events) route(event);
  return out;
}

afterEach(() => noteTerminalFocus(undefined));

describe("the bell at the end of a long message", () => {
  it.each([[done(LONG)], [failed(LONG)]])(
    "rings where the terminal shows no desktop notification: %j",
    (event) => {
      const [text = ""] = written({ TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }, [
        event,
      ]);
      // The last sequence before it ends with the same sign, so the bell is a second one.
      expect(text.endsWith(`${BELL}${BELL}`)).toBe(true);
    },
  );

  it("does not ring where a notification is shown, nor for a short message with a tool call", () => {
    expect(written({ TERM_PROGRAM: "iTerm.app" }, [done(LONG)])[0]).not.toContain(`${BELL}${BELL}`);
    expect(written({ TERM: "xterm-256color" }, [done(LONG - 1)])[0]).not.toContain(
      `${BELL}${BELL}`,
    );
    expect(
      decideTurnNotification(
        { ...done(LONG), runningAgents: 2 } as TuiNotifyEvent,
        {},
        { showsNotices: false },
      )?.bell,
    ).toBe(false);
  });

  it("stays off with the event switched off", () => {
    expect(
      decideTurnNotification(done(LONG), { "turn-complete": false }, { showsNotices: false }),
    ).toBeUndefined();
  });

  it.each<[boolean, NodeJS.ProcessEnv]>([
    [true, { TERM_PROGRAM: "WezTerm" }],
    [true, { TERM_PROGRAM: "ghostty" }],
    [true, { TERM: "xterm-kitty" }],
    [true, { LC_TERMINAL: "iTerm2" }],
    [false, { TERM_PROGRAM: "vscode" }],
    [false, {}],
    [false, { TERM_PROGRAM: "iTerm.app", TMUX: "/tmp/tmux" }],
    [false, { TERM_PROGRAM: "tmux", TERM: "tmux-256color" }],
    [false, { TERM: "screen", KITTY_WINDOW_ID: "1" }],
  ])("knows whether the terminal shows notifications (%s): %j", (shows, env) => {
    expect(showsDesktopNotices(env)).toBe(shows);
  });
});

describe("a terminal that has the focus", () => {
  const env = { TERM: "xterm-256color" };
  it("gets nothing about what ended, and still each question", () => {
    expect(written(env, EVENTS, () => true)).toEqual([]);
    expect(written(env, [APPROVAL], () => true)).toHaveLength(1);
  });

  it.each([[false], [undefined]])(
    "is not taken for one when it says no, or nothing: %s",
    (says) => {
      expect(written(env, EVENTS, () => says)).toHaveLength(EVENTS.length);
    },
  );

  it("is asked about anew for each event", () => {
    let count = 0;
    expect(written(env, [done(LONG), done(LONG)], () => count++ === 0)).toHaveLength(1);
    noteTerminalFocus(true);
    expect(written(env, [done(LONG)])).toEqual([]);
    noteTerminalFocus(false);
    expect(written(env, [done(LONG)])).toHaveLength(1);
  });
});
