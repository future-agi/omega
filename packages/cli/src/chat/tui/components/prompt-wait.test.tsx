import { useInput, useStdin, useStdout } from "ink";
import { type ReactElement, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../../directory-trust.js";
import type { MigrationPlan } from "../../../migrate/types.js";
import { keyRuns } from "../held-key.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { MigrateWizardOverlay } from "./MigrateWizardOverlay.js";
import { ResourceManager } from "./ResourceManager.js";
import { TrustPrompt } from "./TrustPrompt.js";
import { type PromptClock, usePromptClock } from "./use-shown-ms.js";

/**
 * Consent rule 10, the same for every prompt: a key grants only once the prompt could be read for 600 ms while the
 * app was reading keys, a key held down since before that never does, and an Enter joined to an Esc is the Esc.
 */
const { render, cleanup } = createTrackedInkRenderer();
const ENTER = "\r";
const ESC = "\u001b";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const WAIT_MS = 600;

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
const trust =
  (opensOn: "trusted" | "reduced"): Card =>
  (granted) => (
    <TrustPrompt
      theme={defaultTuiTheme}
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

async function mount(kind: Kind, held?: string) {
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
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("grants nothing before that", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(WAIT_MS - 1);
    await press(...kind.grant);
    expect(granted).not.toHaveBeenCalled();
  });

  it("grants nothing for keys pressed while the app was busy", async () => {
    const { granted, press } = await mount(kind);
    vi.setSystemTime(Date.now() + 5_000); // no key was read and no timer ran
    await press(...kind.grant);
    expect(granted).not.toHaveBeenCalled();
  });

  it("grants nothing for several keys in one read before the wait is over", async () => {
    const { granted, stdin } = await mount(kind);
    vi.advanceTimersByTime(300);
    stdin.write(kind.grant.join(""));
    await settle();
    expect(granted).not.toHaveBeenCalled();
  });

  it.each([ENTER.repeat(3), "\n"])(
    "takes %j as a held Enter, and one new press answers",
    async (enters) => {
      if (kind.grant.at(-1) !== ENTER) return;
      const { granted, press } = await mount(kind);
      vi.advanceTimersByTime(5_000);
      await press(...kind.grant.slice(0, -1), enters);
      expect(granted).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      await press(ENTER);
      expect(granted).toHaveBeenCalledTimes(1);
    },
  );

  it("grants nothing for an Enter that is an Esc", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(5_000);
    await press(...kind.grant.slice(0, -1), `${ESC}${ENTER}`);
    expect(granted).not.toHaveBeenCalled();
  });
});

/** The prompts whose granting option takes an arrow first. */
const CHOSEN = KINDS.filter((kind) => kind.grant.length === 2);

describe.each(CHOSEN)("$name, with an arrow from before the end of the wait", (kind) => {
  it.each([
    ["alone", kind.grant.slice(0, 1)],
    ["and an Enter", kind.grant],
  ])("%s: a later Enter grants nothing and says so, and one more answers", async (_name, early) => {
    const { granted, press, frame } = await mount(kind);
    vi.advanceTimersByTime(WAIT_MS - 1);
    await press(...early);
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    expect(granted).not.toHaveBeenCalled();
    expect(frame()).toMatch(/chosen (?:before|too early)/u);
    vi.advanceTimersByTime(1_000);
    await press(ENTER);
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it("an arrow away and back after the wait answers with one Enter", async () => {
    const { granted, press } = await mount(kind);
    vi.advanceTimersByTime(300);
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
    ["a window that hides the command", COMMAND, 40, 8],
    ["another window size", COMMAND, 90, 38],
  ])(
    "%s: the wait starts again, and the arrow no longer counts",
    async (_name, next, columns, rows) => {
      const { granted, press, change } = await open(COMMAND);
      await press(DOWN);
      await change(next, columns, rows);
      await press(ENTER); // at once
      vi.advanceTimersByTime(WAIT_MS - 1);
      await press(ENTER);
      expect(granted).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a new command", { ...COMMAND, command: "rm -r build" }, 100],
    ["another window size", COMMAND, 90],
  ])("%s: only an Enter after the notice answers", async (_name, next, columns) => {
    const { granted, press, change, frame } = await open(COMMAND);
    await press(DOWN);
    await change(next, columns);
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    expect(granted).not.toHaveBeenCalled();
    expect(frame()).toContain("chosen before");
    vi.advanceTimersByTime(1_000);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["once"]]);
  });

  it("a stop of the chat: only an Enter after the notice answers", async () => {
    const { granted, press, frame } = await open(COMMAND);
    await press(DOWN);
    process.emit("SIGCONT"); // the terminal showed the shell in between
    await settle();
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    expect(granted).not.toHaveBeenCalled();
    expect(frame()).toContain("chosen before");
    vi.advanceTimersByTime(1_000);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["once"]]);
  });

  it("the first of the two Enters for `always` does not hold for a new command", async () => {
    const { granted, press, change } = await open(COMMAND);
    await press("3");
    await change({ ...COMMAND, command: "rm -r build" });
    vi.advanceTimersByTime(2_000);
    await press(ENTER); // names it
    vi.advanceTimersByTime(1_000);
    await press(ENTER); // asks for one more
    expect(granted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await press(ENTER);
    expect(granted.mock.calls).toEqual([["always"]]);
  });
});

it("asks the terminal for its size before the prompt's own handler takes a key", async () => {
  const seen: number[] = [];
  function Prompt(): null {
    const { stdout } = useStdout();
    const clock = useRef<PromptClock | undefined>(undefined);
    useInput(() => void seen.push(clock.current!.shownMs())); // ahead of the hook, as in the trust card
    clock.current = usePromptClock("question");
    const size = useRef(0);
    (stdout as { _refreshSize?: () => void })._refreshSize = () => {
      if (size.current === 0) return;
      size.current = 0;
      stdout.emit("resize");
    };
    resized = () => (size.current = 1);
    return null;
  }
  let resized: () => void = () => undefined;
  const view = render(<Prompt />);
  await settle();
  vi.advanceTimersByTime(5_000);
  view.stdin.write(ENTER);
  await settle();
  resized(); // the signal has not come yet
  view.stdin.write(ENTER);
  await settle();
  expect(seen[0]).toBeGreaterThanOrEqual(WAIT_MS);
  expect(seen[1]).toBeLessThan(WAIT_MS);
});

describe("five approvals in a row, answered at a steady pace", () => {
  // At 0.7 s a press may still be the one that answered the card before, held down: one more press answers.
  it.each([
    { everyMs: 700, presses: 9 },
    { everyMs: 1_100, presses: 5 },
    { everyMs: 2_000, presses: 5 },
  ])("one press every $everyMs ms takes $presses presses", async ({ everyMs, presses }) => {
    let answered = 0;
    const refused: string[] = [];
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
      await settle();
      if (answered > before) await show();
      else refused.push(view.lastFrame() ?? "");
    }
    expect({ answered, pressed }).toEqual({ answered: 5, pressed: presses });
    for (const frame of refused) expect(frame.replace(/[\s║]+/gu, " ")).toContain("press it again");
  });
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
    expect(granted).not.toHaveBeenCalled();
    if (kind.grant.at(-1) !== ENTER) return; // the early ones were kept as text, so this card has no shortcut left
    vi.advanceTimersByTime(500);
    await press(ENTER);
    expect(granted).toHaveBeenCalledTimes(1);
  });
});
