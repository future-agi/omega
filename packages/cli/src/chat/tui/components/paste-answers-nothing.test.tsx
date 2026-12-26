import { useInput } from "ink";
import { type ReactElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MigrationPlan } from "../../../migrate/types.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import { parseElicitationSchema } from "../../elicitation.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { KeepsPaste } from "../picker-input.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme as theme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { KEY_ALONE_MS } from "../typing-pause.js";
import { useTerminalInputGuard } from "../use-terminal-input-guard.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { SubscriptionTermsCard } from "./AuthOverlay.js";
import { BottomList, useListPaste } from "./BottomList.js";
import { ChoiceScreen } from "./ChoiceScreen.js";
import { ElicitationForm } from "./ElicitationForm.js";
import { KeyQuestion } from "./KeyQuestion.js";
import { MigrateWizardOverlay } from "./MigrateWizardOverlay.js";
import { ResourceManager } from "./ResourceManager.js";
import { TrustPrompt } from "./TrustPrompt.js";
import { UndoQuestion } from "./UndoQuestion.js";
import { YesNoQuestion } from "./YesNoQuestion.js";

/** What is pasted answers no question, whatever it is and wherever the terminal cuts it: its line ends and digits are text. */
const { render, cleanup } = createTrackedInkRenderer();
const ESC = "\u001b";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const ENTER = "\r";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The question; `answered` hears every answer it gives, a no and a way back too. */
type Card = (answered: (answer: unknown) => void) => ReactElement;
interface Kind {
  readonly name: string;
  readonly card: Card;
  /** Keys that open the question, or move its mark, before anything is pasted. */
  readonly before?: readonly string[];
  /** Text in a paste closes this one, as every message does. A line end leaves it as it is. */
  readonly onlyBlank?: true;
  /** What answers it after all: so the question was there and took keys. */
  readonly answer: readonly string[];
}

const nothing = (): void => undefined;
const approval =
  (request: Partial<TuiApprovalRequest>): Card =>
  (answered) => (
    <ApprovalOverlay
      theme={theme}
      request={{ id: "card", command: "touch built.txt", risk: "high", ...request }}
      columns={100}
      rows={40}
      onDecide={answered}
      onInterrupt={() => answered("stopped")}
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
const LONG: Partial<TuiApprovalRequest> = {
  ...EDIT,
  detail: `@@ -1,1 +1,200 @@\n-old\n${Array.from({ length: 200 }, (_, line) => `+line ${line}`).join("\n")}`,
};
const ASKED: Partial<TuiApprovalRequest> = { allowedDecisions: ["deny", "once", "session"] };
const trust =
  (opensOn: "trusted" | "reduced"): Card =>
  (answered) => (
    <TrustPrompt
      theme={theme}
      draft={() => ""}
      onStrayInput={nothing}
      ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
      columns={100}
      opensOn={opensOn}
      onDecide={answered}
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
const aKey: Card = (answered) => (
  <KeyQuestion
    theme={theme}
    asked={{
      question: "Is this a key?",
      choices: [
        { answer: "sign-in", words: "Sign in with it" },
        { answer: "send", words: "Send it as it is" },
        { answer: "back", words: "Back to the message" },
      ],
      marked: 0,
    }}
    onAnswer={answered}
    onStrayInput={nothing}
    onStrayErase={nothing}
  />
);
const form = parseElicitationSchema({
  serverName: "shop",
  message: "Which order?",
  requestedSchema: { type: "object", properties: { gift: { type: "boolean", title: "A gift?" } } },
});
function Models({ answered }: { readonly answered: (answer: unknown) => void }): ReactElement {
  const paste = useListPaste(nothing, nothing);
  return (
    <BottomList
      theme={theme}
      title="Which model?"
      choices={["Opus", "Sonnet"].map((text) => ({
        id: text,
        text,
        onChoose: () => answered(text),
      }))}
      columns={100}
      rows={40}
      onBack={() => answered("back")}
      paste={paste}
    />
  );
}

const KINDS: readonly Kind[] = [
  { name: "an edit, marked yes", card: approval(EDIT), answer: [DOWN, UP, ENTER] },
  { name: "an edit, for the chat", card: approval(EDIT), before: [DOWN, DOWN], answer: [ENTER] },
  {
    name: "an edit whose card begins with the yes for the chat",
    card: approval({ ...EDIT, yes: { ...EDIT.yes, chatFirst: true, takesBack: true } }),
    answer: [DOWN, UP, ENTER],
  },
  { name: "a long change", card: approval(LONG), answer: [ESC] },
  { name: "a long change, opened", card: approval(LONG), before: ["v"], answer: [ESC, ESC] },
  { name: "a command, marked no", card: approval(ASKED), answer: [UP, DOWN, ENTER] },
  { name: "a command, marked yes", card: approval(ASKED), before: [UP], answer: [ENTER] },
  { name: "a command, for the chat", card: approval(ASKED), before: ["2"], answer: [ENTER] },
  {
    name: "a web page",
    card: approval({
      ...ASKED,
      command: "https://example.com/a",
      yes: { title: "open a web page", about: "address" },
    }),
    before: [UP],
    answer: [ENTER],
  },
  {
    name: "a search",
    card: approval({
      ...ASKED,
      command: "weather in Oslo",
      factor: "web_search",
      yes: { title: "search the web" },
    }),
    before: [UP],
    answer: [ENTER],
  },
  {
    name: "a tool of a connector",
    card: approval({
      ...ASKED,
      command: "create_issue",
      factor: "mcp",
      origin: "jira",
      yes: { fields: "project: SHOP" },
    }),
    before: [UP],
    answer: [ENTER],
  },
  {
    name: "a script",
    card: approval({
      command: "run",
      kind: "orchestration-script",
      detail: 'agent("a")',
      allowedDecisions: ["deny", "once"],
    }),
    answer: [ESC],
  },
  {
    name: "a model that costs money",
    card: approval({ kind: "paid-route", allowedDecisions: ["deny", "once"] }),
    before: [UP],
    answer: [ENTER],
  },
  // Behind a paste nothing is marked there: the person marks an answer again.
  { name: "the folder, marked yes", card: trust("trusted"), answer: [UP, ENTER] },
  { name: "the folder, marked no", card: trust("reduced"), answer: [DOWN, ENTER] },
  {
    name: "undo",
    card: (answered) => (
      <UndoQuestion
        theme={theme}
        plan={{
          question: "2 files of your last message. Take back?",
          notes: [],
          asks: true,
          takes: true,
          anyway: undefined,
        }}
        onAnswer={answered}
        onStrayInput={nothing}
        draft={() => ""}
      />
    ),
    onlyBlank: true, // a message that begins here closes it: nothing is taken back, and the box has the text
    answer: [ESC],
  },
  {
    name: "signing out",
    card: (answered) => (
      <YesNoQuestion
        theme={theme}
        title="Sign out?"
        question="Delete the key from disk?"
        yes="sign out"
        no="stay signed in"
        columns={100}
        onAnswer={answered}
        onStrayInput={nothing}
        draft={() => ""}
      />
    ),
    answer: [ESC],
  },
  { name: "a key that would be sent, marked yes", card: aKey, answer: [ENTER] },
  { name: "a key that would be sent, marked send", card: aKey, before: [DOWN], answer: [ENTER] },
  {
    name: "the terms of a sign-in",
    card: (answered) => (
      <SubscriptionTermsCard
        theme={theme}
        notice="These are the terms."
        onAccept={() => answered("yes")}
        onDecline={() => answered("no")}
      />
    ),
    answer: [ENTER],
  },
  {
    name: "the migration",
    card: (answered) => (
      <MigrateWizardOverlay
        theme={theme}
        plan={plan}
        onApply={() => answered("apply")}
        onClose={() => answered("close")}
      />
    ),
    answer: [ENTER],
  },
  {
    name: "a list of choices",
    card: (answered) => (
      <ChoiceScreen
        theme={theme}
        title="What now?"
        digits
        letters={{ y: "a", d: "b", q: "b" }}
        lines={[
          { value: "a", words: "Try again" },
          { value: "b", words: "Leave it" },
        ]}
        onChoose={answered}
        onBack={() => answered("back")}
      />
    ),
    answer: [ENTER],
  },
  {
    name: "the form of a connector",
    card: (answered) => (
      <ElicitationForm
        theme={theme}
        request={form}
        onSubmit={() => answered("sent")}
        onDecline={() => answered("declined")}
        onCancel={() => answered("back")}
      />
    ),
    answer: [ESC],
  },
  {
    name: "the list of models",
    card: (answered) => <Models answered={answered} />,
    answer: [ENTER],
  },
  {
    name: "deleting a row",
    card: (answered) => (
      <ResourceManager
        theme={theme}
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
        onAction={(_tab, _item, action) => answered(action)}
        onClose={() => answered("close")}
      />
    ),
    before: ["d"],
    answer: [ENTER],
  },
];

/** The chat, with its guard in front of all keys. */
function Chat({ children }: { readonly children?: ReactElement }): ReactElement {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: nothing });
  const [keep] = useState(() => nothing);
  useInput(nothing); // it reads keys before a question is there
  return <KeepsPaste.Provider value={keep}>{children}</KeepsPaste.Provider>;
}

/** Real time for React and Ink; the clock that the questions read stands still. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};
/** A key that waits to be alone does so in real time. */
const rest = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, KEY_ALONE_MS + 30));
  await settle();
};

const PASTED = [
  "\r",
  "\n",
  "\r\n",
  "\r\r",
  "y",
  "y\r",
  "y\n",
  "1",
  "1\r",
  "1\n",
  "2\r",
  "yes\r\n",
  "n",
  "no\r",
  "3",
  "\t",
  "\u0003",
  "\u007f",
  "q",
  "d",
  "a",
  "v",
  "/",
  " \r",
  "ok\r\nyes\r\n",
];
const marked = (text: string): string => `${ESC}[200~${text}${ESC}[201~`;

describe.each(KINDS)("a paste at $name", ({ card, before = [], answer, onlyBlank }) => {
  const those = (texts: readonly string[]) =>
    texts.filter((text) => onlyBlank !== true || /^[\r\n\t]+$/u.test(text));
  const open = async () => {
    noAnswerBefore();
    const answered = vi.fn();
    const view = render(<Chat />);
    await settle();
    view.rerender(<Chat>{card(answered)}</Chat>);
    await settle();
    expect(view.lastFrame()).toMatch(/[╭╔]|Enter chooses · Esc back|Omega wants to|\?/u);
    vi.advanceTimersByTime(5_000);
    const press = async (keys: readonly string[]): Promise<void> => {
      for (const key of keys) {
        view.stdin.write(key);
        await settle();
        vi.advanceTimersByTime(1_500);
        await rest();
      }
    };
    await press(before);
    expect(answered).not.toHaveBeenCalled();
    return { answered, press, stdin: view.stdin };
  };

  it("answers nothing", async () => {
    const { answered, press, stdin } = await open();
    for (const text of those(PASTED)) {
      stdin.write(marked(text));
      await settle();
      vi.advanceTimersByTime(2_000);
      expect([text, answered.mock.calls]).toEqual([text, []]);
    }
    // These wait to be alone when they are pressed.
    for (const text of those(["1", "a"])) {
      stdin.write(marked(text));
      await rest();
    }
    expect(answered).not.toHaveBeenCalled();
    await press(answer);
    await rest();
    expect(answered).toHaveBeenCalled();
  }, 60_000);

  it("answers nothing when the terminal cuts it in two", async () => {
    const { answered, stdin } = await open();
    for (const text of those(["\r", "\r\n", "1\r", "y\n", "yes\r\n"]))
      for (const pause of [0, 40])
        for (let cut = 1; cut < marked(text).length; cut += 1) {
          // After a moment ESC alone is the key Esc, and `ESC[` is Alt+[, a sign for the message.
          if (pause > 0 && (cut === 1 || (cut === 2 && onlyBlank === true))) continue;
          stdin.write(marked(text).slice(0, cut));
          vi.advanceTimersByTime(pause);
          if (pause > 0) await settle();
          stdin.write(marked(text).slice(cut));
          await settle();
          vi.advanceTimersByTime(2_000);
          expect([text, pause, cut, answered.mock.calls]).toEqual([text, pause, cut, []]);
        }
    await rest();
    expect(answered.mock.calls).toEqual([]);
  }, 60_000);
});

/** The window where the command has no room, and would have it when a line about a key takes the place of the empty rows. */
it.each([44, 46, 47, 48, 49, 50, 52])(
  "a pasted line end says so and leaves the card as it stands, %i rows",
  async (rows) => {
    noAnswerBefore();
    const command = Array.from({ length: 40 }, (_, line) => `echo line-${line}`).join("\n");
    const answered = vi.fn();
    const view = render(<Chat />);
    await settle();
    const request = { id: "card", command, risk: "high", ...ASKED } as const;
    view.rerender(
      <Chat>
        <ApprovalOverlay
          theme={theme}
          request={{ ...request, kind: "command", fromLocalGate: true }}
          columns={100}
          rows={rows}
          onDecide={answered}
          onInterrupt={nothing}
        />
      </Chat>,
    );
    await settle();
    vi.advanceTimersByTime(5_000);
    view.stdin.write(UP);
    await settle();
    const standing = (): readonly string[] =>
      (view.lastFrame() ?? "").split("\n").filter((row) => /echo|\u276f/u.test(row));
    const before = standing();
    expect(before.at(-1)).toMatch(
      rows < 49 ? /\u276f Show the rest first, 38 more lines/u : /\u276f Yes/u,
    );
    view.stdin.write(marked("\r"));
    await settle();
    expect(standing()).toEqual(before);
    expect(view.lastFrame()).toContain("a part of your paste and chose nothing: press Enter again");
    expect(answered).not.toHaveBeenCalled();
  },
);

it.each([
  ["", "part of your paste: choose again"],
  ["fix it", "part of your paste: press Enter again"],
])(
  "a pasted line end says so at the question about the folder, %j in the message",
  async (words, says) => {
    noAnswerBefore();
    const answered = vi.fn();
    const sent = vi.fn();
    const view = render(<Chat />);
    await settle();
    view.rerender(
      <Chat>
        <TrustPrompt
          theme={theme}
          draft={() => words}
          onStrayInput={nothing}
          onSent={sent}
          ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
          columns={100}
          opensOn="trusted"
          onDecide={answered}
        />
      </Chat>,
    );
    await settle();
    const press = async (keys: string): Promise<string> => {
      vi.advanceTimersByTime(5_000);
      view.stdin.write(keys);
      await rest();
      return view.lastFrame() ?? "";
    };
    await press(UP);
    const frame = await press(marked("\r"));
    expect(frame).toContain(says);
    expect(frame).not.toContain("\u276f Yes");
    expect(answered).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    if (words !== "") return;
    expect(await press(ENTER)).toContain("Choose with Up or Down, then Enter.");
    expect(answered).not.toHaveBeenCalled();
    await press(UP);
    await press(ENTER);
    expect(answered).toHaveBeenCalledTimes(1);
  },
);
