// A new conversation's empty story, for a caller whose list refuses sending (a viewer): it says what he can do (read the
// conversations and their runs), never "Say something to …" or "Type the input … then Run", and offers no example chip that
// would send. A caller who may run keeps the invite and the chips. Deterministic server rendering; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import type { Conversation } from "./useConversation.js";

const held = vi.hoisted(() => ({ may: undefined as string[] | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const info = () => held.may === undefined ? undefined : { caller: { name: "Sam", kind: "user", may: held.may } };
  return { useOptionalConnection: () => ({ connection: { info: info() } }), useConnection: () => ({ connection: { info: info(), pageLink: (hash: string) => hash } }) };
});
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("./useConversation.js", () => ({ useConversation: (): Conversation => ({ ready: true, totals: false, turns: [], runs: new Map() }) }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./useStoryFollow.js", () => ({
  useStoryFollow: () => ({ onScroll: () => undefined, follow: () => undefined, newSteps: 0, following: () => true }), waitingCard: () => null
}));

const noop = () => undefined;
const base: StoryColumnProps = {
  entryId: "router", agent: "Router", purpose: undefined, graph: undefined, schema: null, threadId: undefined,
  route: { kind: "entry", entryId: "router", runId: undefined, xray: 0 }, live: undefined, canRun: true, canRetry: false, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};
const message: StoryColumnProps = { ...base, schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
const withExamples: StoryColumnProps = { ...base, purpose: "Routes support questions.",
  schema: { type: "object", properties: { question: { type: "string", examples: ["Where is my order?"] } }, required: ["question"] } };
const render = (props: StoryColumnProps) => renderToStaticMarkup(<StoryColumn {...props} />).replace(/&#x27;/g, "'");
const VIEWER = "You can read the conversations with Router and their runs.";

beforeEach(() => {
  held.may = undefined;
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }) });
});
afterEach(() => vi.unstubAllGlobals());

describe("the empty story for a caller who may not send", () => {
  it("a viewer reads what he can do, never an invite to send or run", () => {
    held.may = [];
    for (const props of [base, message]) {
      const html = render(props);
      expect(html).toContain(`data-testid="story-reader">${VIEWER}</p>`);
      expect(html).not.toContain("Say something");
      expect(html).not.toContain("then Run");
    }
  });

  it("a viewer is offered no example chip, which would send", () => {
    held.may = [];
    const html = render(withExamples);
    expect(html).not.toContain('data-testid="example-chip"');
    expect(html).toContain("Routes support questions.");
    expect(html).toContain(VIEWER);
  });

  it("a caller who may run and start conversations, or a page with no list, keeps the invite", () => {
    held.may = ["run", "threads:create"];
    expect(render(message)).toContain("Say something to Router.");
    expect(render(base)).toContain("Type the input for Router below, then Run.");
    expect(render(message)).not.toContain("story-reader");
    expect(render(withExamples)).toContain('data-testid="example-chip"');
    held.may = undefined;
    expect(render(message)).toContain("Say something to Router.");
  });
});
