// @vitest-environment jsdom
// The project chosen beside Run is one choice per agent, kept in this browser. A new conversation (a new thread) and a fresh page load
// start with it, so the chat bar never says "No project" after a project was chosen. Deterministic component interactions against a fake
// connection; not browser evidence.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

const held = vi.hoisted(() => ({ projectArgs: [] as unknown[] }));
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
  useChat: (...args: unknown[]) => {
    // useChat(entryId, threadId, leaf, open, preset, model, reasoningEffort, project): the project is the eighth argument.
    held.projectArgs.push(args[7]);
    return { view: undefined, live: undefined, loading: false, problem: undefined, sending: false, send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined };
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
vi.mock("../presets/ModelPicker.js", () => ({ ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ ThreadsRail: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../chat/ChatScreen.js", () => ({ ChatScreen: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const settle = async () => { for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function show(threadId: string): Promise<HTMLElement> {
  const { ChatView } = await import("../chat/ChatView.js");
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

const noop = () => undefined;
beforeEach(() => {
  // ChatView follows the phone and rail-overlay widths; jsdom has no matchMedia, so the page is a wide one (no query matches).
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: noop, removeEventListener: noop }));
  fresh();
  window.localStorage.clear();
  held.projectArgs = [];
  fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Nightly evals")];
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); vi.resetModules(); });

describe("the kept project choice in a chat", () => {
  it("a fresh chat starts with the project kept for the agent, and its messages go to it", async () => {
    (await import("./project-choice-store.js")).keepProject("support", "Nightly evals");
    await show("thread_1");
    expect(select()?.value, "the chat bar's project").toBe("Nightly evals");
    expect(held.projectArgs.at(-1)).toBe("Nightly evals");
  });

  it("a project chosen in one conversation is the project of the next conversation and of a reload", async () => {
    await show("thread_1");
    await choose("Support triage");
    expect((await import("./project-choice-store.js")).readKeptProject("support"), "the choice is kept for the agent").toBe("Support triage");
    unmount();
    await show("thread_2");
    expect(select()?.value, "a new conversation").toBe("Support triage");
    expect(held.projectArgs.at(-1)).toBe("Support triage");
    unmount();
    vi.resetModules();
    await show("thread_3");
    expect(select()?.value, "a page load").toBe("Support triage");
  });
});
