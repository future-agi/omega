import { useInput, useStdin, useStdout } from "ink";
import { type ReactElement, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../../directory-trust.js";
import type { MigrationPlan } from "../../../migrate/types.js";
import { keyRuns } from "../held-key.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { KEY_ALONE_MS } from "../typing-pause.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { MigrateWizardOverlay } from "./MigrateWizardOverlay.js";
import { ResourceManager } from "./ResourceManager.js";
import { TRUST_AFTER_STOP, TrustPrompt } from "./TrustPrompt.js";
import { usePromptClock } from "./use-shown-ms.js";
import { useTerminalInputGuard } from "../use-terminal-input-guard.js";

/**
 * The same for every question: nothing is granted before it has stood for 600 ms, a key held down since before it came
 * never grants, a key pressed while the program stood still counts, and an Enter joined to an Esc is the Esc.
 */
const { render, cleanup } = createTrackedInkRenderer();
const ENTER = "\r";
const ESC = "\u001b";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const WAIT_MS = 600;
/** The cards take keys from here on, and answer a moment later. */
const NEW_MS = 300;
/** So long after the last key of the message an Enter can still be for that, but not once the card has stood there for the second time. */
const AFTER_MESSAGE_MS = 3_000;
const SEEN_MS = 1_200;
/** And on a yes that covers more, which its key has only marked, once the mark has stood there so long. */
const MARKED_MS = 1_000;
/** What a card for a change says when that key has counted. */
const FOR_THE_CHAT = "Enter: yes, and all edits in this folder in this chat";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Card = (granted: () => void) => ReactElement;

/** Each prompt, the keys that grant, and the keys that open its question once it is on screen. */
interface Kind {
  readonly name: string;
  readonly card: Card;
  readonly grant: readonly string[];
  readonly ask?: readonly string[];
  /** A form or a list: it takes keys only after {@link WAIT_MS}, and reads several Enters in one read as a held one. */
  readonly form?: true;
  /** A yes is none when it was pressed before the question had stood for two moments, also when it is taken later. */
  readonly late?: boolean;
  /** The key grants nothing: it marks a yes that covers more, and the card says this. An Enter behind it chooses. */
  readonly marks?: string;
}

const approval =
  (request: Partial<TuiApprovalRequest>): Card =>
  (granted) => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={{ id: "card", command: "touch built.txt", risk: "high", ...request }}
      columns={100}
      rows={40}
      onDecide={(decision) => void (decision !== "deny" && granted())}
    />
  );
const EDIT: Partial<TuiApprovalRequest> = {
  command: "edit dedupe.js",
  factor: "file_edit",
  kind: "file_edit",
  detail: "@@ -1,1 +1,1 @@\n-old\n+new",
  allowedDecisions: ["deny", "once", "session"],
  workspaceContained: true,
  fromLocalGate: true,
};
const edit = approval(EDIT);
const script = approval({
  command: "run",
  kind: "orchestration-script",
  detail: 'agent("a")',
  allowedDecisions: ["deny", "once"],
});
/** `box`: the message box behind the card. */
const trust =
  (opensOn: "trusted" | "reduced", box = { text: "" }): Card =>
  (granted) => (
    <TrustPrompt
      theme={defaultTuiTheme}
      draft={() => box.text}
      onStrayInput={(text) => void (box.text += text)}
      onStrayErase={() => void (box.text = box.text.slice(0, -1))}
      ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
      columns={100}
      opensOn={opensOn}
      onDecide={(choice) =>
        void (choice.kind === "decide" && choice.decision === "trusted" && granted())
      }
    />
  );
const plan: MigrationPlan = {
  workspaceRoot: "/work/repo",
  selectedSources: ["codex"],
  rows: [],
  targetFiles: [],
  instructions: [],
  mcpServers: [],
  rulesAndHooks: [],
  frameworkConfigs: [],
};

const KINDS: readonly Kind[] = [
  { name: "an edit, opening on once", card: edit, grant: [ENTER] },
  { name: "an edit, for the session", card: edit, grant: [`${ESC}[Z`], marks: FOR_THE_CHAT },
  // The choices of a question stand below each other, "Yes" above "No".
  { name: "a command", card: approval({ allowedDecisions: ["deny", "once"] }), grant: [UP, ENTER] },
  { name: "a command, by digit", card: approval({}), grant: ["1"] },
  {
    name: "a remote command",
    card: approval({ executionTarget: "build box", origin: "worker 2", allowedDecisions: ["deny", "once"] }),
    grant: [UP, ENTER],
  },
  {
    name: "a task tree",
    card: approval({ kind: "orchestration", allowedDecisions: ["deny", "once"] }),
    grant: [UP, ENTER],
  },
  { name: "a script", card: script, grant: [DOWN, ENTER] },
  { name: "a script, by letter", card: script, grant: ["a"] },
  {
    name: "a paid route",
    card: approval({ kind: "paid-route", allowedDecisions: ["deny", "once"] }),
    grant: [UP, ENTER],
  },
  { name: "the trust card", card: trust("reduced"), grant: [UP, ENTER], late: true },
  { name: "the trust card, opening on trust", card: trust("trusted"), grant: [ENTER], late: true },
  {
    name: "the migration card",
    card: (granted) => (
      <MigrateWizardOverlay theme={defaultTuiTheme} plan={plan} onApply={granted} />
    ),
    grant: [ENTER],
    form: true,
  },
  {
    name: "deleting a row",
    card: (granted) => (
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={[
          {
            id: "schedules",
            label: "schedules",
            canDelete: true,
            items: [{ id: "task-1", label: "task-1" }],
          },
        ]}
        columns={100}
        rows={24}
        onAction={(_tab, _item, action) => void (action === "delete" && granted())}
        onClose={() => undefined}
      />
    ),
    ask: ["d"],
    grant: [ENTER],
    form: true,
  },
];

/** The rest of the chat: it reads keys before a card is there. */
function Host({ children }: { readonly children?: ReactElement }): ReactElement | null {
  const { internal_eventEmitter: emitter } = useStdin();
  keyRuns(emitter!);
  useInput(() => undefined);
  return children ?? null;
}

/** Real time for React and Ink; the clock the prompts read stands still. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A key that waits to be alone does so in real time. */
const rest = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, KEY_ALONE_MS + 30));
  await settle();
};

/** Between two keys: as fast as a hand, not as fast as a paste. */
const A_MOMENT = "a moment";

async function mount(kind: Kind, held?: string) {
  noAnswerBefore();
  const granted = vi.fn();
  const view = render(<Host />);
  await settle();
  if (held !== undefined) view.stdin.write(held);
  view.rerender(<Host>{kind.card(granted)}</Host>);
  await settle();
  // A card that fails to draw grants nothing either, and would pass most of these tests.
  expect(view.lastFrame()).toMatch(/[╭╔]|Enter chooses · Esc back|Omega wants to/u);
  for (const key of kind.ask ?? []) {
    view.stdin.write(key);
    await settle();
  }
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      if (key === A_MOMENT) await new Promise((resolve) => setTimeout(resolve, 80));
      else view.stdin.write(key);
      await settle();
    }
  };
  /** How often the keys have counted: with a grant, or, where they only mark a yes, with what the card says then. */
  const counted = (): number => {
    if (kind.marks === undefined) return granted.mock.calls.length;
    expect(granted).not.toHaveBeenCalled();
    return (view.lastFrame() ?? "").includes(kind.marks) ? 1 : 0;
  };
  return { granted, counted, press, frame: () => view.lastFrame() ?? "", stdin: view.stdin };
}

describe.each(KINDS)("$name", (kind) => {
  it("grants on a quick key once the wait is over", async () => {
    const { counted, press } = await mount(kind);
    vi.advanceTimersByTime(WAIT_MS);
    await press(...kind.grant);
    await rest();
    expect(counted()).toBe(1);
  });

  it("does not take a key before that", async () => {
    const { counted, press } = await mount(kind);
    vi.advanceTimersByTime(kind.form ? WAIT_MS - 1 : NEW_MS - 1);
    await press(...kind.grant);
    await rest();
    expect(counted()).toBe(0);
  });

  it("grants nothing at the moment it begins to take keys", async () => {
    const { counted, press } = await mount(kind);
    vi.advanceTimersByTime(NEW_MS);
    await press(...kind.grant);
    expect(counted()).toBe(0);
    vi.advanceTimersByTime(NEW_MS);
    await rest();
    expect(counted()).toBe(kind.form || kind.late ? 0 : 1);
  });

  it("takes a key pressed while the program stood still: the question was on the screen", async () => {
    const { counted, press } = await mount(kind);
    vi.setSystemTime(Date.now() + 5_000); // no key was read and no timer ran
    await press(...kind.grant);
    await rest();
    expect(counted()).toBe(1);
  });

  it("takes a key after the system clock was set back", async () => {
    const { counted, press } = await mount(kind);
    vi.advanceTimersByTime(5_000);
    vi.setSystemTime(Date.now() - 3_600_000);
    await press(...kind.grant);
    await rest();
    expect(counted()).toBe(1);
  });

  it("grants nothing for several keys in one read before the wait is over", async () => {
    const { counted, stdin } = await mount(kind);
    vi.advanceTimersByTime(NEW_MS - 1);
    stdin.write(kind.grant.join(""));
    await rest();
    expect(counted()).toBe(0);
  });

  it.each([ENTER.repeat(3), "\n"])("%j is one Enter at a card", async (enters) => {
    if (kind.grant.at(-1) !== ENTER) return;
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(5_000);
    await press(...kind.grant.slice(0, -1), enters);
    await rest();
    expect(granted).toHaveBeenCalledTimes(kind.form ? 0 : 1);
    if (!kind.form) return;
    vi.advanceTimersByTime(500);
    await press(ENTER);
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("grants nothing for an Enter that is an Esc", async () => {
    const { counted, press } = await mount(kind);
    vi.advanceTimersByTime(5_000);
    await press(...kind.grant.slice(0, -1), `${ESC}${ENTER}`);
    await rest();
    expect(counted()).toBe(0);
  });
});

describe.each([
  ["Enter", trust("trusted"), [ENTER], []],
  ["an arrow and Enter", trust("reduced"), [UP, ENTER], []],
  // These two only move the mark, and an Enter of its own takes it.
  ["1", trust("reduced"), ["1"], [ENTER]],
  ["yes in words", trust("reduced"), ["yes", A_MOMENT, ENTER], [ENTER]],
] as const)("the trust card and a stop from another window: %s", (name, card, grant, takes) => {
  const open = () => mount({ name, card, grant });
  const taken = async ({ granted, press }: Awaited<ReturnType<typeof open>>): Promise<void> => {
    if (takes.length > 0) {
      expect(granted).not.toHaveBeenCalled();
      vi.advanceTimersByTime(MARKED_MS + 100);
      await press(...takes);
      await rest();
    }
    expect(granted).toHaveBeenCalledTimes(1);
  };
  const again = async (view: Awaited<ReturnType<typeof open>>): Promise<void> => {
    expect(view.granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    await view.press(...grant);
    await rest();
    await taken(view);
  };

  it("does not take what was typed while the chat was stopped, says so, and takes it afterwards", async () => {
    const view = await open();
    vi.advanceTimersByTime(5_000);
    process.emit("SIGCONT");
    await view.press(...grant);
    expect(view.frame()).toContain(TRUST_AFTER_STOP);
    await rest();
    await again(view);
  });

  it("does not take it either when the signal of the stop comes behind it", async () => {
    const view = await open();
    vi.advanceTimersByTime(5_000);
    const later = performance.now() + 3_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => later);
    await view.press(...grant);
    clock.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(view.granted).not.toHaveBeenCalled();
    process.emit("SIGCONT");
    await rest();
    expect(view.frame()).toContain(TRUST_AFTER_STOP);
    await again(view);
  });

  it("takes it after a standstill that was no stop: a laptop that slept, a busy machine", async () => {
    const view = await open();
    vi.advanceTimersByTime(5_000);
    const later = performance.now() + 3_600_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => later);
    await view.press(...grant);
    clock.mockRestore();
    await rest();
    await taken(view);
  });
});

it.each(["before", "behind"])("a sentence typed while the chat was stopped is kept for the message, the signal %s it", async (when) => {
  const box = { text: "" };
  const { granted, press } = await mount({ name: "trust", card: trust("trusted", box), grant: [] });
  vi.advanceTimersByTime(5_000);
  if (when === "before") process.emit("SIGCONT");
  const later = performance.now() + 3_000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => later);
  await press(`hello there${ENTER}`);
  clock.mockRestore();
  if (when === "behind") process.emit("SIGCONT");
  await rest();
  expect(granted).not.toHaveBeenCalled();
  expect(box.text).toBe("hello there");
  vi.advanceTimersByTime(2_000);
  await press("\u0015", UP); // while these words stand, no key answers
  await rest();
  vi.advanceTimersByTime(MARKED_MS + 100);
  await press(ENTER);
  await rest();
  expect(granted).toHaveBeenCalledTimes(1);
});

/** The prompts whose granting option takes an arrow first. */
const CHOSEN = KINDS.filter((kind) => kind.grant.length === 2);

describe.each(CHOSEN)("$name, with an arrow that came too early", (kind) => {
  it.each([
    ["alone", kind.grant.slice(0, 1)],
    ["and an Enter", kind.grant],
  ])("%s: a later Enter grants nothing and says so, and the arrow again answers", async (_name, early) => {
    const { granted, press, frame } = await mount(kind);
    vi.advanceTimersByTime(NEW_MS - 1);
    await press(...early);
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    await rest();
    expect(granted).not.toHaveBeenCalled();
    expect(frame()).toMatch(/arrow (?:came|was) too early|Choose with Up or Down, then Enter/u);
    vi.advanceTimersByTime(1_000);
    await press(...kind.grant);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("an arrow away and back after the wait answers with one Enter", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(NEW_MS);
    await press(kind.grant[0]!);
    vi.advanceTimersByTime(2_000);
    await press(kind.grant[0] === UP ? DOWN : UP, ...kind.grant);
    expect(granted).toHaveBeenCalledTimes(1);
  });
});

describe("a card that changes between the arrow and the Enter", () => {
  const COMMAND: TuiApprovalRequest = {
    id: "card",
    command: "touch built.txt",
    risk: "high",
    allowedDecisions: ["deny", "once", "session", "always"],
  };
  const NEXT: Partial<TuiApprovalRequest> = { id: "next", command: "rm -r build" };
  /** From "No" to "Yes", which stands above it. */
  const TO_YES = [UP];
  const LONG = Array.from({ length: 60 }, (_, line) => `echo line ${line}`).join("\n");

  async function open(request: TuiApprovalRequest) {
    const granted = vi.fn();
    const card = (next: TuiApprovalRequest, columns: number, rows: number) => (
      <Host>
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={next}
          columns={columns}
          rows={rows}
          onDecide={(decision) => void (decision !== "deny" && granted(decision))}
        />
      </Host>
    );
    const view = render(card(request, 100, 40));
    await settle();
    vi.advanceTimersByTime(5_000);
    return {
      granted,
      frame: () => view.lastFrame() ?? "",
      press: async (key: string) => {
        view.stdin.write(key);
        await settle();
      },
      change: async (next: TuiApprovalRequest, columns = 100, rows = 40) => {
        if (columns !== 100 || rows !== 40) {
          Object.defineProperty(view.stdout, "columns", { value: columns });
          Object.defineProperty(view.stdout, "rows", { value: rows });
          view.stdout.emit("resize");
        }
        view.rerender(card(next, columns, rows));
        await settle();
      },
    };
  }

  it.each([
    ["the next card in the queue", { ...COMMAND, ...NEXT }, 100, 40],
    ["a new command", { ...COMMAND, command: "rm -r build" }, 100, 40],
    ["a command that no longer fits", { ...COMMAND, command: LONG }, 100, 40],
    ["a window that hides the command", COMMAND, 40, 4],
  ])(
    "%s: the arrow no longer counts",
    async (_name, next, columns, rows) => {
      const { granted, press, change } = await open(COMMAND);
      for (const key of TO_YES) await press(key);
      await change(next, columns, rows);
      await press(ENTER); // at once
      vi.advanceTimersByTime(2_000);
      await press(ENTER);
      await rest();
      expect(granted).not.toHaveBeenCalled();
    },
  );

  it("another window size: the person has seen the card, so the arrow and the next key count", async () => {
    const { granted, press, change } = await open(COMMAND);
    for (const key of TO_YES) await press(key);
    await change(COMMAND, 90, 38);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["once"]]);
  });

  it("a stop of the chat: the same", async () => {
    const { granted, press } = await open(COMMAND);
    for (const key of TO_YES) await press(key);
    process.emit("SIGCONT");
    await settle();
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["once"]]);
  });

  it("the first of the two Enters for `always` does not hold for a new command", async () => {
    const { granted, press, change, frame } = await open(COMMAND);
    const says = (): string => frame().replace(/\s+/gu, " ");
    /** The 3 marks it, and the first Enter only asks. */
    const ask = async (): Promise<void> => {
      await press("3");
      await rest();
      expect(says()).toContain("❯ Yes, also after I close Omega");
      vi.advanceTimersByTime(MARKED_MS);
      await press(ENTER);
      expect(says()).toContain("nothing is saved yet");
      expect(granted).not.toHaveBeenCalled();
    };
    await ask();
    await change({ ...COMMAND, command: "rm -r build" });
    expect(says()).not.toContain("nothing is saved yet");
    vi.advanceTimersByTime(2_000);
    await ask();
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["always"]]);
  });

  it("the key of a yes that covers more only marks it, and an Enter chooses it once the mark has stood for a second", async () => {
    const { granted, press, frame } = await open({ ...COMMAND, ...EDIT });
    await press(`${ESC}[Z`);
    await press(ENTER); // right behind the key, as in one piece with it: it chooses nothing
    await rest();
    expect(frame()).toContain("❯ Yes, and all edits in this folder in this chat");
    expect(frame()).toContain(FOR_THE_CHAT);
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MARKED_MS - 1);
    await press(ENTER);
    await rest();
    expect(frame()).toContain(`Not chosen yet. ${FOR_THE_CHAT}`);
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MARKED_MS); // the early Enter began the wait anew
    await press(ENTER);
    await rest();
    expect(granted.mock.calls).toEqual([["session"]]);
  });
});

it("asks the terminal for its size before the prompt's own handler takes a key", async () => {
  let asked = 0;
  const seen: number[] = [];
  function Prompt(): null {
    const { stdout } = useStdout();
    useInput(() => void seen.push(asked)); // ahead of the hook, as in the trust card
    usePromptClock("question");
    (stdout as { _refreshSize?: () => void })._refreshSize = () => void (asked += 1);
    return null;
  }
  const view = render(<Prompt />);
  await settle();
  view.stdin.write(ENTER);
  await settle();
  expect(seen).toEqual([1]);
});

describe("five approvals in a row, answered at a steady pace", () => {
  it.each([
    // The Enter that answered a card can be pressed twice, so on the next one it counts only after 800 ms: two presses for each card but the first.
    { everyMs: 400, presses: 9 },
    { everyMs: 700, presses: 9 },
    { everyMs: 1_100, presses: 5 },
    { everyMs: 2_000, presses: 5 },
  ])("one press every $everyMs ms takes $presses presses", async ({ everyMs, presses }) => {
    let answered = 0;
    noAnswerBefore();
    const view = render(<Host />);
    await settle();
    const show = async (): Promise<void> => {
      view.rerender(
        <Host>
          <ApprovalOverlay
            key={answered}
            theme={defaultTuiTheme}
            request={{ command: "", risk: "high", ...EDIT, id: `card ${answered}` }}
            columns={100}
            rows={40}
            onDecide={(decision) => void (decision === "once" && (answered += 1))}
          />
        </Host>,
      );
      await settle();
    };
    await show();
    let pressed = 0;
    while (answered < 5 && pressed < 30) {
      vi.advanceTimersByTime(everyMs);
      const before = answered;
      view.stdin.write(ENTER);
      pressed += 1;
      await rest();
      if (answered > before) await show();
    }
    expect({ answered, pressed }).toEqual({ answered: 5, pressed: presses });
  }, 20_000);
});

describe.each(KINDS)("$name, under a key held down", (kind) => {
  it("grants nothing until it is let go", async () => {
    const { counted, press } = await mount(kind, kind.grant.at(-1));
    vi.advanceTimersByTime(100);
    await press(...kind.grant.slice(0, -1));
    for (let held = 0; held < 60; held += 1) {
      vi.advanceTimersByTime(33);
      await press(kind.grant.at(-1)!);
    }
    await rest();
    expect(counted()).toBe(0);
    vi.advanceTimersByTime(1_000);
    await press(...kind.grant);
    await rest();
    expect(counted()).toBe(1);
  });
});

/** The chat, with its guard in front of all keys: it knows which of them went to the message. */
function Chat({ children }: { readonly children?: ReactElement }): ReactElement | null {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => undefined });
  useInput(() => undefined); // it reads keys before a card is there
  return children ?? null;
}

/** A card that is drawn as wide as the window, as the chat does it. */
function AsWideAsTheWindow({ card, granted }: {
  readonly card: Partial<TuiApprovalRequest>;
  readonly granted: () => void;
}): ReactElement {
  const { stdout } = useStdout();
  const [columns, setColumns] = useState(100);
  useEffect(() => {
    const sized = (): void => setColumns(stdout.columns);
    stdout.on("resize", sized);
    return () => void stdout.off("resize", sized);
  }, [stdout]);
  return (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={{ id: "card", command: "touch built.txt", risk: "high", ...card }}
      columns={columns}
      rows={40}
      onDecide={(decision) => void (decision !== "deny" && granted())}
    />
  );
}

/** A message, the card `card` ms after its Enter, and more keys at their times after that Enter (ms). How many yeses there are after each. */
async function yesesAfterMessage(card: number, ...keys: readonly (readonly [at: number, key: string])[]) {
  noAnswerBefore();
  const granted = vi.fn();
  const view = render(<Chat />);
  await settle();
  for (const key of ["h", "i", ENTER]) {
    vi.advanceTimersByTime(100);
    view.stdin.write(key);
    await settle();
  }
  const sent = Date.now();
  const until = (at: number): void => void vi.advanceTimersByTime(sent + at - Date.now());
  until(card);
  view.rerender(<Chat>{edit(granted)}</Chat>);
  await settle();
  const first = view.lastFrame();
  expect(first).toContain("❯ Yes");
  const yeses: number[] = [];
  for (const [at, key] of keys) {
    until(at);
    view.stdin.write(key);
    await rest();
    yeses.push(granted.mock.calls.length);
    // One that does not count says nothing either.
    if (key === ENTER && yeses.at(-1) === 0) expect(view.lastFrame()).toBe(first);
  }
  return yeses;
}

// The last tests here: the time of a key for the message stays known for the tests behind them.
describe("an Enter behind the one that sent the message, on the yes that the card has marked itself", () => {
  // Somebody who sees nothing happen presses it once more. Who looks at the screen stops within 0.7 s of seeing the card.
  it.each([100, 1_500].flatMap((card) => [NEW_MS, 700, SEEN_MS - 1].map((after) => [after, card])))(
    "is no yes %i ms after a card that came %i ms after it, says nothing, and the next one is",
    async (after, card) => {
      expect(
        await yesesAfterMessage(card, [card + after, ENTER], [card + SEEN_MS + 600, ENTER]),
      ).toEqual([0, 1]);
    },
  );

  it.each([100, 1_500])(
    "is a yes once the card was there to be read, however short the message is ago: %i ms",
    async (card) => {
      expect(await yesesAfterMessage(card, [card + SEEN_MS, ENTER])).toEqual([1]);
    },
  );

  it("is a yes on a new card too when the message is long ago", async () => {
    const card = AFTER_MESSAGE_MS - 500;
    expect(await yesesAfterMessage(card, [AFTER_MESSAGE_MS - 1, ENTER])).toEqual([0]);
    expect(await yesesAfterMessage(card, [AFTER_MESSAGE_MS, ENTER])).toEqual([1]);
  });

  it("is a yes at once behind an arrow, and a digit needs no wait", async () => {
    const keys = [[500, DOWN], [600, UP], [700, ENTER]] as const;
    expect((await yesesAfterMessage(100, ...keys)).at(-1)).toBe(1);
    expect(await yesesAfterMessage(100, [500, "1"])).toEqual([1]);
  });

  it("waits anew when the window has another size", async () => {
    noAnswerBefore();
    const granted = vi.fn();
    const view = render(<Chat />);
    await settle();
    // A message of its own: an Enter in the same moment as an answer is dropped, and then none was sent.
    for (const key of ["h", "i", ENTER]) {
      vi.advanceTimersByTime(100);
      view.stdin.write(key);
      await settle();
    }
    view.rerender(
      <Chat>
        <AsWideAsTheWindow card={EDIT} granted={granted} />
      </Chat>,
    );
    await settle();
    /** In 30 columns the name of the file has no room behind these words. */
    const isNarrow = (): boolean => /^ *Omega wants to change *$/mu.test(view.lastFrame() ?? "");
    expect(isNarrow()).toBe(false);
    vi.advanceTimersByTime(SEEN_MS - 100);
    Object.defineProperty(view.stdout, "columns", { value: 30, configurable: true });
    view.stdout.emit("resize");
    // Until it is drawn, however long that takes. The clock of the card stands still meanwhile.
    for (let turn = 0; turn < 500 && !isNarrow(); turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(isNarrow()).toBe(true);
    vi.advanceTimersByTime(200);
    view.stdin.write(ENTER);
    await rest();
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SEEN_MS);
    view.stdin.write(ENTER);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
  });
});
