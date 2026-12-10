// @vitest-environment jsdom
// A viewer's conversation with the map beside it says why running is off once where it can be seen: the chat composer's line. The
// map's pause points are refused for the same ability, so their rings and the whole-workflow Pause points actions carry the reason
// as their title and accessible description (the fieldset's aria-describedby resolves to an element that says it), and the map draws
// no second loose line of it. Real components on a connection whose info names a viewer; deterministic jsdom, not browser evidence.
import type { StudioCaller, StudioGraphDocument, StudioInfo } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer as ChatComposer } from "../chat/Composer.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { BreakpointDots, BreakpointsScope, useEntryBreakpoints } from "./Breakpoints.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "support", kind: "workflow", static: true, workflowId: null, name: "Support", fingerprint: "fixture",
  entryNodeIds: ["input"], outputNodeId: "final", xray: { requested: 0, available: 0 }, issues: [],
  nodes: ["input", "final"].map((id) => ({ id, localId: id, parentId: null, depth: 0, kind: "tool", label: id, description: null, config: null, fingerprint: id, subgraph: null })),
  edges: [{ id: "e", localId: "e", parentId: null, source: "input", target: "final", kind: null, label: null, condition: null, config: null }]
};
const sam: StudioCaller = { name: "Sam Viewer", kind: "user", may: [] };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); window.localStorage.clear(); });

function Map(): ReactElement {
  const value = useEntryBreakpoints({ entryId: "support", graph, liveRunId: undefined, selectedNodeId: "final" });
  return <BreakpointsScope value={value}><BreakpointDots nodeId="final" name="Final" /></BreakpointsScope>;
}
async function show(): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(sam));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <section aria-label="Conversation">
      <ChatComposer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={() => undefined} />
    </section>
    <section aria-label="Map"><Map /></section>
  </ConnectionProvider>));
  return host;
}
/** Each text the eye sees that says the role may not run: inside no visually-hidden (.sr-only) element. */
function visibleRunRefusals(page: HTMLElement): HTMLElement[] {
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  const found: HTMLElement[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!(node.textContent ?? "").includes(CALLER_REFUSED_REASON.run)) continue;
    const element = node.parentElement!;
    if (element.closest(".sr-only") === null) found.push(element);
  }
  return found;
}

describe("a viewer's conversation and map say why running is off once", () => {
  it("draws one visible run refusal line on the screen, the composer's, and none loose in the map", async () => {
    const page = await show();
    const lines = visibleRunRefusals(page);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.closest('[aria-label="Map"]')).toBeNull();
  });

  it("keeps the reason as the accessible description of the map's refused controls", async () => {
    const page = await show();
    const map = page.querySelector<HTMLElement>('[aria-label="Map"]')!;
    const dots = [...map.querySelectorAll<HTMLButtonElement>('[data-testid="breakpoint-dot"]')];
    expect(dots).toHaveLength(2);
    for (const dot of dots) {
      expect(dot.disabled).toBe(true);
      expect(dot.title).toBe(CALLER_REFUSED_REASON.run);
      expect(dot.getAttribute("aria-description")).toBe(CALLER_REFUSED_REASON.run);
    }
    const group = map.querySelector<HTMLFieldSetElement>('[data-testid="pause-points"] fieldset')!;
    expect(group.disabled).toBe(true);
    expect(group.title).toBe(CALLER_REFUSED_REASON.run);
    const described = document.getElementById(group.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe(CALLER_REFUSED_REASON.run);
  });
});
