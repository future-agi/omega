// @vitest-environment jsdom
// The chat bar's "Next runs go to" follows the open conversation: opening one shows the project its latest run was recorded in, and the
// next message goes there, while the choice kept for new conversations stays as it was. Deterministic component interactions against a
// fake connection; not browser evidence.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

const held = vi.hoisted(() => ({ projectArgs: [] as unknown[], leaf: undefined as string | undefined, view: undefined as { readonly leaf: string; readonly [key: string]: unknown } | undefined }));
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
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
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: noop, removeEventListener: noop }));
  fresh();
  window.localStorage.clear();
  held.projectArgs = [];
  held.leaf = undefined;
  fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Nightly evals")];
  fixture.runs = [runItem("run_1", "succeeded", "proj_2", { threadId: "thread_1", entryId: "support" })];
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); vi.resetModules(); });

describe("the project choice in a chat that is opened", () => {
  it("shows the project of the conversation's latest run, sends there, and keeps the choice for new conversations", async () => {
    (await import("./project-choice-store.js")).keepProject("support", "Support triage");
    held.leaf = "run_1";
    await show("thread_1");
    expect(select()?.value, "the opened conversation's project").toBe("Nightly evals");
    expect(held.projectArgs.at(-1), "the next message's project").toBe("Nightly evals");
    expect((await import("./project-choice-store.js")).readKeptProject("support"), "the choice for new conversations").toBe("Support triage");
    unmount();
    held.leaf = undefined;
    await show("thread_2");
    expect(select()?.value, "a new conversation").toBe("Support triage");
    expect(held.projectArgs.at(-1)).toBe("Support triage");
  }, 20_000);
});
