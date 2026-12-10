// Node-only DOM stand-in, following shortcuts-focus.test.ts and useModalFocus.test.ts.
// These assertions exercise activeElement and real tabStops/tabTarget, not copy or a mocked Tab algorithm.
import { createElement, Fragment, useLayoutEffect, useRef, useState, type RefCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createPortal, flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { tabStops, tabTarget } from "./useModalFocus.js";
import { createFocusCustody, useFocusCustody, type FocusCustody, type FocusDestinationChain, type FocusTabOrder } from "./focus-custody.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

type FocusObservation = { target: ElementNode; relatedTarget: ElementNode | null };
class DocumentNode {
  listeners = new Map<string, Set<(event: FocusObservation) => void>>();
  body = new ElementNode(this, "body");
  activeElement: ElementNode = this.body;
  // Minimal DOM host for real ReactDOM ref/layout ordering below; geometry/focus are still stand-ins.
  readonly nodeType = 9;
  get documentElement() { return this.body; }
  createElement(tag: string) { return new ElementNode(this, tag); }
  createElementNS(_namespace: string, tag: string) { return this.createElement(tag); }
  defaultView = {
    document: this, HTMLElement: ElementNode, HTMLIFrameElement: class {},
    getSelection: () => null,
    getComputedStyle: (node: ElementNode) => ({ display: node.display, visibility: node.visibility, contentVisibility: node.contentVisibility })
  };
  constructor() { this.body.connected = true; }
  get dom() { return this as unknown as Document; }
  addEventListener(type: string, listener: (event: FocusObservation) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: FocusObservation) => void) { this.listeners.get(type)?.delete(listener); }
  emit(type: string, target: ElementNode, relatedTarget: ElementNode | null) {
    for (const listener of this.listeners.get(type) ?? []) listener({ target, relatedTarget });
  }
  move(target: ElementNode) {
    const previous = this.activeElement;
    if (target === previous) return;
    this.emit("focusout", previous, target);
    this.activeElement = target;
    this.emit("focusin", target, previous);
  }
  blur() {
    const previous = this.activeElement;
    this.activeElement = this.body;
    this.emit("focusout", previous, null);
  }
}
class ElementNode {
  parentElement: ElementNode | null = null;
  children: ElementNode[] = [];
  attributes = new Map<string, string>();
  connected = false;
  display = "block"; visibility = "visible"; contentVisibility = "visible";
  disabled = false; type = ""; name = ""; checked = false;
  focusCalls: Array<FocusOptions | undefined> = [];
  scrollCalls = 0;
  constructor(readonly ownerDocument: DocumentNode, readonly tag: string) {}
  get dom() { return this as unknown as HTMLElement; }
  readonly nodeType = 1;
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  get nodeName() { return this.tagName; }
  get parentNode() { return this.parentElement; }
  get firstChild() { return this.children[0] ?? null; }
  get lastChild() { return this.children[this.children.length - 1] ?? null; }
  get textContent() { return ""; }
  set textContent(_value: string) { for (const child of [...this.children]) child.remove(); }
  addEventListener() { /* React delegated events are not dispatched by these lifecycle tests. */ }
  removeEventListener() { /* Custody listens on the document, whose events are implemented above. */ }
  contains(node: ElementNode | null): boolean { return node !== null && (node === this || this.children.some((child) => child.contains(node))); }
  appendChild(node: ElementNode) { node.remove(false); this.append(node); return node; }
  removeChild(node: ElementNode) { node.remove(); return node; }
  insertBefore(node: ElementNode, before: ElementNode | null) {
    if (before === null) return this.appendChild(node);
    node.remove(false); const at = this.children.indexOf(before);
    this.children.splice(at, 0, node); node.parentElement = this; return node;
  }
  get tagName() { return this.tag.toUpperCase(); }
  get isConnected(): boolean { return this.parentElement?.isConnected ?? this.connected; }
  get tabIndex() { return Number(this.attributes.get("tabindex") ?? (this.tag === "button" ? "0" : "-1")); }
  set tabIndex(value: number) { this.attributes.set("tabindex", String(value)); }
  append(...nodes: ElementNode[]) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
  remove(dropFocus = true) {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((node) => node !== this);
    this.parentElement = null; this.connected = false;
    // Native removal normally resets activeElement without a focusin/focusout event.
    if (dropFocus && this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  matches(selector: string) { return selector === ":disabled" && this.disabled; }
  closest(selector: string): ElementNode | null {
    for (let node: ElementNode | null = this; node !== null; node = node.parentElement) {
      if ((selector.includes("[hidden]") && node.attributes.has("hidden")) || (selector.includes("[inert]") && node.attributes.has("inert")) || (selector.includes("fieldset:disabled") && node.tag === "fieldset" && node.disabled)) return node;
    }
    return null;
  }
  getClientRects() {
    for (let node: ElementNode | null = this; node !== null; node = node.parentElement) {
      if (!node.isConnected || node.display === "none" || node.attributes.has("hidden")) return [];
    }
    return [{}];
  }
  querySelectorAll() {
    const all: ElementNode[] = [];
    const visit = (node: ElementNode) => { for (const child of node.children) { if (child.tag === "button" || child.tabIndex >= 0) all.push(child); visit(child); } };
    visit(this); return all;
  }
  focus(options?: FocusOptions) {
    this.focusCalls.push(options);
    if (!this.isConnected || this.closest("[hidden], [inert]") || this.disabled || this.getClientRects().length === 0 || this.visibility !== "visible") return;
    if (this.tag !== "button" && this.tag !== "body" && !this.attributes.has("tabindex")) return;
    this.ownerDocument.move(this);
  }
  scrollIntoView() { this.scrollCalls += 1; }
}
let doc: DocumentNode, surface: ElementNode, retry: ElementNode, landmark: ElementNode, other: ElementNode;
let custody: FocusCustody;
let chain: FocusDestinationChain;
let ref: (node: HTMLElement | null) => void;
let host: ActionHost | undefined;
let root: Root | undefined;
function element(tag = "div") { return new ElementNode(doc, tag); }
function focusRetry() { retry.focus(); }
function detach(dropFocus = true) { ref(null); retry.remove(dropFocus); }
function flush() { custody.flush(chain); }
beforeEach(() => {
  doc = new DocumentNode(); vi.stubGlobal("document", doc);
  surface = element("section"); surface.tabIndex = -1;
  retry = element("button"); other = element("button");
  landmark = element("main"); landmark.tabIndex = -1;
  doc.body.append(surface, landmark); surface.append(retry, other);
  chain = { container: { element: surface.dom }, landmarks: [{ element: landmark.dom }] };
  custody = createFocusCustody(doc.dom); ref = custody.control("retry"); ref(retry.dom);
});
afterEach(() => { if (root !== undefined) flushSync(() => root!.unmount()); root = undefined; host?.unmount(); host = undefined; custody.disconnect(); vi.unstubAllGlobals(); });

describe("focus custody", () => {
  it("FC01", () => {
    expect(custody.control("retry") === ref, "stable registration ref").toBe(true);
    focusRetry(); detach(false); flush();
    expect(doc.activeElement === surface, "removed active control hands off to named surface").toBe(true);
    expect(surface.focusCalls.length === 1 && surface.focusCalls[0]?.preventScroll === true, "focus suppresses scroll").toBe(true);
  });

  it("FC02", () => {
    focusRetry(); detach();
    expect(doc.activeElement === doc.body, "removal dropped focus to body").toBe(true);
    flush();
    expect(doc.activeElement === surface, "body immediately after removal retains local custody").toBe(true);
  });

  it("FC03", () => {
    focusRetry(); retry.remove(); ref(null); flush();
    expect(doc.activeElement === surface, "synchronous post-removal ref can use recorded focus").toBe(true);
  });

  it.each(["inside", "outside", "body", "blur"] as const)("FC04-%s", (movement) => {
    focusRetry();
    if (movement === "inside") other.focus();
    if (movement === "outside") landmark.focus();
    if (movement === "body") doc.body.focus();
    if (movement === "blur") doc.blur();
    const before = doc.activeElement; detach(); flush();
    expect(doc.activeElement === before && surface.focusCalls.length === 0, "intervening user movement defeats custody").toBe(true);
  });

  it("FC05", () => {
    focusRetry(); detach(); other.focus(); doc.blur(); flush();
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "return to body does not resurrect removed control custody").toBe(true);
  });

  it("FC06", () => {
    // An unobserved activeElement assignment is not evidence that this surface owned focus.
    doc.activeElement = retry; detach(); flush();
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "both last-observed and active-element predicates required").toBe(true);
  });

  it.each(["hidden", "inert", "display", "visibility", "contentVisibility", "ancestor", "detached"] as const)("FC07-%s", (reason) => {
    focusRetry(); detach();
    if (reason === "hidden" || reason === "inert") surface.setAttribute(reason, "");
    if (reason === "display") surface.display = "none";
    if (reason === "visibility") surface.visibility = "hidden";
    if (reason === "contentVisibility") surface.contentVisibility = "hidden";
    if (reason === "ancestor") { const wrapper = element(); doc.body.append(wrapper); wrapper.append(surface); wrapper.setAttribute("inert", ""); }
    if (reason === "detached") surface.remove();
    flush();
    expect(doc.activeElement === landmark && surface.focusCalls.length === 0, "ineligible surface skipped to visible landmark").toBe(true);
    expect(landmark.focusCalls[0]?.preventScroll === true, "fallback also prevents scroll").toBe(true);
  });

  it("FC08", () => {
    const far = element("main"); far.tabIndex = -1; doc.body.append(far);
    chain = { container: { element: surface.dom }, landmarks: [{ element: landmark.dom }, { element: far.dom }] };
    focusRetry(); detach(); surface.setAttribute("hidden", ""); landmark.setAttribute("inert", ""); flush();
    expect(doc.activeElement === far && landmark.focusCalls.length === 0, "nearest eligible supplied landmark wins").toBe(true);
  });

  it("FC09", () => {
    focusRetry(); detach(); surface.setAttribute("hidden", ""); landmark.setAttribute("inert", ""); flush();
    expect(doc.activeElement === doc.body && surface.focusCalls.length + landmark.focusCalls.length === 0, "no hidden or inert focus attempt").toBe(true);
    surface.removeAttribute("hidden"); flush();
    expect(doc.activeElement === doc.body, "no delayed autofocus after a failed handoff").toBe(true);
  });

  it("FC10", () => {
    focusRetry(); flush();
    expect(doc.activeElement === retry && surface.focusCalls.length === 0, "completion without removing control never moves focus").toBe(true);
    other.focus(); detach(); flush();
    expect(doc.activeElement === other && surface.focusCalls.length === 0, "unfocused removed control never moves focus").toBe(true);
  });

  it("FC11", () => {
    const refOther = custody.control("second"); refOther(other.dom);
    focusRetry(); other.focus(); ref(null); retry.remove(); flush();
    expect(doc.activeElement === other && surface.focusCalls.length === 0, "custody is per control, not any descendant").toBe(true);
    refOther(null); other.remove(); flush();
    expect(doc.activeElement === surface, "second control retains its own custody").toBe(true);
  });

  it("FC12", () => {
    focusRetry(); ref(null); ref(retry.dom); flush();
    expect(doc.activeElement === retry && surface.focusCalls.length === 0, "ref reattachment without removal is not a handoff").toBe(true);
  });

  it("FC13", () => {
    focusRetry(); detach(); custody.disconnect(); flush();
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "teardown discards pending handoff").toBe(true);
    expect([...doc.listeners.values()].every((listeners) => listeners.size === 0), "document listeners released").toBe(true);
  });

  it("FC14", () => {
    const close = element("button"), dialog = element("section"), confirm = element("button");
    doc.body.append(dialog); dialog.append(close, surface, confirm);
    let registrations = 0, releases = 0;
    const tabOrder: FocusTabOrder = {
      registerStop(node) {
        const before = node.getAttribute("tabindex"); node.setAttribute("tabindex", "0"); registrations += 1;
        return () => { releases += 1; if (before === null) node.removeAttribute("tabindex"); else node.setAttribute("tabindex", before); };
      }
    };
    chain = { container: { element: surface.dom, tabOrder }, landmarks: [] };
    focusRetry(); detach(); flush();
    const stops = tabStops(dialog.dom);
    expect(registrations === 1 && stops.includes(surface.dom), "destination registered in actual modal stop discovery").toBe(true);
    expect(tabTarget(stops, surface.dom, false) === other.dom && tabTarget(stops, surface.dom, true) === close.dom, "custom Tab starts at registered destination, not first unrelated control").toBe(true);
    tabTarget(stops, surface.dom, false)?.focus({ preventScroll: true });
    expect(doc.activeElement === other, "forward Tab reaches the next real stop").toBe(true);
    custody.disconnect();
    expect(releases === 1 && surface.tabIndex === -1, "stop registration cleaned up").toBe(true);
  });

  it("FC15", () => {
    chain = { container: { element: surface.dom, tabOrder: { registerStop: () => undefined } }, landmarks: [{ element: landmark.dom }] };
    focusRetry(); detach(); flush();
    expect(surface.focusCalls.length === 0 && doc.activeElement === landmark, "custom handler refusal never focuses an unregistered destination").toBe(true);
  });

  it("FC16", () => {
    focusRetry(); detach(); flush();
    expect(surface.scrollCalls + landmark.scrollCalls + retry.scrollCalls === 0 && surface.focusCalls.every((call) => call?.preventScroll === true), "handoff has no scrolling operation").toBe(true);
  });

  it("FC17", async () => {
    custody.disconnect();
    function Witness() { custody = useFocusCustody(chain, doc.dom); return null; }
    host = new ActionHost(() => createElement(Witness));
    ref = custody.control("retry"); ref(retry.dom); focusRetry(); detach();
    // Hidden attributes can be committed after ref detach. The hook resolves destinations in layout, not in the ref.
    surface.setAttribute("hidden", ""); host.render(); await Promise.resolve();
    expect(doc.activeElement === landmark && surface.focusCalls.length === 0, "post-commit chain avoids soon-hidden workspace").toBe(true);
  });

  it("FC18", () => {
    surface.removeAttribute("tabindex"); focusRetry(); detach(); flush();
    expect(doc.activeElement === landmark, "failed focus falls through to next eligible destination").toBe(true);
  });

  it("FC19", () => {
    const foreign = new DocumentNode(), foreignTarget = new ElementNode(foreign, "section"); foreignTarget.tabIndex = -1; foreign.body.append(foreignTarget);
    chain = { container: { element: foreignTarget.dom }, landmarks: [{ element: landmark.dom }] };
    focusRetry(); detach(); flush();
    expect(foreignTarget.focusCalls.length === 0 && doc.activeElement === landmark, "handoff cannot leave its document").toBe(true);
  });
});

// Real ReactDOM scheduling, child-local updates, host ref detach/attach and layout traversal.
// No jsdom/new dependency or browser is required. Native layout/focus/paint still need browser qualification.
function mountDOM(view: ReturnType<typeof createElement>) {
  custody.disconnect();
  vi.stubGlobal("window", doc.defaultView);
  const container = element(); doc.body.append(container);
  root = createRoot(container.dom);
  flushSync(() => root!.render(view));
}

describe("post-commit custody", () => {
  it("FC20", async () => {
    let parentRenders = 0, childRenders = 0;
    let remove!: () => void, bump!: () => void;
    let destination: HTMLElement | null = null;
    function Child({ control }: { control: RefCallback<HTMLElement> }) {
      const [shown, setShown] = useState(true); childRenders += 1;
      remove = () => setShown(false);
      return shown ? createElement("button", { ref: control }) : null;
    }
    function Parent() {
      const container = useRef<HTMLElement>(null); const [, setTick] = useState(0);
      parentRenders += 1; bump = () => setTick((n) => n + 1);
      custody = useFocusCustody({ container: { get element() { return container.current; } }, landmarks: [] }, doc.dom);
      useLayoutEffect(() => { destination = container.current; });
      return createElement("section", { ref: container, tabIndex: -1 }, createElement(Child, { control: custody.control("retry") }));
    }
    mountDOM(createElement(Parent)); await Promise.resolve();
    const section = destination as unknown as ElementNode; const button = section.children[0]!;
    button.focus(); flushSync(remove);
    expect(parentRenders === 1 && childRenders === 2 && doc.activeElement === doc.body, "only the child rendered and removal dropped focus").toBe(true);
    await Promise.resolve();
    expect(doc.activeElement === section && section.focusCalls.length === 1 && section.focusCalls[0]?.preventScroll === true && parentRenders === 1, "detach guarantees a flush without a parent render").toBe(true);
    doc.move(doc.body); flushSync(bump); await Promise.resolve();
    expect(doc.activeElement === doc.body && section.focusCalls.length === 1, "later parent render has no obsolete custody").toBe(true);
  });

  it("FC21", async () => {
    let remove!: () => void, reveal!: () => void;
    let destination: HTMLElement | null = null;
    function Child({ control }: { control: RefCallback<HTMLElement> }) {
      const [shown, setShown] = useState(true); remove = () => setShown(false);
      return shown ? createElement("button", { ref: control }) : null;
    }
    function Parent() {
      const container = useRef<HTMLElement>(null); const [visible, setVisible] = useState(false);
      reveal = () => setVisible(true);
      // The button stays visible in a separate branch; there is deliberately no eligible destination yet.
      custody = useFocusCustody({ container: { get element() { return container.current; } }, landmarks: [] }, doc.dom);
      useLayoutEffect(() => { destination = container.current; });
      return createElement(Fragment, null, createElement(Child, { control: custody.control("retry") }), createElement("section", { ref: container, hidden: !visible, tabIndex: -1 }));
    }
    mountDOM(createElement(Parent)); await Promise.resolve();
    const section = destination as unknown as ElementNode;
    const button = section.parentElement!.children[0]!; button.focus(); flushSync(remove); await Promise.resolve();
    expect(doc.activeElement === doc.body && section.focusCalls.length === 0, "unresolved child removal expires at its first checkpoint").toBe(true);
    flushSync(reveal); await Promise.resolve();
    expect(doc.activeElement === doc.body && section.focusCalls.length === 0, "later eligible destination cannot consume expired removal even without user movement").toBe(true);
  });

  it.each(["sibling", "portal"] as const)("FC22-%s", async (topology) => {
    let goAway!: () => void, sawUnattached = false, prematureResolutions = 0;
    let local: HTMLElement | null = null, away: HTMLElement | null = null;
    const awayRef = { current: null as HTMLElement | null };
    function Surface({ hidden }: { hidden: boolean }) {
      const container = useRef<HTMLElement>(null);
      custody = useFocusCustody({
        container: { get element() { return container.current; } },
        landmarks: [{ get element() { if (hidden && awayRef.current === null) prematureResolutions += 1; return awayRef.current; } }]
      }, doc.dom);
      useLayoutEffect(() => { local = container.current; if (hidden) sawUnattached = awayRef.current === null; });
      return createElement("section", { ref: container, tabIndex: -1, hidden }, hidden ? null : createElement("button", { ref: custody.control("retry") }));
    }
    function App() {
      const [hidden, setHidden] = useState(false); goAway = () => setHidden(true);
      const landmarkNode = hidden ? createElement("main", { ref: (node: HTMLElement | null) => { awayRef.current = node; away = node; }, tabIndex: -1 }) : null;
      return createElement(Fragment, null, createElement(Surface, { hidden }), topology === "portal" ? createPortal(landmarkNode, doc.body.dom) : landmarkNode);
    }
    mountDOM(createElement(App)); await Promise.resolve();
    const section = local as unknown as ElementNode; section.children[0]!.focus();
    flushSync(goAway);
    expect(sawUnattached && prematureResolutions === 0 && away !== null, "destination was unattached at local layout but not resolved before all refs attached").toBe(true);
    await Promise.resolve();
    const landmarkNode = away as unknown as ElementNode;
    expect(doc.activeElement === landmarkNode && section.focusCalls.length === 0 && landmarkNode.focusCalls[0]?.preventScroll === true, "same-commit late landmark wins over hidden local container").toBe(true);
  });

  it("FC23", async () => {
    custody.commit(chain); focusRetry(); detach();
    other.focus(); doc.blur(); await Promise.resolve();
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "user movement before checkpoint cancels even when focus returns to body").toBe(true);
    custody.commit(chain); await Promise.resolve();
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "movement-canceled handoff cannot revive").toBe(true);
  });

  it("FC24", async () => {
    custody.commit(chain); focusRetry(); detach(); custody.disconnect();
    custody.connect(); custody.commit(chain); await Promise.resolve();
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "disconnect invalidates queued checkpoint even across reconnect").toBe(true);
  });

  it("FC25", async () => {
    // Imperative callers that forget to commit a destination still get bounded expiry, never a retained autofocus.
    focusRetry(); detach(); await Promise.resolve(); custody.flush(chain);
    expect(doc.activeElement === doc.body && surface.focusCalls.length === 0, "absence of a committed chain discards the removal at checkpoint").toBe(true);
  });

  it("FC26", async () => {
    custody.commit(chain); focusRetry(); ref(null); ref(retry.dom); await Promise.resolve();
    expect(doc.activeElement === retry && surface.focusCalls.length === 0, "same-commit host reattachment cancels scheduled custody").toBe(true);
  });
});
