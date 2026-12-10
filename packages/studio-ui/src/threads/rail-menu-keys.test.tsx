// @vitest-environment jsdom
// The conversations rail's ⋯ menu behaves like every other menu in the rail: a refused "Delete conversations older than…" is
// greyed with the shared refused class and its reason as its own element under the label (not words run into it), Esc closes
// the menu and gives focus back to its ⋯, a click outside closes it, and opening a conversation's own ⋯ menu closes it, so
// two menus are never open side by side. Deterministic component interactions in jsdom: the real rail, its data mocked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioThread, StudioThreadList } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

let context: ReturnType<typeof useConnection>;
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => context, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));

const info = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "rail", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576 },
  // A viewer: reading only, so deleting conversations is refused up front.
  caller: { id: "u_vera", name: "Vera Viewer", kind: "user", may: [] }
} as unknown as StudioInfo;
const thread = (id: string): StudioThread => ({
  id, name: `Conversation ${id}`, entryId: "support", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.000Z"
});
const page: StudioThreadList = { threads: [thread("a"), thread("b")], total: 2, nextOffset: null };

let root: Root | undefined;
let host: HTMLElement | undefined;
let props: ThreadsRailProps;
const settle = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };
const one = (selector: string) => host!.querySelector<HTMLElement>(selector);
const key = async (target: Element, name: string) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
};
const openRailMenu = async () => {
  await act(async () => { one('[data-testid="rail-menu"]')!.click(); });
  expect(one('[data-testid="rail-prune"]'), "the rail's menu opened").not.toBeNull();
};

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.setItem("omega-studio-threads-rail", "open");
  window.matchMedia = ((query: string) => ({ matches: query === "(min-width: 1100px)", media: query, addEventListener: () => undefined,
    removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection, "info", "get").mockReturnValue(info);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  vi.spyOn(connection.api, "listThreads").mockResolvedValue(page);
  vi.spyOn(connection.api, "countThreads").mockResolvedValue({ count: 2 } as never);
  props = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate: vi.fn(), onChange: vi.fn(), newConversation: false, openWhenWide: true };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(<ThreadsRail {...props} />); });
  await settle();
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); window.localStorage.clear();
});

describe("the conversations rail's ⋯ menu", () => {
  it("shows a refused Delete conversations older than… in the one refused style, its reason on its own line", async () => {
    await openRailMenu();
    const item = one('[data-testid="rail-prune"]')!;
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.classList.contains("menu-refused"), "the item carries the shared refused class").toBe(true);
    const note = item.querySelector(".refused-note");
    expect(note, "the reason is its own element with the shared class").not.toBeNull();
    expect(note!.textContent).toBe(CALLER_REFUSED_REASON["threads:delete"]);
    expect(item.textContent).toBe(`Delete chats older than…${CALLER_REFUSED_REASON["threads:delete"]}`);
  });

  it("closes on Esc from inside the menu and gives focus back to its ⋯", async () => {
    await openRailMenu();
    const item = one('[data-testid="rail-prune"]')!;
    item.focus();
    await key(item, "Escape");
    expect(one('[data-testid="rail-prune"]'), "Esc closed the menu").toBeNull();
    expect(document.activeElement).toBe(one('[data-testid="rail-menu"]'));
    expect(one('[data-testid="rail-menu"]')!.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Esc with focus on its ⋯", async () => {
    await openRailMenu();
    const trigger = one('[data-testid="rail-menu"]')!;
    trigger.focus();
    await key(trigger, "Escape");
    expect(one('[data-testid="rail-prune"]'), "Esc on the ⋯ closed the menu").toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on a click outside it", async () => {
    await openRailMenu();
    await act(async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(one('[data-testid="rail-prune"]'), "a click away closed the menu").toBeNull();
  });

  it("closes when a conversation's own ⋯ menu opens, so one menu is open at a time", async () => {
    await openRailMenu();
    const rowMenu = one('[data-testid="thread-menu"]');
    expect(rowMenu, "a conversation row is listed").not.toBeNull();
    // Opened from the keyboard (Enter on the ⋯ fires a click and no mousedown): the rail's menu must still close.
    await act(async () => { rowMenu!.click(); });
    expect(one('[data-testid="thread-delete"]'), "the row's menu opened").not.toBeNull();
    expect(one('[data-testid="rail-prune"]'), "the rail's menu closed").toBeNull();
    expect(host!.querySelectorAll('[role="menu"]')).toHaveLength(1);
  });
});
