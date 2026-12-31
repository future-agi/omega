// @vitest-environment jsdom
// A chat workflow's next message carries the earlier questions and answers, which the page puts together as it is sent. While a turn
// still runs its answer is missing, so such a message is held back whatever Run settings say for a busy chat.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import { turnsOf } from "./turn-model.js";
import type { Conversation } from "./useConversation.js";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => undefined,
  useConnection: () => ({ connection: { pageLink: (hash: string) => hash } }),
}));
vi.mock("../drift/DevEvents.js", () => ({
  useDevState: () => ({ restarts: [], fullHistory: true }),
}));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("./useConversation.js", () => ({ useConversation: () => conversation }));
vi.mock("./useVersionKeys.js", () => ({ useVersionKeys: () => undefined }));
vi.mock("./useStoryFollow.js", () => ({
  useStoryFollow: () => ({
    onScroll: () => undefined,
    follow: () => undefined,
    newSteps: 0,
    following: () => true,
  }),
  waitingCard: () => null,
}));
vi.mock("./TurnView.js", () => ({ TurnView: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noop = () => undefined;
const messages = {
  type: "array",
  items: { type: "object", properties: { role: { type: "string" }, content: { type: "string" } } },
};
const text = { type: "string" };
const withHistory = {
  type: "object",
  required: ["message"],
  properties: { message: text, messages },
};
const messageOnly = { type: "object", required: ["message"], properties: { message: text } };
const asked = (content: string) => ({ role: "user", content });
let conversation: Conversation;
let root: Root;
let host: HTMLElement;
const onSend = vi.fn();
const onCancel = vi.fn();
const have = (status: string, input: unknown, output?: unknown) => {
  const view = { id: "r1", status, output, steps: [{ nodeId: "input", kind: "input", input }] };
  const record = {
    runId: "r1",
    status,
    view,
    totals: undefined,
    decisions: [],
    live: undefined,
  };
  conversation = {
    ready: true,
    totals: false,
    turns: turnsOf([{ id: "r1", createdMs: 1 }]),
    runs: new Map([["r1", record]]),
  } as unknown as Conversation;
};
const show = (schema: unknown) =>
  act(async () =>
    root.render(
      <StoryColumn
        {...({
          entryId: "desk",
          agent: "Desk",
          purpose: undefined,
          graph: undefined,
          schema,
          threadId: "t1",
          route: { kind: "entry", entryId: "desk", xray: 0 },
          live: undefined,
          canRun: true,
          canRetry: true,
          busy: false,
          problem: undefined,
          whenBusy: "Queue the new turn",
          onSend,
          onCancel,
          onContinue: noop,
          onShowRun: noop,
          onSelectNode: noop,
          onWhy: noop,
          onRunChanged: noop,
        } as unknown as StoryColumnProps)}
      />,
    ),
  );
const say = (words: string) =>
  act(async () => {
    const box = host.querySelector<HTMLTextAreaElement>("#composer-message")!;
    box.value = words;
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
const sendButton = () => host.querySelector('[data-testid="run-submit"]');

beforeEach(() => {
  onSend.mockReset();
  onCancel.mockReset();
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: noop,
    removeEventListener: noop,
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each([
  ["beside its message", withHistory, { message: "first question" }],
  ["as its whole input", null, { messages: [asked("first question")] }],
])(
  "holds the next message until the answer is there: history %s",
  async (_where, schema, first) => {
    have("running", first);
    await show(schema);
    expect(sendButton()).toBeNull();
    await say("second question");
    expect(onSend).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="input-problem"]')?.textContent).toBe(
      "The next message goes with this turn's answer: wait for it to end, or Stop it.",
    );
    expect(host.querySelector<HTMLTextAreaElement>("#composer-message")?.value).toBe(
      "second question",
    );

    have("succeeded", first, "first answer");
    await show(schema);
    await say("second question");
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0].messages.slice(0, 2)).toEqual([
      asked("first question"),
      { role: "assistant", content: "first answer" },
    ]);
  },
);

it("still sends beside Stop when the input carries no history", async () => {
  have("running", { message: "first question" });
  await show(messageOnly);
  expect(sendButton()?.getAttribute("title")).toBe("Queue the new turn");
  await say("second question");
  expect(onSend.mock.calls[0]![0]).toEqual({ message: "second question" });
});

it("keeps Stop for the turn that still runs after the queued one was stopped", async () => {
  have("running", { message: "first question" });
  const second = { ...conversation.runs.get("r1")!, runId: "r2", status: "cancelled" as const };
  conversation = {
    ...conversation,
    turns: turnsOf([
      { id: "r1", createdMs: 1 },
      { id: "r2", createdMs: 2 },
    ]),
    runs: new Map([...conversation.runs, ["r2", second]]),
  };
  await show(messageOnly);
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="run-action"]')!.click(),
  );
  expect(onCancel).toHaveBeenCalledWith("r1");
});
