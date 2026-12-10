// Site-approved run-inspection words (site-claims-gate-studio-missing-states-r5-1104, activation-001): the events
// footer's Read again (copy-14) and Reading events… (copy-15), shared by EventStream and EventsDrawer, and the away
// view's nullish accessible-name fallback "Studio" that each surface leases (copy-19 EventStream, copy-22 EventsDrawer)
// when a removed, focused retry control's local container is ineligible. Real components and read/focus hooks on the
// Node lifecycle host; synthetic DOM only (no browser or accessibility-tree claim).
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { EventStream, EventStreamFoot } from "./EventStream.js";
import { EventsDrawer } from "./EventsDrawer.js";
import { FocusDocument, FocusNode } from "./inspection-focus.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));

type PendingStream = {
  runId: string;
  options: { onFrame: (frame: { event: string; data: string }) => void; signal: AbortSignal; lastEventId: string };
  reject: (error: Error) => void;
};
let listeners: Set<() => void>, identityListeners: Set<() => void>;
let connection: {
  api: { streamRunModes: ReturnType<typeof vi.fn> }; epoch: number; gate: { kind: "ready" | "checking" }; report: ReturnType<typeof vi.fn>;
  subscribe(listener: () => void): () => void; subscribeIdentity(listener: () => void): () => void;
};
let host: ActionHost | undefined;
let streams: PendingStream[];

beforeEach(() => {
  listeners = new Set(); identityListeners = new Set(); streams = [];
  connection = {
    api: { streamRunModes: vi.fn() }, epoch: 0, gate: { kind: "ready" }, report: vi.fn(),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeIdentity: (listener) => { identityListeners.add(listener); return () => { identityListeners.delete(listener); }; }
  };
  connection.api.streamRunModes.mockImplementation((runId: string, _modes: readonly string[], options: PendingStream["options"]) => {
    let reject!: (error: Error) => void;
    const done = new Promise<void>((_resolve, no) => { reject = no; });
    streams.push({ runId, options, reject });
    return { done };
  });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

const VIEWS = ["stream", "drawer"] as const;
function mount(view: (typeof VIEWS)[number]): ActionHost {
  host = new ActionHost(() => view === "stream" ? createElement(EventStream, { runId: "r1" })
    : createElement(EventsDrawer, { runId: "r1", close: () => undefined, entryId: "e1", run: undefined, threadId: undefined, focus: undefined }));
  return host;
}
const html = () => renderToStaticMarkup(host!.tree as ReactElement);
function frame(stream: PendingStream, node: string, seq = 1): void {
  stream.options.onFrame({ event: "events", data: JSON.stringify({ mode: "events", runId: stream.runId, seq, ns: [],
    data: { kind: "workflow.step.started", nodeId: node } }) });
}
// The lifecycle host calls no refs: attach a synthetic node the way React would (React 18 keeps ref off props).
function attach(element: ReactNode, value: HTMLElement | null): void {
  if (!isValidElement(element)) throw new Error("No element to attach");
  const ref = (element as unknown as { ref?: unknown }).ref ?? (element.props as { ref?: unknown }).ref;
  if (typeof ref === "function") (ref as (node: HTMLElement | null) => void)(value);
  else if (ref !== null && typeof ref === "object") (ref as { current: HTMLElement | null }).current = value;
}
const foot = (props: Parameters<typeof EventStreamFoot>[0]) => renderToStaticMarkup(createElement(EventStreamFoot, props));
const READING = '<p class="quiet events-empty" role="status">Reading events…</p>';
const EMPTY = '<p class="quiet events-empty">No events in these modes yet.</p>';

describe("STUDIO-RIS-copy-15 Reading events…", () => {
  it("is the footer's status only while a read is in progress with no row shown", () => {
    expect(foot({ state: "reading", shown: 0, retry: undefined })).toBe(READING);
    expect(foot({ state: "reading", shown: 3, retry: undefined })).toBe("");
    for (const state of ["live", "ended"] as const) {
      expect(foot({ state, shown: 0, retry: undefined })).toBe(EMPTY);
      expect(foot({ state, shown: 0, retry: undefined })).not.toContain("Reading events…");
    }
    expect(foot({ state: "failed", shown: 0, retry: undefined })).not.toContain("Reading events…");
    expect(foot({ state: "superseded", shown: 0, retry: undefined })).toBe("");
  });

  it.each(VIEWS)("shows while the %s's first read has no rows, then gives way to rows or to the settled empty words", (view) => {
    mount(view);
    expect(streams).toHaveLength(1);
    expect(html()).toContain(READING);
    expect(html()).not.toContain("No events in these modes yet.");
    frame(streams[0]!, "first"); host!.render();
    expect(html()).toContain('data-testid="event-row"');
    expect(html()).not.toContain("Reading events…");
    host!.unmount();
    mount(view);
    streams.at(-1)!.options.onFrame({ event: "studio.replayed", data: "{}" }); host!.render();
    expect(html()).toContain(EMPTY);
    expect(html()).not.toContain("Reading events…");
  });
});

describe("STUDIO-RIS-copy-14 Read again", () => {
  it("follows the stopped sentence when a retry is offered, whether or not rows show, and never without one", () => {
    const retry = () => undefined;
    for (const shown of [0, 5]) {
      const said = foot({ state: "failed", shown, retry });
      expect(said).toContain('role="alert" data-testid="events-stopped">The event stream stopped. <button');
      expect(said).toMatch(/<button[^>]*data-testid="events-retry"[^>]*>Read again<\/button><\/p>$/);
    }
    const unoffered = foot({ state: "failed", shown: 0, retry: undefined });
    expect(unoffered).toContain("The event stream stopped.");
    expect(unoffered).not.toContain("Read again");
    for (const state of ["reading", "live", "ended", "superseded"] as const) expect(foot({ state, shown: 0, retry })).not.toContain("Read again");
  });

  it.each(VIEWS)("appears in the %s below rows it already showed, reads the stream again, and is withdrawn when the read is revoked", async (view) => {
    mount(view);
    frame(streams[0]!, "kept"); host!.render();
    streams[0]!.reject(new Error(["read", "stopped"].join(" "))); await host!.settle();
    const stopped = controls(host!.tree, "events-stopped")[0];
    expect(stopped).toBeDefined();
    const retry = controls(stopped!.props.children, "events-retry")[0];
    expect(retry?.props.children).toBe("Read again");
    expect(html()).toContain('data-testid="event-row"');
    retry!.props.onClick!(); host!.render();
    expect(streams).toHaveLength(2);
    expect(html()).not.toContain("Read again");
    streams[1]!.reject(new Error(["read", "stopped", "again"].join(" "))); await host!.settle();
    expect(controls(host!.tree, "events-retry")).toHaveLength(1);
    connection.gate = { kind: "checking" }; host!.render();
    expect(controls(host!.tree, "events-retry")).toHaveLength(0);
    expect(html()).not.toContain("Reading events…");
  });

  it.each(VIEWS)("is offered in the %s after an initial failure with no rows", async (view) => {
    mount(view);
    streams[0]!.reject(new Error(["read", "failed"].join(" "))); await host!.settle();
    expect(controls(host!.tree, "event-row")).toHaveLength(0);
    expect(controls(host!.tree, "events-retry")[0]?.props.children).toBe("Read again");
  });
});

describe("STUDIO-RIS-copy-19 / STUDIO-RIS-copy-22 away view name fallback", () => {
  // A focused Read again is removed by its own click. The surface (container) is visible or hidden; the away view
  // (FocusDocument's querySelector answer) is the first eligible landmark when the surface is not.
  async function handoff(view: (typeof VIEWS)[number], surfaceHidden: boolean, prepare: (away: FocusNode) => void = () => undefined) {
    const doc = new FocusDocument(); vi.stubGlobal("document", doc);
    prepare(doc.fallback);
    const region = new FocusNode(doc), button = new FocusNode(doc);
    region.hidden = surfaceHidden;
    const first = streams.length;
    mount(view);
    attach(host!.tree, region.dom);
    streams[first]!.reject(new Error(["read", "stopped"].join(" "))); await host!.settle();
    const retry = controls(host!.tree, "events-retry")[0]!;
    attach(retry, button.dom); button.focus();
    retry.props.onClick!();
    attach(retry, null); button.remove(); host!.render(); await host!.settle();
    return { doc, region };
  }

  it.each(VIEWS)("names the away view Studio in the %s when it has neither a name nor a heading", async (view) => {
    const { doc, region } = await handoff(view, true);
    expect(doc.activeElement).toBe(doc.fallback);
    expect(region.calls).toHaveLength(0);
    expect(doc.fallback.getAttribute("aria-label")).toBe("Studio");
    expect(doc.fallback.getAttribute("tabindex")).toBe("0");
  });

  it.each(VIEWS)("leaves the away view unnamed in the %s while the surface itself can take focus", async (view) => {
    const { doc, region } = await handoff(view, false);
    expect(doc.activeElement).toBe(region);
    expect(doc.fallback.getAttribute("aria-label")).toBeNull();
  });

  it.each(VIEWS)("keeps the away view's own name or heading in the %s, including an empty name", async (view) => {
    const named = await handoff(view, true, (away) => away.setAttribute("aria-label", "Home"));
    expect(named.doc.activeElement).toBe(named.doc.fallback);
    expect(named.doc.fallback.getAttribute("aria-label")).toBe("Home");
    host!.unmount(); host = undefined;
    const headed = await handoff(view, true, (away) => { Object.assign(away, { querySelector: () => ({ textContent: "Support" }) }); });
    expect(headed.doc.fallback.getAttribute("aria-label")).toBe("Support");
    host!.unmount(); host = undefined;
    const empty = await handoff(view, true, (away) => away.setAttribute("aria-label", ""));
    expect(empty.doc.fallback.getAttribute("aria-label")).toBe("");
  });
});
