// @vitest-environment jsdom
// Pause points go with a caller's next run of the agent (and to a run that has not ended): a caller whose role may not run it (a
// viewer; the server's list for this caller) has no next run to save them for. The map's rings are drawn but off in the one refused
// look (disabled, data-refused, the reason as their title), a click or `b` changes nothing, the whole-workflow Pause points actions
// are off with the reason as their title and description, and the map's visually hidden status words (the composer draws the one visible line of it) say "Your role can't run agents or send messages", never
// "Saved for next run". A caller who may run sets them as before. Real hooks on a real connection whose info names the caller;
// deterministic component interactions in jsdom, not browser evidence.
import type { StudioCaller, StudioGraphDocument, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BreakpointDots, BreakpointsScope, useEntryBreakpoints } from "../breakpoints/Breakpoints.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { COMPOSER_REFUSED_WORDS } from "../input/composer-refusal.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "entry", kind: "workflow", static: true, workflowId: null, name: "Example", fingerprint: "fixture",
  entryNodeIds: ["input"], outputNodeId: "final", xray: { requested: 0, available: 0 }, issues: [],
  nodes: ["input", "route", "final"].map((id) => ({ id, localId: id, parentId: null, depth: 0, kind: "tool", label: id,
    description: null, config: null, fingerprint: id, subgraph: null })),
  edges: ["input", "route"].map((source, i) => ({ id: source, localId: source, parentId: null, source, target: i === 0 ? "route" : "final",
    kind: null, label: null, condition: null, config: null }))
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); window.localStorage.clear(); });

const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create"] };

function Map(): React.ReactElement {
  const value = useEntryBreakpoints({ entryId: "entry", graph, liveRunId: undefined, selectedNodeId: "route" });
  return <BreakpointsScope value={value}><BreakpointDots nodeId="route" name="Route" /></BreakpointsScope>;
}
async function show(caller: StudioCaller): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><Map /></ConnectionProvider>));
  return host;
}
const dots = (page: ParentNode) => [...page.querySelectorAll<HTMLButtonElement>('[data-testid="breakpoint-dot"]')];
const status = (page: ParentNode) => page.querySelector('[role="status"]')!.textContent;

describe("a caller whose role may not run the agent sets no pause points", () => {
  it("draws the rings off in the refused look, with the reason as their title", async () => {
    const page = await show(viewer);
    expect(dots(page)).toHaveLength(2);
    for (const dot of dots(page)) {
      expect(dot.disabled).toBe(true);
      expect(dot.dataset.refused).toBe("true");
      expect(dot.title).toBe(COMPOSER_REFUSED_WORDS);
    }
  });

  it("a click or `b` saves nothing, and the map says the reason, not \"Saved for next run\"", async () => {
    const page = await show(viewer);
    await act(async () => { dots(page)[0]!.click(); });
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true, cancelable: true })); });
    expect(dots(page).every((dot) => dot.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(page.querySelector('[data-testid="pause-word"]')).toBeNull();
    expect(window.localStorage.getItem("omega-studio-breakpoints:entry")).toBeNull();
    expect(status(page)).toBe(COMPOSER_REFUSED_WORDS);
    expect(page.textContent).not.toContain("Saved for next run");
  });

  it("turns the whole-workflow Pause points actions off, described by the map's one status line rather than a second line", async () => {
    const page = await show(viewer);
    const disclosure = page.querySelector('[data-testid="pause-points"]')!;
    const group = disclosure.querySelector("fieldset")!;
    expect(group.disabled).toBe(true);
    for (const button of disclosure.querySelectorAll("button")) expect(button.matches(":disabled"), button.textContent!).toBe(true);
    expect(disclosure.querySelector('[data-testid="refused-note"]')).toBeNull();
    expect(group.title).toBe(COMPOSER_REFUSED_WORDS);
    expect(document.getElementById(group.getAttribute("aria-describedby")!)!.textContent).toBe(COMPOSER_REFUSED_WORDS);
  });

  it("a caller who may run sets a pause point and is told it is saved for the next run", async () => {
    const page = await show(ada);
    expect(dots(page).every((dot) => !dot.disabled && dot.dataset.refused === undefined)).toBe(true);
    await act(async () => { dots(page)[0]!.click(); });
    expect(dots(page)[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(status(page)).toContain("Saved for next run");
    expect(page.querySelector('[data-testid="pause-points"] fieldset')!.hasAttribute("disabled")).toBe(false);
  });
});
