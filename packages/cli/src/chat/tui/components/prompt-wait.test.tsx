import { useInput, useStdin, useStdout } from "ink";
import type { ReactElement } from "react";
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
  { name: "an edit, for the session", card: edit, grant: [`${ESC}[Z`] },
  { name: "a command", card: approval({}), grant: [DOWN, ENTER] },
  { name: "a command, by digit", card: approval({}), grant: ["1"] },
  {
    name: "a remote command",
    card: approval({ executionTarget: "build box", origin: "worker 2" }),
    grant: [DOWN, ENTER],
  },
  {
    name: "a task tree",
    card: approval({ kind: "orchestration", allowedDecisions: ["deny", "once"] }),
    grant: [DOWN, ENTER],
  },
  { name: "a script", card: script, grant: [DOWN, ENTER] },
  { name: "a script, by letter", card: script, grant: ["a"] },
  {
    name: "a paid route",
    card: approval({ kind: "paid-route", allowedDecisions: ["deny", "once"] }),
    grant: [DOWN, ENTER],
  },
  { name: "the trust card", card: trust("reduced"), grant: [UP, ENTER] },
  { name: "the trust card, opening on trust", card: trust("trusted"), grant: [ENTER] },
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

async function mount(kind: Kind, held?: string) {
  noAnswerBefore();
  const granted = vi.fn();
  const view = render(<Host />);
  await settle();
  if (held !== undefined) view.stdin.write(held);
  view.rerender(<Host>{kind.card(granted)}</Host>);
  await settle();
  // A card that fails to draw grants nothing either, and would pass most of these tests.
  expect(view.lastFrame()).toMatch(/[╭╔]/u);
  for (const key of kind.ask ?? []) {
    view.stdin.write(key);
    await settle();
  }
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await settle();
    }
  };
  return { granted, press, frame: () => view.lastFrame() ?? "", stdin: view.stdin };
}

describe.each(KINDS)("$name", (kind) => {
  it("grants on a quick key once the wait is over", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(WAIT_MS);
    await press(...kind.grant);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("does not take a key before that", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(kind.form ? WAIT_MS - 1 : NEW_MS - 1);
    await press(...kind.grant);
    await rest();
    expect(granted).not.toHaveBeenCalled();
  });

  it("grants nothing at the moment it begins to take keys", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(NEW_MS);
    await press(...kind.grant);
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(NEW_MS);
    await rest();
    expect(granted).toHaveBeenCalledTimes(kind.form ? 0 : 1);
  });

  it("takes a key pressed while the program stood still: the question was on the screen", async () => {
    const { granted, press } = await mount(kind);
    vi.setSystemTime(Date.now() + 5_000); // no key was read and no timer ran
    await press(...kind.grant);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("takes a key after the system clock was set back", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(5_000);
    vi.setSystemTime(Date.now() - 3_600_000);
    await press(...kind.grant);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("grants nothing for several keys in one read before the wait is over", async () => {
    const { granted, stdin } = await mount(kind);
    vi.advanceTimersByTime(NEW_MS - 1);
    stdin.write(kind.grant.join(""));
    await rest();
    expect(granted).not.toHaveBeenCalled();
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
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(5_000);
    await press(...kind.grant.slice(0, -1), `${ESC}${ENTER}`);
    await rest();
    expect(granted).not.toHaveBeenCalled();
  });
});

describe.each([
  ["Enter", trust("trusted"), [ENTER]],
  ["an arrow and Enter", trust("reduced"), [UP, ENTER]],
  ["1", trust("reduced"), ["1"]],
  ["yes in words", trust("reduced"), ["yes", ENTER]],
  ["yes and Enter in one read", trust("reduced"), [`yes${ENTER}`]],
] as const)("the trust card and a stop from another window: %s", (name, card, grant) => {
  const open = () => mount({ name, card, grant });
  const again = async ({ granted, press }: Awaited<ReturnType<typeof open>>): Promise<void> => {
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    await press(...grant);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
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
    const { granted, press } = await open();
    vi.advanceTimersByTime(5_000);
    const later = performance.now() + 3_600_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => later);
    await press(...grant);
    clock.mockRestore();
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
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
  await press("1");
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
    expect(frame()).toMatch(/arrow (?:came|was) too early/u);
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
      await press(DOWN);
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
    await press(DOWN);
    await change(COMMAND, 90, 38);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["once"]]);
  });

  it("a stop of the chat: the same", async () => {
    const { granted, press } = await open(COMMAND);
    await press(DOWN);
    process.emit("SIGCONT");
    await settle();
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["once"]]);
  });

  it("the first of the two keys for `always` does not hold for a new command", async () => {
    const { granted, press, change } = await open(COMMAND);
    await press("3");
    await rest();
    await change({ ...COMMAND, command: "rm -r build" });
    vi.advanceTimersByTime(2_000);
    await press("3"); // asks
    await rest();
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["always"]]);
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
    // The key that answered a card counts on the next one only when that has stood for 0.8 seconds.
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
    const { granted, press } = await mount(kind, kind.grant.at(-1));
    vi.advanceTimersByTime(100);
    await press(...kind.grant.slice(0, -1));
    for (let held = 0; held < 60; held += 1) {
      vi.advanceTimersByTime(33);
      await press(kind.grant.at(-1)!);
    }
    await rest();
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await press(...kind.grant);
    await rest();
    expect(granted).toHaveBeenCalledTimes(1);
  });
});
