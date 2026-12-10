// @vitest-environment jsdom
// On a narrow window (under 1100 px) the open conversations rail floats over the page, and a dimming scrim fills the rest of the page
// behind it: nearly opaque, so the page's words do not read past the rail's edge, and a tap on it closes the rail. Where the rail sits
// in the page's flow (beside the story, on Home) there is no scrim. Deterministic component interactions in jsdom and stylesheet rules
// read as text; jsdom lays nothing out, so this is not browser evidence.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioThread, StudioThreadList } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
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

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "threads.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** The declarations of every rule whose selector list names `selector`, in `sheet`. */
const rules = (sheet: string, selector: RegExp) => [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => selector.test(match[1]!)).map((match) => match[2]!).join(";");

describe("the narrow conversations rail's scrim", () => {
  it("draws a scrim beside the open rail, and a tap on it closes the rail", async () => {
    const scrim = one('[data-testid="rail-scrim"]');
    expect(scrim, "the scrim is drawn with the open rail").not.toBeNull();
    expect(scrim!.getAttribute("aria-hidden")).toBe("true");
    await act(async () => { scrim!.click(); });
    expect(one('[data-testid="threads-rail"]')?.getAttribute("data-open")).toBe("false");
    expect(one('[data-testid="rail-scrim"]'), "no scrim with the rail closed").toBeNull();
  });

  it("shows only under 1100 px, fills the page behind the rail, dims nearly to opaque, and stays off where the rail is in the flow", () => {
    expect(rules(css, /^\s*\.rail-scrim\s*$/), "hidden on a wide window").toMatch(/display:\s*none/);
    const narrow = css.slice(css.indexOf("@media (max-width: 1099px)"));
    const shown = rules(narrow.slice(0, narrow.indexOf("}\n}") + 3), /\.rail-scrim/);
    expect(shown).toMatch(/display:\s*block/);
    expect(shown).toMatch(/position:\s*absolute/);
    expect(shown).toMatch(/inset:\s*0/);
    const alpha = /rgb\([^)]*\/\s*(\d+)%\)/.exec(shown);
    expect(Number(alpha?.[1]), "nearly opaque").toBeGreaterThanOrEqual(80);
    expect(rules(css, /\.workspace-story\s*>\s*\.rail-scrim/)).toMatch(/display:\s*none/);
    expect(rules(css, /\.home-history\s+\.rail-scrim/)).toMatch(/display:\s*none/);
  });
});
