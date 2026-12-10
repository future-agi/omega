// Node-only callback/lifecycle regression, using the existing ActionHost and focus stand-ins.
// No native focus on click: this models WebKit mouse activation, including a nested label target.
import { Children, createElement, isValidElement, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StepView, type StepViewProps } from "../inspector/StepView.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import type { GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";

const h = vi.hoisted(() => ({ connection: { api: {}, info: { capabilities: [] } } }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection: h.connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()), useProject: () => ({ project: { threads: {}, runs: {} } })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3_000, useRun: () => ({ model: undefined, gone: undefined }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({ editor: () => undefined, actions: {}, menu: () => undefined }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", async (original) => ({ ...(await original<typeof import("../breakpoints/Breakpoints.js")>()), useEntryBreakpoints: () => ({}) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", async (original) => ({
  ...(await original<typeof import("../graph/map-overlay.js")>()), useMapOverlay: () => ({ statuses: undefined, taken: new Set() })
}));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./workspace-actions.js", async (original) => ({
  ...(await original<typeof import("./workspace-actions.js")>()), useWorkspaceActions: () => ({ actions: [], sheet: null })
}));
vi.mock("./run-drawer.js", async (original) => ({
  ...(await original<typeof import("./run-drawer.js")>()), useRunDrawer: () => ({ open: undefined, close() {}, openDrawer() {} })
}));

class FocusNode {
  isConnected = true;
  constructor(readonly ownerDocument: FocusDocument, readonly tag: string, readonly parent: FocusNode | null = null) {}
  get dom() { return this as unknown as HTMLElement; }
  closest(selector: string): FocusNode | null {
    return selector.split(",").some((part) => part.trim() === this.tag) ? this : this.parent?.closest(selector) ?? null;
  }
  focus = vi.fn((_options?: FocusOptions) => { if (this.isConnected) this.ownerDocument.activeElement = this.dom; });
}
class FocusDocument {
  body = new FocusNode(this, "body").dom;
  activeElement = this.body;
}
function elements(tree: ReactNode): ReactElement[] {
  return Children.toArray(tree).flatMap((child) => isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function propsOf<P>(tree: ReactNode, type: unknown): P {
  const found = elements(tree).find((element) => element.type === type);
  expect(found).toBeDefined();
  return found!.props as P;
}

let host: ActionHost;
let tree: ReactElement;
let route: GraphRoute;
let doc: FocusDocument;
let heading: FocusNode;
let keys: Set<(event: KeyboardEvent) => void>;
const initial: GraphRoute = { kind: "entry", entryId: "entry", runId: "run", xray: 0 };
function Probe(): null {
  tree = EntryView({ route, entryId: "entry", navigate: (next) => { route = next as GraphRoute; }, theme: "light", onThreadChange() {} });
  const title = elements(tree).find((element) => element.props["data-testid"] === "workspace-title");
  // ActionHost does not mount DOM nodes. Attach the fallback before its real layout effects run.
  const ref = (title as unknown as { ref?: { current: HTMLElement | null } }).ref;
  if (ref !== undefined) ref.current = heading.dom;
  return null;
}
beforeEach(() => {
  route = { ...initial }; doc = new FocusDocument(); heading = new FocusNode(doc, "h1"); keys = new Set();
  vi.stubGlobal("HTMLElement", FocusNode); vi.stubGlobal("Element", FocusNode); vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => { if (type === "keydown") keys.add(listener); },
    removeEventListener: (type: string, listener: (event: KeyboardEvent) => void) => { if (type === "keydown") keys.delete(listener); }
  });
  host = new ActionHost(() => createElement(Probe));
});
afterEach(() => { host?.unmount(); vi.unstubAllGlobals(); });

// Dispatch only the entry's real capture and opening callbacks; do not implicitly focus the target.
function click(target: FocusNode, activate: () => void) {
  const nativeEvent = { target: target.dom, eventPhase: 1 };
  const event = { target: target.dom, nativeEvent } as unknown as MouseEvent<HTMLDivElement>;
  const capture = (elements(tree).find((element) => element.props["data-testid"] === "entry-view")!.props as { onClickCapture?: (event: MouseEvent<HTMLDivElement>) => void }).onClickCapture;
  capture?.(event);
  nativeEvent.eventPhase = 3;
  activate();
  nativeEvent.eventPhase = 0;
}
function openStep() { propsOf<StoryColumnProps>(tree, StoryColumn).onSelectNode("run", "step", { step: undefined }); }
function commitOpen() {
  expect(route.nodeId).toBe("step"); host.render();
  // StepPage's title takes focus after opening; its DOM node detaches on close.
  doc.activeElement = new FocusNode(doc, "h2").dom;
}
function closeStep(how: "Escape" | "Back") {
  if (how === "Escape") {
    for (const listener of keys) listener({ key: "Escape", target: doc.activeElement, defaultPrevented: false } as unknown as KeyboardEvent);
  } else propsOf<StepViewProps>(propsOf<StoryColumnProps>(tree, StoryColumn).replaced, StepView).close();
  expect(route.nodeId).toBeUndefined();
  doc.activeElement = doc.body; // Commit removes the focused step title/Back control before the parent's layout effect.
  host.render();
}

describe("entry step pointer focus", () => {
  for (const prior of ["body", "composer"] as const) {
    it.each(["Escape", "Back"] as const)(`clicks an unfocused story step with ${prior} focused and restores its button after %s`, (how) => {
      const button = new FocusNode(doc, "button"), label = new FocusNode(doc, "span", button);
      doc.activeElement = prior === "body" ? doc.body : new FocusNode(doc, "textarea").dom;
      const before = doc.activeElement;
      click(label, openStep);
      expect(doc.activeElement).toBe(before);
      expect(button.focus).not.toHaveBeenCalled();
      commitOpen(); closeStep(how);
      expect(doc.activeElement).toBe(button.dom);
      expect(button.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
      expect(heading.focus).not.toHaveBeenCalled();
    });
  }

  it("does not reuse an unrelated completed click for a keyboard opening", () => {
    const unrelated = new FocusNode(doc, "button"), keyboardOpener = new FocusNode(doc, "button");
    click(unrelated, () => undefined);
    keyboardOpener.focus(); openStep(); commitOpen(); closeStep("Escape");
    expect(doc.activeElement).toBe(keyboardOpener.dom);
    expect(unrelated.focus).not.toHaveBeenCalled();
  });

  it("retains the focused fallback for direct-route openings after a completed click", () => {
    const unrelated = new FocusNode(doc, "button"), link = new FocusNode(doc, "a");
    click(unrelated, () => undefined);
    link.focus(); route = { ...initial, nodeId: "step" }; commitOpen(); closeStep("Back");
    expect(doc.activeElement).toBe(link.dom);
    expect(unrelated.focus).not.toHaveBeenCalled();
  });

  it("returns to the heading if the unfocused clicked opener is removed", () => {
    const button = new FocusNode(doc, "button");
    click(button, openStep); commitOpen(); button.isConnected = false; closeStep("Escape");
    expect(doc.activeElement).toBe(heading.dom);
  });

  it("keeps the original clicked opener when another step is selected during inspection", () => {
    const opener = new FocusNode(doc, "button"), another = new FocusNode(doc, "button");
    click(opener, openStep); commitOpen();
    click(another, () => propsOf<StoryColumnProps>(tree, StoryColumn).onSelectNode("run", "other", { step: undefined }));
    host.render(); closeStep("Back");
    expect(doc.activeElement).toBe(opener.dom);
    expect(another.focus).not.toHaveBeenCalled();
  });
});
