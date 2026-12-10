// @vitest-environment jsdom
// An Agent entry with no input schema types its message as plain text (Composer's message box), so the map's own message
// box is there for it too and sends what is typed. And a turn still running does not yet say which assistant it "ran
// with": the run line leaves that out until the turn ends, as Chat does.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import { RunLineView } from "./RunLineView.js";
import type { RunLine } from "./run-line.js";
import type { Conversation } from "./useConversation.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { pageLink: (hash: string) => hash } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("./useConversation.js", () => ({ useConversation: () => conversation }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./useVersionKeys.js", () => ({ useVersionKeys: () => undefined }));
vi.mock("./useStoryFollow.js", () => ({
  useStoryFollow: () => ({ onScroll: () => undefined, follow: () => undefined, newSteps: 0, following: () => true }), waitingCard: () => null
}));
vi.mock("./TurnView.js", () => ({ TurnView: () => <div data-testid="turn" /> }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));

const noop = () => undefined;
const conversation: Conversation = { ready: true, totals: false, turns: [], runs: new Map() } as unknown as Conversation;

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

describe("the map's message box for an Agent with no input schema", () => {
  it("offers the map's send and sends what is typed as the message", () => {
    const sent: unknown[] = [];
    let mapRun: { send: (text: string) => void; busy: boolean } | undefined;
    const props = {
      entryId: "support", agent: "Support", purpose: undefined, graph: undefined, schema: null, threadId: "t1", messageAgent: true,
      route: { kind: "entry", entryId: "support", xray: 0 }, live: undefined, canRun: true, canRetry: true, busy: false, problem: undefined,
      onSend: (input: unknown) => { sent.push(input); }, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop,
      onMapSend: (run: typeof mapRun) => { mapRun = run; }
    } as unknown as StoryColumnProps;
    window.matchMedia = (() => ({ matches: true, addEventListener: noop, removeEventListener: noop })) as unknown as typeof window.matchMedia;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...props} />));
    expect(mapRun !== undefined, "the map's message box is offered").toBe(true);
    act(() => mapRun!.send("hello"));
    expect(sent.length, "one send").toBe(1);
    expect(sent[0] === "hello", "the typed text is the input").toBe(true);
  });
});

describe("the run line's assistant while the turn runs", () => {
  const html = (status: string) => renderToStaticMarkup(
    <RunLineView line={{ status, word: "w", parts: [], costHint: undefined } as unknown as RunLine} selected={false} setting="Support's own assistant" />
  );
  it("leaves out Ran with while queued, starting or running, and says it once the turn ends", () => {
    expect(html("running").includes("run-preset"), "no run-preset while running").toBe(false);
    expect(html("starting").includes("run-preset"), "no run-preset while starting").toBe(false);
    expect(html("queued").includes("run-preset"), "no run-preset while queued").toBe(false);
    expect(html("succeeded").includes("run-preset"), "run-preset once done").toBe(true);
  });
});
