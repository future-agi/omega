// DENS: Deploy stays visible; below 1280 the secondary Run settings action belongs in the existing turn menu.
// Like ux-broken-entry-offers.test.tsx, inspect the real story under a server render, then render its composer.
// The existing ActionHost opens the real TurnMenu and invokes its item; no browser or layout is simulated here.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer, type ComposerProps } from "../input/Composer.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { TurnMenu, type TurnMenuProps } from "../story/TurnMenu.js";
import { turnsOf } from "../story/turn-model.js";
import { TurnView, type TurnViewProps } from "../story/TurnView.js";
import type { Conversation, ConversationRunRecord } from "../story/useConversation.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../story/useConversation.js", () => ({ useConversation: () => conversation }));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection: { pageLink: (hash: string) => hash } })
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useProject: () => ({ project: { runs: {}, threads: {} } })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({
  ...(await original<typeof import("../drift/DevEvents.js")>()),
  useDevState: () => ({ generation: 1, restarts: [], fullHistory: false })
}));

let width = 1024;
let conversation: Conversation;
let menuHost: ActionHost | undefined;
const openSettings = vi.fn();
const openRecord = vi.fn();
const record = (status: ConversationRunRecord["status"] = "succeeded"): ConversationRunRecord => ({
  runId: "run_1", status, view: undefined, totals: undefined, decisions: [], live: undefined
});
const props = (overrides: Partial<StoryColumnProps> = {}): StoryColumnProps => ({
  entryId: "router", agent: "Router", purpose: undefined, graph: undefined,
  schema: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
  threadId: "thread_1", route: { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 },
  live: undefined, canRun: true, canRetry: false, busy: false, problem: undefined,
  onSend: vi.fn(), onCancel: vi.fn(), onContinue: vi.fn(), onShowRun: vi.fn(), onSelectNode: vi.fn(), onWhy: vi.fn(), onRunChanged: vi.fn(),
  onRunSettings: openSettings,
  turnActions: [{ id: "record", label: "Run record", group: "turn", select: openRecord }],
  ...overrides
});

function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap((child: ReactNode) => elements(child));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function elementOf<P>(node: ReactNode, component: unknown): ReactElement<P> {
  const element = elements(node).find((item) => item.type === component);
  if (element === undefined) throw new Error("Expected component was not drawn");
  return element as ReactElement<P>;
}
function story(overrides: Partial<StoryColumnProps> = {}): ReactElement {
  let shown: ReactElement | undefined;
  function Probe(): null { shown = StoryColumn(props(overrides)); return null; }
  renderToStaticMarkup(<Probe />);
  if (shown === undefined) throw new Error("The story did not render");
  return shown;
}
const composer = (shown: ReactElement) => renderToStaticMarkup(elementOf<ComposerProps>(shown, Composer));
function menu(shown: ReactElement): ReactElement<TurnMenuProps> {
  const turn = elementOf<TurnViewProps>(shown, TurnView);
  return elementOf<TurnMenuProps>(TurnView(turn.props), TurnMenu);
}
const settingsItems = (shown: ReactElement) => (menu(shown).props.actions ?? []).filter((item) => item.id === "run-settings");

beforeEach(() => {
  width = 1024;
  conversation = { turns: turnsOf([{ id: "run_1", createdMs: 1 }]), runs: new Map([["run_1", record()]]), ready: true, totals: false };
  openSettings.mockClear(); openRecord.mockClear();
  // The real useMediaQuery reads this breakpoint; effects do not run during the story's server render.
  vi.stubGlobal("window", {
    matchMedia: (query: string) => ({ matches: query === "(min-width: 1280px)" && width >= 1280 })
  });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => { menuHost?.unmount(); menuHost = undefined; vi.unstubAllGlobals(); });

describe("Run settings within the narrow conversation's control budget", () => {
  it.each([600, 1024, 1279])("at %i px folds Run settings into the existing menu, without hiding Send", (at) => {
    width = at;
    const shown = story();
    const html = composer(shown);
    expect(html).not.toContain('data-testid="run-settings-open"');
    expect(html).toContain('data-testid="composer-message"');
    expect(html).toContain('data-testid="run-submit"');
    expect(settingsItems(shown)).toHaveLength(1);
    menuHost = new ActionHost(() => menu(shown));
    expect(renderToStaticMarkup(<>{menuHost.tree}</>)).not.toContain('data-testid="turn-action-run-settings"');
    click(menuHost, "turn-menu");
    expect(renderToStaticMarkup(<>{menuHost.tree}</>)).toMatch(/role="menuitem"[^>]*data-testid="turn-action-run-settings"[^>]*>Run settings/);
    expect(controls(menuHost.tree, "turn-action-record")).toHaveLength(1);
    click(menuHost, "turn-action-run-settings");
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(openSettings).toHaveBeenCalledWith();
    expect(openRecord).not.toHaveBeenCalled();
    expect(controls(menuHost.tree, "turn-action-run-settings")).toHaveLength(0);
  });

  it.each([1280, 1440])("at %i px keeps Run settings inline, with no duplicate menu item", (at) => {
    width = at;
    const shown = story();
    expect(composer(shown)).toContain('data-testid="run-settings-open"');
    expect(settingsItems(shown)).toEqual([]);
  });

  it("before the first turn keeps Run settings inline because there is no menu", () => {
    conversation = { turns: [], runs: new Map(), ready: true, totals: false };
    const shown = story({ route: { kind: "entry", entryId: "router", runId: undefined, xray: 0 } });
    expect(composer(shown)).toContain('data-testid="run-settings-open"');
    expect(elements(shown).some((element) => element.type === TurnView)).toBe(false);
  });

  it("while a turn is being read keeps Run settings inline until its menu can render", () => {
    conversation = { ...conversation, runs: new Map() };
    const shown = story();
    expect(composer(shown)).toContain('data-testid="run-settings-open"');
    expect(elements(shown).some((element) => element.type === TurnView)).toBe(false);
  });

  it("while a step replaces the story keeps Run settings beside Send, not in the hidden menu", () => {
    const shown = story({ replaced: <section>Step details</section> });
    expect(composer(shown)).toContain('data-testid="run-settings-open"');
    expect(composer(shown)).toContain('data-testid="run-submit"');
    expect(settingsItems(shown)).toEqual([]);
  });

  it("does not offer unavailable Run settings in either place, including at phone width", () => {
    width = 390;
    const shown = story({ onRunSettings: undefined });
    expect(composer(shown)).not.toContain('data-testid="run-settings-open"');
    expect(settingsItems(shown)).toEqual([]);
    expect(composer(shown)).toContain('data-testid="run-submit"');
  });

  it("while a turn runs keeps Stop and does not add a settings offer", () => {
    conversation = { ...conversation, runs: new Map([["run_1", record("running")]]) };
    const shown = story();
    const html = composer(shown);
    expect(html).toContain('data-testid="run-action"');
    expect(html).toContain("Stop</button>");
    expect(html).not.toContain('data-testid="run-settings-open"');
    expect(elementOf<TurnViewProps>(shown, TurnView).props.actions?.some((item) => item.id === "run-settings")).toBe(false);
  });
});
