// @vitest-environment jsdom
// The composer's project and assistant choices. Beside Run the Graph view's composer shows an Assistant select (the entry's own
// assistant and its saved assistants, never models) and a Project select (No project and the caller's projects); both choices are
// kept per entry in this browser, so a reload shows them again and the next run sends them. Models are chosen in Run settings, and
// "Make default" stays on the default assistant, disabled, with its reason. Deterministic component interactions against a fake
// connection and a fake Studio server; not browser evidence (e2e/pq-picker-reload.spec.ts covers the browser).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { fixture, fresh, fakeConnection, project, api as projectApi } from "../projects/projects.test-helpers.js";

const f = vi.hoisted(() => ({
  start: undefined as unknown, story: undefined as undefined | Record<string, unknown>, open: undefined as unknown,
  catalog: undefined as unknown, defaultCalls: [] as unknown[]
}));
const ENTRY = "support";
const AT = "2026-01-01T00:00:00Z";
const preset = (id: string, name: string, isDefault: boolean): StudioPreset => ({
  id, entryId: ENTRY, name, description: null, incarnation: `${id}-i`, activeVersion: 1, latestVersion: 1, default: isDefault,
  createdAt: AT, updatedAt: AT, versions: [{ version: 1, config: {}, createdAt: AT, note: null, name, description: null, entryId: ENTRY }]
});
const catalogOf = (presets: StudioPreset[], defaultPresetId: string | null): StudioPresetCatalog => ({
  protocol: "studio-presets/1", entryId: ENTRY, defaultPresetId, presets,
  options: { agents: [{ nodeId: "agent", agentId: "agent", model: "source-model", instructions: "x", tools: [], inline: false }], contextSchema: null, nodes: [], problems: [] }
});
const models = { models: [
  { id: "local:a", provider: "local", displayName: "Model A", available: true },
  { id: "local:b", provider: "local", displayName: "Model B", available: true }
] };

vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const { fakeConnection: base, api: real } = await import("../projects/projects.test-helpers.js");
  const client = Object.assign(Object.create(real), {
    presets: async () => f.catalog,
    setDefaultPreset: async (...args: unknown[]) => { f.defaultCalls.push(args); return {}; },
    // The model list answers the models read; the project list is the fake Studio server's (this file's copy of it: modules are
    // read again on each page load, and the fixture set in beforeEach lives in the copy imported above).
    send: async (method: string, path: string, ...rest: unknown[]) => path.includes("/studio/v1/projects") ? (projectApi.send as (...a: unknown[]) => unknown).call(projectApi, method, path, ...rest) : models,
    getThread: async () => ({})
  });
  const info = { server: { name: "omega dev" }, capabilities: ["presets"], store: { deletesRuns: true } };
  const connection = { ...base, get info() { return info; }, call: <T,>(work: (c: typeof client) => Promise<T>) => work(client) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value, useLive: () => true };
});
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }) }));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3000, useRun: () => ({ start: (...args: unknown[]) => (f.start as (...a: unknown[]) => void)(...args), problem: undefined }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({ beforeSend: undefined }) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: { before: [], after: [] }, sendable: () => undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ ThreadsRail: () => null }));
vi.mock("./run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));
vi.mock("./workspace-actions.js", () => ({
  useWorkspaceActions: () => ({ actions: [], sheet: null, open: (...args: unknown[]) => (f.open as (...a: unknown[]) => void)(...args) })
}));
// The story column is drawn as its composer's foot only; the page's own props are kept for sending.
vi.mock("../story/StoryColumn.js", async () => {
  const { createElement } = await import("react");
  return { StoryColumn: (props: Record<string, unknown>) => { f.story = props; return createElement("div", { "data-testid": "composer-foot" }, props["composerExtra"] as never); } };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let unmount: (() => void) | undefined;
let page: HTMLElement;
// The page load still in progress. A case that runs out of time leaves its load running into the next case; React is one
// module for the whole file (vi.resetModules does not read node_modules again), so that load's act() overlapping the next
// case's leaves React's act scope open and no later render commits. afterEach waits for it before the next case starts.
let loading: Promise<HTMLElement> | undefined;

/** A page load: modules are read again (their in-memory choices start empty) while the browser's storage is kept. */
function load(): Promise<HTMLElement> {
  loading = loadPage();
  return loading;
}
async function loadPage(): Promise<HTMLElement> {
  unmount?.();
  vi.resetModules();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { EntryView } = await import("./EntryView.js");
  page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  unmount = () => { act(() => root.unmount()); page.remove(); unmount = undefined; };
  await act(async () => root.render(createElement(EntryView, {
    route: { kind: "entry", entryId: ENTRY, runId: undefined, xray: 0 }, entryId: ENTRY, theme: "light", navigate() {}, onThreadChange() {}
  } as never)));
  for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return page;
}
async function change(select: HTMLSelectElement | undefined, value: string): Promise<void> {
  expect(select, "the select to change").toBeDefined();
  if (select === undefined) return;
  const { act } = await import("react");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const foot = () => page.querySelector('[data-testid="composer-foot"]')!;
const selects = () => [...foot().querySelectorAll("select")];
const optionTexts = (select: HTMLSelectElement) => [...select.options].map((option) => option.textContent ?? "");
const withOption = (needle: string) => selects().find((select) => optionTexts(select).some((text) => text.includes(needle)));
const assistantSelect = () => withOption("Night shift");
const projectSelect = () => withOption("No project");

beforeEach(() => {
  fresh();
  window.localStorage.clear();
  f.start = vi.fn(); f.open = vi.fn(); f.story = undefined; f.defaultCalls = [];
  f.catalog = catalogOf([preset("night", "Night shift", false)], null);
  fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Nightly evals")];
});
afterEach(async () => { await loading?.catch(() => undefined); loading = undefined; unmount?.(); vi.restoreAllMocks(); });

describe("the Assistant select beside Run", () => {
  it("lists the entry's own assistant and its saved assistants, with no model among them", async () => {
    await load();
    const select = assistantSelect();
    expect(select, "a select beside Run with the saved assistant Night shift").toBeDefined();
    const texts = optionTexts(select!);
    expect(texts.some((text) => text.includes("own agent"))).toBe(true);
    expect(texts.some((text) => text.includes("Night shift"))).toBe(true);
    expect(texts.join("|")).not.toMatch(/Model A|Model B|source-model/);
  }, 20_000); // The file's first page load transforms EntryView's module graph: about 2 s on an idle machine; generous for a loaded one.
  it("keeps models out of the composer: no select beside Run lists them", async () => {
    await load();
    expect(withOption("Model A"), "a model select beside Run").toBeUndefined();
  });
  it("shows the chosen assistant beside Run after a reload", async () => {
    await load();
    await change(assistantSelect(), "night");
    expect(assistantSelect()!.value).toBe("night");
    await load();
    expect(assistantSelect()?.value, "the assistant select after a reload").toBe("night");
  });
});

describe("the Project select beside Run", () => {
  it("is a select of No project and the caller's projects, and changing it does not open Run settings", async () => {
    await load();
    const select = projectSelect();
    expect(select, "a select beside Run with No project").toBeDefined();
    expect(optionTexts(select!)).toEqual(["No project", "Support triage", "Nightly evals"]);
    await change(select!, "Support triage");
    expect(select!.value).toBe("Support triage");
    expect(f.open).not.toHaveBeenCalled();
  });
  it("is not a button that opens the Run settings sheet", async () => {
    await load();
    const choice = foot().querySelector('[data-testid="project-choice"]');
    expect(choice === null || choice.tagName === "SELECT", "project-choice is a select, not a button").toBe(true);
    expect(projectSelect()).toBeDefined();
  });
  it("keeps the chosen project per entry in the browser's storage", async () => {
    await load();
    await change(projectSelect(), "Support triage");
    const kept = Object.keys(window.localStorage).filter((key) => key.includes(ENTRY) && window.localStorage.getItem(key) === "Support triage");
    expect(kept, "a localStorage key for this entry holding the project").toHaveLength(1);
    expect(kept[0]).toMatch(/^omega-studio-/);
  });
  it("shows the chosen project beside Run after a reload", async () => {
    await load();
    await change(projectSelect(), "Nightly evals");
    await load();
    expect(projectSelect()?.value, "the project select after a reload").toBe("Nightly evals");
  });
  it("sends the chosen project with the next run, also after a reload", async () => {
    await load();
    await change(projectSelect(), "Support triage");
    await load();
    await (f.story!["onSend"] as (input: unknown) => unknown)("hello");
    const options = (f.start as ReturnType<typeof vi.fn>).mock.calls[0]?.[2] as { project?: string } | undefined;
    expect(options?.project).toBe("Support triage");
  });
  it("returns to No project when it is chosen again, and that persists", async () => {
    await load();
    await change(projectSelect(), "Support triage");
    await change(projectSelect(), "");
    await load();
    expect(projectSelect()?.value).toBe("");
    await (f.story!["onSend"] as (input: unknown) => unknown)("hello");
    expect((f.start as ReturnType<typeof vi.fn>).mock.calls[0]?.[2]).not.toHaveProperty("project");
  });
});

describe("Make default on the assistant that is already the default", () => {
  const makeDefault = () => [...foot().querySelectorAll("button")].find((button) => /make default/i.test(button.textContent ?? ""));
  it("is drawn disabled, with a reason, beside Run", async () => {
    f.catalog = catalogOf([preset("night", "Night shift", true)], "night");
    window.localStorage.setItem(`omega-studio-preset:${ENTRY}`, "night");
    await load();
    const button = makeDefault();
    expect(button, "a Make default button").toBeDefined();
    expect(button!.disabled).toBe(true);
    expect((button!.title || "").length, "a reason in the title").toBeGreaterThan(3);
  });
  it("is enabled on an assistant that is not the default, and sets it", async () => {
    f.catalog = catalogOf([preset("night", "Night shift", false), preset("day", "Day shift", true)], "day");
    window.localStorage.setItem(`omega-studio-preset:${ENTRY}`, "night");
    await load();
    const button = makeDefault();
    expect(button, "a Make default button").toBeDefined();
    expect(button!.disabled).toBe(false);
    const { act } = await import("react");
    await act(async () => { button!.click(); });
    expect(f.defaultCalls).toHaveLength(1);
  });
});

void fakeConnection; void projectApi;
