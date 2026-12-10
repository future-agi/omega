// Site-approved decision-history words (site-claims-gate-studio-missing-states-r5-1104): Reading earlier decisions…
// (copy-00), Read again (copy-03) and the history group's name Decisions (copy-04), as rebound at 106f67c6
// (activation-002: same conditions and handler, through displaySafe/Text), and the away view's nullish name fallback
// "Studio" (copy-25). Real admission/lifetime/focus hooks on the Node lifecycle host; synthetic DOM only.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, controls, deferred } from "../presets/actions.test-helpers.js";
import { FocusDocument, FocusNode } from "../events/inspection-focus.test-helpers.js";
import { DecisionPanel } from "./DecisionPanel.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending, known, record: () => undefined }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: ReactNode }) => createElement("aside", {}, children) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: (api: StudioClient, filter: { runId: string }) => {
    const task = deferred<{ interrupts: StudioInterrupt[]; pending: number; lastEventId: null }>();
    requests.push({ api, runId: filter.runId, task }); return task.promise;
  }
}));

type History = { interrupts: StudioInterrupt[]; pending: number; lastEventId: null };
let listeners: Set<() => void>, identityListeners: Set<() => void>;
let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" | "checking" }; report: ReturnType<typeof vi.fn>;
  subscribe(listener: () => void): () => void; subscribeIdentity(listener: () => void): () => void;
  call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let requests: Array<{ api: StudioClient; runId: string; task: ReturnType<typeof deferred<History>> }>;
let known: Record<string, StudioInterrupt>, pending: StudioInterrupt[], host: ActionHost | undefined, doc: FocusDocument;

beforeEach(() => {
  listeners = new Set(); identityListeners = new Set(); requests = []; known = {}; pending = [];
  connection = { api: {} as StudioClient, epoch: 0, gate: { kind: "ready" }, report: vi.fn(),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeIdentity: (listener) => { identityListeners.add(listener); return () => { identityListeners.delete(listener); }; },
    call: (request) => request(connection.api) };
  doc = new FocusDocument(); vi.stubGlobal("document", doc);
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

function mount(inline = false): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { inline, selection: { kind: "decision" }, entryId: "fixture", graph: undefined, runId: "run-a",
    run: undefined, stepIndex: undefined, tab: undefined, selectTab: () => undefined, readOnly: true, onRun: () => undefined, runNote: undefined, close: () => undefined }));
  return host;
}
const node = (id: string) => controls(host!.tree, id)[0];
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));
// The lifecycle host calls no refs: attach a synthetic node the way React would (React 18 keeps ref off props).
function attach(element: ReactNode, value: HTMLElement | null): void {
  if (!isValidElement(element)) throw new Error("No element to attach");
  const ref = (element as unknown as { ref?: unknown }).ref ?? (element.props as { ref?: unknown }).ref;
  if (typeof ref === "function") (ref as (target: HTMLElement | null) => void)(value);
  else if (ref !== null && typeof ref === "object") (ref as { current: HTMLElement | null }).current = value;
}
function resolved(index: number): StudioInterrupt {
  return { id: ["decision", index].join("-"), runId: "run-a", threadId: "t", entryId: "fixture", workflowId: "fixture", kind: "approval", nodeId: "node",
    label: null, key: "key", checkpointId: "cp", reason: "fixture", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
    status: "resolved", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: `2026-10-17T10:00:0${index}.000Z`, expiresAt: null,
    resolution: { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-10-17T10:00:00.000Z", receiptId: ["receipt", index].join("-") } };
}
const READING = '<p class="muted" role="status">Reading earlier decisions…</p>';
const region = () => renderToStaticMarkup(node("decision-history-region") as ReactElement);

describe("STUDIO-RIS-copy-00-REBIND-106f67c6 Reading earlier decisions…", () => {
  it.each([false, true])("is a status while the history read is in progress and no decision is chosen (inline %s)", async (inline) => {
    mount(inline);
    expect(requests).toHaveLength(1);
    expect(html()).toContain(READING);
    expect(html()).not.toContain("Nothing waits for you on this run.");
    expect(html()).not.toContain("Earlier decisions could not be read.");
    requests[0]!.task.resolve({ interrupts: [resolved(1)], pending: 0, lastEventId: null }); await host!.settle();
    expect(html()).not.toContain("Reading earlier decisions…");
    expect(node("decision")).toBeDefined();
  });

  it("is not shown beside a decision already displayed, nor once the read failed or settled empty", async () => {
    const decided = resolved(1); known = { [decided.id]: decided };
    mount();
    expect(node("decision")).toBeDefined();
    expect(html()).not.toContain("Reading earlier decisions…");
    host!.unmount(); known = {};
    mount();
    requests.at(-1)!.task.reject(new Error("fixture")); await host!.settle();
    expect(html()).not.toContain("Reading earlier decisions…");
    host!.unmount();
    mount();
    requests.at(-1)!.task.resolve({ interrupts: [], pending: 0, lastEventId: null }); await host!.settle();
    expect(html()).not.toContain("Reading earlier decisions…");
    expect(html()).toContain("Nothing waits for you on this run.");
  });
});

describe("STUDIO-RIS-copy-03-REBIND-106f67c6 Read again", () => {
  it.each([false, true])("follows the failed-history words and reads the history again (inline %s)", async (inline) => {
    mount(inline);
    requests[0]!.task.reject(new Error("fixture")); await host!.settle();
    const failed = node("decision-history-failed")!;
    expect(failed.props.className).toBe("muted");
    expect(renderToStaticMarkup(failed)).toMatch(/^<p class="muted" role="status" data-testid="decision-history-failed">Earlier decisions could not be read\. <button[^>]*data-testid="decision-history-retry"[^>]*>Read again<\/button><\/p>$/);
    expect(html()).not.toContain("fixture");
    node("decision-history-retry")!.props.onClick!(); host!.render();
    expect(requests).toHaveLength(2);
    expect(node("decision-history-retry")).toBeUndefined();
    expect(html()).toContain(READING);
  });

  it("stays in the failed-history paragraph while a decision is also displayed", async () => {
    const decided = resolved(1); known = { [decided.id]: decided };
    mount();
    requests[0]!.task.reject(new Error("fixture")); await host!.settle();
    expect(node("decision")).toBeDefined();
    expect(controls(node("decision-history-failed")!.props.children, "decision-history-retry")).toHaveLength(1);
    expect(renderToStaticMarkup(node("decision-history-retry") as ReactElement)).toContain(">Read again</button>");
  });

  it("is withdrawn when the read is revoked", async () => {
    mount();
    requests[0]!.task.reject(new Error("fixture")); await host!.settle();
    expect(node("decision-history-retry")).toBeDefined();
    connection.gate = { kind: "checking" }; host!.render();
    expect(node("decision-history-retry")).toBeUndefined();
  });
});

describe("STUDIO-RIS-copy-04-REBIND-106f67c6 Decisions", () => {
  it("names the history group whenever the side panel shows its content", async () => {
    mount();
    expect(region()).toMatch(/^<div /);
    expect(region()).toContain('role="group"');
    expect(region()).toContain('aria-label="Decisions"');
    requests[0]!.task.reject(new Error("fixture")); await host!.settle();
    expect(region()).toContain('aria-label="Decisions"');
    node("decision-history-retry")!.props.onClick!(); host!.render();
    requests[1]!.task.resolve({ interrupts: [], pending: 0, lastEventId: null }); await host!.settle();
    expect(html()).toContain("Nothing waits for you on this run.");
    expect(region()).toContain('aria-label="Decisions"');
  });

  it("names the inline group unless no decision is chosen, the history is ready and the group is not focused", async () => {
    mount(true);
    expect(region()).toContain('aria-label="Decisions"');
    requests[0]!.task.resolve({ interrupts: [], pending: 0, lastEventId: null }); await host!.settle();
    expect(node("decision-history-region")).toBeUndefined();
    expect(node("decision-panel")).toBeUndefined();
    host!.unmount();
    mount(true);
    requests.at(-1)!.task.reject(new Error("fixture")); await host!.settle();
    expect(region()).toContain('aria-label="Decisions"');
    (node("decision-history-region")!.props as unknown as { onFocusCapture(): void }).onFocusCapture(); host!.render();
    node("decision-history-retry")!.props.onClick!(); host!.render();
    requests.at(-1)!.task.resolve({ interrupts: [], pending: 0, lastEventId: null }); await host!.settle();
    expect(region()).toContain('aria-label="Decisions"');
    host!.unmount();
    known = { [resolved(1).id]: resolved(1) };
    mount(true);
    requests.at(-1)!.task.resolve({ interrupts: [], pending: 0, lastEventId: null }); await host!.settle();
    expect(node("decision")).toBeDefined();
    expect(region()).toContain('aria-label="Decisions"');
  });

  it("keeps the more specific name on the choices it nests", async () => {
    pending = [1, 2].map((index) => ({ ...resolved(index), id: ["waiting", index].join("-"), status: "pending" as const, resolution: null }));
    mount();
    expect(node("decision")).toBeDefined();
    expect(controls(host!.tree, "decision-choice")).toHaveLength(2);
    expect(region()).toContain('aria-label="Decisions this run waits for"');
    expect(region().match(/aria-label="Decisions"/g)).toHaveLength(1);
  });
});

describe("STUDIO-RIS-copy-25 away view name fallback", () => {
  async function handoff(prepare: (away: FocusNode) => void = () => undefined, regionHidden = true) {
    prepare(doc.fallback);
    mount();
    requests[0]!.task.reject(new Error("fixture")); await host!.settle();
    const history = new FocusNode(doc), button = new FocusNode(doc);
    history.hidden = regionHidden;
    attach(node("decision-history-region"), history.dom);
    const retry = node("decision-history-retry")!;
    attach(retry, button.dom); button.focus();
    retry.props.onClick!(); attach(retry, null); button.remove(); host!.render(); await host!.settle();
    return history;
  }

  it("names the away view Studio when the history group cannot take focus and the away view has neither a name nor a heading", async () => {
    const history = await handoff();
    expect(doc.activeElement).toBe(doc.fallback);
    expect(history.calls).toHaveLength(0);
    expect(doc.fallback.getAttribute("aria-label")).toBe("Studio");
    expect(doc.fallback.getAttribute("tabindex")).toBe("0");
  });

  it("leaves the away view unnamed while the history group itself can take focus", async () => {
    const history = await handoff(() => undefined, false);
    expect(doc.activeElement).toBe(history);
    expect(doc.fallback.getAttribute("aria-label")).toBeNull();
  });

  it("keeps the away view's own name, including an empty one, or its heading", async () => {
    await handoff((away) => away.setAttribute("aria-label", "Home"));
    expect(doc.fallback.getAttribute("aria-label")).toBe("Home");
    host!.unmount(); host = undefined; doc = new FocusDocument(); vi.stubGlobal("document", doc); requests = [];
    await handoff((away) => away.setAttribute("aria-label", ""));
    expect(doc.fallback.getAttribute("aria-label")).toBe("");
    host!.unmount(); host = undefined; doc = new FocusDocument(); vi.stubGlobal("document", doc); requests = [];
    await handoff((away) => { Object.assign(away, { querySelector: () => ({ textContent: "Support" }) }); });
    expect(doc.fallback.getAttribute("aria-label")).toBe("Support");
  });
});
