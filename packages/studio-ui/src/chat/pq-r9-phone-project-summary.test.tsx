// @vitest-environment jsdom
// On a phone (390 px) the project stays in sight: the Run settings summary leads with where the next runs go, so the line's cut takes
// the model, not the project, and the reply on screen says "Recorded in <project>" in the chat itself, not only inside the Run settings
// sheet. Deterministic component interactions in jsdom with a fake connection; not browser evidence.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture, fresh, project, useFakeConnection } from "../projects/projects.test-helpers.js";

const held = vi.hoisted(() => ({ projectArgs: [] as unknown[], leaf: undefined as string | undefined, view: undefined as { readonly leaf: string; readonly [key: string]: unknown } | undefined }));
vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: (...args: unknown[]) => {
    // useChat(entryId, threadId, leaf, open, preset, model, reasoningEffort, project): the project is the eighth argument.
    held.projectArgs.push(args[7]);
    if (held.leaf !== undefined && held.view?.leaf !== held.leaf) held.view = { threadId: args[1], leaf: held.leaf, activeRunId: null, transcript: [], navigation: [] };
    return { view: held.leaf === undefined ? undefined : held.view, live: undefined, loading: false, problem: undefined, sending: false, send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined };
  }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection()
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ decisions: [], known: new Set() }) };
});
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", () => ({ PresetPicker: () => null }));
vi.mock("../presets/RanWith.js", () => ({ RanWith: () => null }));
vi.mock("../presets/ModelPicker.js", () => ({ ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ ThreadsRail: () => null }));
vi.mock("../projects/ProjectScreens.js", async () => {
  const { createElement } = await import("react");
  return { LazyRunProjectLink: ({ runId, label }: { runId: string; label?: string }) => createElement("p", { className: "quiet run-project", "data-testid": "recorded-stub" }, `${label} ${runId}`) };
});
vi.mock("./ChatScreen.js", () => ({ ChatScreen: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const settle = async () => { for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function show(threadId: string): Promise<HTMLElement> {
  const { ChatView } = await import("./ChatView.js");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(ChatView, {
    route: { kind: "thread", threadId, runId: undefined, xray: 0 }, entryId: "support", navigate: () => undefined, theme: "light",
    onThreadChange: () => undefined, title: "Support", runnable: true, onGraph: () => undefined
  } as never)));
  await settle();
  return host;
}
const unmount = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };
const select = () => document.querySelector<HTMLSelectElement>('[data-testid="chat-project"]');
async function choose(name: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select()!, name);
    select()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

beforeEach(() => {
  // A phone: every width query of the chat matches (below 600 px, below 1100 px).
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  fresh();
  window.localStorage.clear();
  held.projectArgs = [];
  held.leaf = "run_1";
  fixture.projects = [project("proj_1", "Support triage")];
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); vi.resetModules(); });

describe("the project on a phone", () => {
  it("leads the Run settings summary, and the reply's Recorded in shows in the chat outside the sheet", async () => {
    (await import("../projects/project-choice-store.js")).keepProject("support", "Support triage");
    const page = await show("thread_new");
    const summary = page.querySelector('[data-testid="run-settings-summary"] .run-settings-summary-text');
    expect(summary?.textContent, "the summary's words").toMatch(/^Support triage · Support's own agent/);
    const recorded = [...page.querySelectorAll('[data-testid="recorded-stub"]')];
    expect(recorded.map((item) => item.textContent)).toEqual(["Recorded in run_1"]);
    expect(recorded[0]!.closest('[data-testid="chat-bar"]'), "outside the fixed bar and its sheet").toBeNull();
  }, 20_000);
});
