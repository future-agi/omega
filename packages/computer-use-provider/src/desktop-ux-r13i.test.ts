import { spawn } from "node:child_process";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * Desktop UX round 13i: what the page says while a change of control is on its way to the bridge, and where the focus goes after it.
 * Hand back (the button or Ctrl+Alt+Shift+H) stops the person's input at once and says "Handing back…" in the bar and on the disabled Hand
 * back, while the bar and the desktop frame still show the person in control; the bar says the agent is in control only once the bridge took
 * the hand-back. When every try fails the person is plainly in control again, with Hand back focused and a failure hint that stays; a second
 * failure in a row adds a way out. A taken hand-back shows the agent in control with Take over focused, without a focus ring, on both paths.
 * While Take over's report is on its way the bar says the agent will pause, and a Take over not taken puts the agent sentence back.
 * The served /app.js runs here against a fake document (with MutationObservers, a classList, disabled buttons and the focus), a fake noVNC
 * RFB and a scripted `fetch`, on vitest's fake timers, so the waits between the tries are exact. The window has no matchMedia.
 */
const AGENT_TEXT = "The agent is in control. Select Take over to use the desktop.";
const YOU_TEXT = "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.";
const HANDING_BACK_TEXT = "Handing back…";
// What the bar says meanwhile: like Taking over…, it says what happens next.
const HANDING_BACK_STATUS = "Handing back… the agent will continue.";
const HAND_BACK_RETRYING_TEXT = "Hand back did not reach the desktop; trying again. Closing this tab also hands the desktop back to the agent.";
const TAKING_OVER_TEXT = "Taking over…";
const TAKING_OVER_STATUS_TEXT = "Taking over… the agent will pause.";
const PAUSED_TEXT = "The agent is paused. Select Hand back to let it continue.";
const CONTINUING_TEXT = "The agent is continuing.";
const HAND_BACK_FAILED_TEXT = "Hand back did not reach the desktop. Select Hand back to try again.";
const TAKE_OVER_FAILED_TEXT = "Take over did not reach the desktop. Select Take over to try again.";
const FALLBACK_TEXT = "If it keeps failing, close this tab and open the desktop viewer again from your app.";
const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

let SERVED_SCRIPT = "";
let scriptViewer: BrowserViewer | undefined;
beforeAll(async () => {
  scriptViewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  await get(scriptViewer.url);
  SERVED_SCRIPT = (await get(`http://127.0.0.1:${scriptViewer.port}/app.js`)).body;
});
afterAll(async () => { await scriptViewer?.close(); });
afterEach(() => { vi.useRealTimers(); });

interface Listener { readonly type: string; readonly fn: (event: FakeEvent) => void; readonly capture: boolean }
interface FakeEvent {
  readonly type: string;
  target?: FakeNode;
  stopped: boolean;
  defaultPrevented: boolean;
  readonly bubbles?: boolean;
  stopPropagation(): void;
  preventDefault(): void;
  readonly [key: string]: unknown;
}
interface Record_ { readonly type: "attributes" | "childList" | "characterData"; readonly target: FakeNode; readonly attributeName?: string }
interface ObserveOptions { readonly attributes?: boolean; readonly attributeFilter?: readonly string[]; readonly childList?: boolean; readonly characterData?: boolean; readonly subtree?: boolean }
interface FakeObserver { readonly callback: (records: Record_[], observer: unknown) => void; readonly targets: Array<{ node: FakeNode; options: ObserveOptions }>; queue: Record_[] }

function makeEvent(type: string, init: Record<string, unknown> = {}): FakeEvent {
  return {
    ...init,
    type,
    stopped: false,
    defaultPrevented: false,
    stopPropagation() { this.stopped = true; },
    preventDefault() { this.defaultPrevented = true; }
  } as FakeEvent;
}

class FakeClassList {
  readonly names = new Set<string>();
  add(...names: string[]): void { for (const name of names) this.names.add(name); }
  remove(...names: string[]): void { for (const name of names) this.names.delete(name); }
  contains(name: string): boolean { return this.names.has(name); }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name); else this.names.delete(name);
    return on;
  }
}

class FakeNode {
  readonly listeners: Listener[] = [];
  readonly dataset: Record<string, string>;
  readonly children: FakeNode[] = [];
  readonly classList = new FakeClassList();
  parent: FakeNode | undefined;
  private shownHidden = false;
  private shownDisabled = false;
  private text = "";
  constructor(readonly name: string, private readonly page: FakePage) {
    const node = this;
    const kebab = (key: string) => `data-${key.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`;
    // Each dataset write and delete is an attribute change, as in a browser.
    this.dataset = new Proxy<Record<string, string>>({}, {
      set(target, key, value) { target[key as string] = String(value); page.mutate({ type: "attributes", target: node, attributeName: kebab(key as string) }); return true; },
      deleteProperty(target, key) {
        const had = Object.hasOwn(target, key);
        delete target[key as string];
        if (had) page.mutate({ type: "attributes", target: node, attributeName: kebab(key as string) });
        return true;
      }
    });
  }
  get hidden(): boolean { return this.shownHidden; }
  set hidden(value: boolean) {
    const was = this.shownHidden;
    this.shownHidden = Boolean(value);
    if (this.shownHidden || was) this.page.mutate({ type: "attributes", target: this, attributeName: "hidden" });
  }
  // A focused button that is disabled loses the focus to the body, as in a browser.
  get disabled(): boolean { return this.shownDisabled; }
  set disabled(value: boolean) {
    this.shownDisabled = Boolean(value);
    if (this.shownDisabled && this.page.active === this) this.page.active = this.page.body;
  }
  get textContent(): string { return this.text; }
  set textContent(value: string) {
    const was = this.text;
    this.text = String(value);
    // Every sentence the bar was given, in order, with who the body said held the desktop at that moment.
    if (this.name === "status-text") this.page.statusSets.push(this.text);
    if (was !== "" || this.text !== "") this.page.mutate({ type: "childList", target: this });
  }
  addEventListener(type: string, fn: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    this.listeners.push({ type, fn, capture: options === true || (typeof options === "object" && options.capture === true) });
  }
  appendChild(child: FakeNode): void { child.parent = this; this.children.push(child); }
  remove(): void { /* the spinner and the meta tags */ }
  focus(options?: unknown): void {
    this.page.log.push(`focus:${this.name}`);
    this.page.focusCalls.push({ name: this.name, options });
    // A disabled button does not take the focus, as in a browser.
    if (!this.shownDisabled) this.page.active = this;
  }
  blur(): void { this.page.log.push(`blur:${this.name}`); if (this.page.active === this) this.page.active = this.page.body; }
  dispatchEvent(event: FakeEvent): boolean {
    this.page.log.push(`dispatch:${this.name}:${event.type}`);
    this.page.fire(this, event);
    return !event.defaultPrevented;
  }
}

/** What the scripted `fetch` answers for one report: taken (`ok`), refused (`refused`, a non-2xx answer) or a network failure (`network`). */
type Answer = "ok" | "refused" | "network";

interface FakeRfbShape { viewOnly: boolean; focusOnClick: boolean; scaleViewport: boolean; emit(type: string): void }

/** A page with a fake document, a fake noVNC RFB, fake MutationObservers and a `fetch` that answers each report as `answer` says. */
class FakePage {
  readonly log: string[] = [];
  /** The bodies of the control reports the page sent, in order. */
  readonly reports: string[] = [];
  /** Every text the page put in the bar's status sentence, in order. */
  readonly statusSets: string[] = [];
  /** Every focus() call, with the options it was given. */
  readonly focusCalls: Array<{ name: string; options: unknown }> = [];
  answer: (body: string) => Answer | Promise<Answer> = () => "ok";
  readonly window: FakeNode;
  readonly document: FakeNode;
  readonly body: FakeNode;
  readonly nodes = new Map<string, FakeNode>();
  readonly observers: FakeObserver[] = [];
  canvas!: FakeNode;
  rfb!: FakeRfbShape;
  active: FakeNode;
  private ready = false;

  constructor(served: string) {
    this.window = new FakeNode("window", this);
    this.document = new FakeNode("document", this);
    this.body = new FakeNode("body", this);
    this.document.appendChild(this.body);
    this.active = this.body;
    const tree: Array<[string, string]> = [
      ["status", "body"], ["spinner", "status"], ["status-text", "status"], ["control-note", "status"],
      ["take-over", "body"], ["hand-back", "body"], ["hints", "body"], ["hint", "hints"], ["hint-fallback", "hints"], ["screen", "body"]
    ];
    for (const [id, parent] of tree) {
      const node = new FakeNode(id, this);
      this.nodes.set(id, node);
      (parent === "body" ? this.body : this.nodes.get(parent)!).appendChild(node);
    }
    this.nodes.get("take-over")!.textContent = "Take over";
    this.nodes.get("hand-back")!.textContent = "Hand back";
    this.nodes.get("status-text")!.textContent = "Connecting to the desktop…";
    this.statusSets.length = 0;
    this.body.dataset.state = "connecting";
    for (const id of ["control-note", "take-over", "hand-back", "hint", "hint-fallback"]) this.nodes.get(id)!.hidden = true;
    this.ready = true;
    const page = this;
    class FakeRfb {
      readonly listeners: Listener[] = [];
      private view = false;
      scaleViewport = true;
      clipViewport = true;
      resizeSession = true;
      background = "";
      focusOnClick = true;
      constructor(target: FakeNode) {
        page.rfb = this;
        page.canvas = new FakeNode("canvas", page);
        target.appendChild(page.canvas);
      }
      get viewOnly(): boolean { return this.view; }
      set viewOnly(value: boolean) { page.log.push(`viewOnly=${String(value)}`); this.view = value; }
      addEventListener(type: string, fn: (event: FakeEvent) => void): void { this.listeners.push({ type, fn, capture: false }); }
      emit(type: string): void { for (const entry of this.listeners) if (entry.type === type) entry.fn(makeEvent(type)); }
      focus(): void { page.log.push("focus:rfb"); page.active = page.canvas; }
      blur(): void { page.log.push("blur:rfb"); if (page.active === page.canvas) page.active = page.body; }
      sendCredentials(): void { /* not used */ }
    }
    class MutationObserver {
      private readonly entry: FakeObserver;
      constructor(callback: (records: Record_[], observer: unknown) => void) {
        this.entry = { callback, targets: [], queue: [] };
        page.observers.push(this.entry);
      }
      observe(node: FakeNode, options: ObserveOptions): void { this.entry.targets.push({ node, options }); }
      disconnect(): void { this.entry.targets.length = 0; this.entry.queue = []; }
      takeRecords(): Record_[] { const taken = this.entry.queue; this.entry.queue = []; return taken; }
    }
    const document = Object.assign(this.document, {
      body: this.body,
      querySelector: (selector: string) => {
        if (selector.startsWith('meta[name="')) return { content: "value" };
        if (selector === "#screen canvas") return this.canvas ?? null;
        return null;
      },
      querySelectorAll: () => [],
      getElementById: (id: string) => this.nodes.get(id) ?? null
    });
    Object.defineProperty(document, "activeElement", { get: () => this.active });
    class Event { constructor(readonly type: string) { return makeEvent(type); } }
    class MouseEvent { constructor(type: string, init: Record<string, unknown> = {}) { return makeEvent(type, init); } }
    const context = vm.createContext({
      document, window: this.window, Event, MouseEvent, FakeRfb, MutationObserver,
      history: { replaceState: () => undefined },
      fetch: (url: string, init: { readonly body: string; readonly signal?: AbortSignal }) => {
        if (url !== "/control") return Promise.reject(new Error(`unexpected fetch of ${url}`));
        page.reports.push(init.body);
        const answer = page.answer(init.body);
        const reply = (given: Answer) => (given === "network" ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve({ ok: given === "ok", status: given === "ok" ? 204 : 404 }));
        // A held answer comes when the test releases it: a report still in flight.
        return typeof answer === "string" ? reply(answer) : answer.then(reply);
      },
      location: { host: "127.0.0.1:1" },
      // Looked up at each call, so the page's waits run on the test's fake timers.
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) => clearTimeout(id),
      AbortController
    });
    if (!served.startsWith(IMPORT_LINE)) throw new Error("the page script no longer starts with the RFB import");
    vm.runInContext(`"use strict";\nconst RFB = FakeRfb;\n${served.slice(IMPORT_LINE.length)}`, context);
  }

  /** Queues a mutation record for every observer that watches it, and delivers each observer's queue in one microtask. */
  mutate(record: Record_): void {
    if (!this.ready) return;
    for (const observer of this.observers) {
      const watches = observer.targets.some(({ node, options }) => {
        let inScope = node === record.target;
        if (!inScope && options.subtree === true) for (let up = record.target.parent; up !== undefined; up = up.parent) if (up === node) inScope = true;
        if (!inScope) return false;
        if (record.type === "attributes") {
          const attributes = options.attributes ?? options.attributeFilter !== undefined;
          return attributes && (options.attributeFilter === undefined || options.attributeFilter.includes(record.attributeName!));
        }
        if (record.type === "childList") return options.childList === true;
        return options.characterData === true;
      });
      if (!watches) continue;
      observer.queue.push(record);
      if (observer.queue.length === 1) {
        void Promise.resolve().then(() => {
          const records = observer.queue;
          observer.queue = [];
          if (records.length > 0) observer.callback(records, observer);
        });
      }
    }
  }

  private path(target: FakeNode): FakeNode[] {
    const chain: FakeNode[] = [];
    for (let node: FakeNode | undefined = target; node !== undefined; node = node.parent) chain.unshift(node);
    return [this.window, ...chain];
  }

  fire(target: FakeNode, event: FakeEvent): void {
    event.target = target;
    const path = this.path(target);
    const run = (node: FakeNode, capture: boolean | undefined) => {
      for (const entry of [...node.listeners]) {
        if (event.stopped) return;
        if (entry.type !== event.type || (capture !== undefined && entry.capture !== capture)) continue;
        entry.fn(event);
      }
    };
    for (const node of path.slice(0, -1)) { run(node, true); if (event.stopped) return; }
    run(target, undefined);
    if (event.bubbles === false) return;
    for (const node of path.slice(0, -1).reverse()) { if (event.stopped) return; run(node, false); }
  }

  click(id: string): void { this.fire(this.nodes.get(id)!, makeEvent("click")); }
  chord(): void { this.fire(this.canvas, makeEvent("keydown", { ctrlKey: true, altKey: true, shiftKey: true, code: "KeyH" })); }
  /** Hands back by the button or by Ctrl+Alt+Shift+H. */
  handBack(how: "button" | "chord"): void { if (how === "chord") this.chord(); else this.click("hand-back"); }
  text(id: string): string { return this.nodes.get(id)!.textContent; }
  /** A button as the person sees it: shown or not, its label, whether it can be selected. */
  button(id: "take-over" | "hand-back"): { shown: boolean; label: string; disabled: boolean } {
    const node = this.nodes.get(id)!;
    return { shown: !node.hidden, label: node.textContent, disabled: node.disabled };
  }
  hint(): { hidden: boolean; text: string; error: boolean } {
    const node = this.nodes.get("hint")!;
    return { hidden: node.hidden, text: node.textContent, error: node.classList.contains("hint-error") };
  }
  fallback(): { hidden: boolean; text: string } {
    const node = this.nodes.get("hint-fallback")!;
    return { hidden: node.hidden, text: node.textContent };
  }
  note(): { hidden: boolean; text: string } {
    const node = this.nodes.get("control-note")!;
    return { hidden: node.hidden, text: node.textContent };
  }
}

/** Lets the page's promise chains and the MutationObserver deliveries run. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
}

/** Runs the fake clock `ms` forward, then lets everything that became due settle. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** The status sentences given since `from`, with a sentence given twice in a row counted once. */
function sentences(page: FakePage, from: number): string[] {
  return page.statusSets.slice(from).filter((text, index, all) => index === 0 || all[index - 1] !== text);
}

/** A connected page on fake timers with the agent in control. */
async function connectedPage(): Promise<FakePage> {
  const page = new FakePage(SERVED_SCRIPT);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  page.rfb.emit("connect");
  await settle();
  expect(page.body.dataset.control).toBe("agent");
  return page;
}

/** A connected page with the person in control after a Take over the bridge took. */
async function personInControl(): Promise<FakePage> {
  const page = await connectedPage();
  page.click("take-over");
  await settle();
  expect(page.body.dataset.control).toBe("you");
  expect(page.rfb.viewOnly).toBe(false);
  return page;
}

/**
 * Who the bar says holds the desktop, at one moment the person could see: the bar never says the agent is in control while the body (the
 * green bar and the green frame) says the person is.
 */
function expectNoAgentSentenceWhileYou(page: FakePage): void {
  if (page.body.dataset.control === "you") expect(page.text("status-text")).not.toBe(AGENT_TEXT);
}

describe("desktop UX round 13i item 1: Hand back says Handing back… until the bridge takes it, and a hand-back that fails leaves the person plainly in control", () => {
  for (const how of ["button", "chord"] as const) {
    it(`Hand back by the ${how} stops the person's input at once and shows Handing back… on the disabled Hand back and in the bar, with the person still in control`, async () => {
      const page = await personInControl();
      let release: (answer: Answer) => void = () => undefined;
      page.answer = (body) => (body === "agent" ? new Promise<Answer>((resolve) => { release = resolve; }) : "ok");
      const from = page.log.length;
      page.handBack(how);
      await settle();
      expect(page.reports).toEqual(["you", "agent"]);
      // The person's held keys are let go while input is still on, then input stops and noVNC lets go of the keyboard.
      const after = page.log.slice(from);
      expect(after).toContain("dispatch:window:blur");
      expect(after).toContain("viewOnly=true");
      expect(after.indexOf("dispatch:window:blur")).toBeLessThan(after.indexOf("viewOnly=true"));
      expect(after).toContain("blur:rfb");
      expect(page.rfb.viewOnly).toBe(true);
      expect(page.rfb.focusOnClick).toBe(false);
      // The bar and the frame still show the person in control: the bridge has not taken the hand-back yet.
      expect(page.body.dataset.control).toBe("you");
      expect(page.body.dataset.pending).toBe("hand-back");
      expect(page.text("status-text")).toBe(HANDING_BACK_STATUS);
      expect(page.button("hand-back")).toEqual({ shown: true, label: HANDING_BACK_TEXT, disabled: true });
      expect(page.button("take-over").shown).toBe(false);
      expect(page.hint().hidden).toBe(true);
      expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
      release("ok");
      await settle();
      expect(page.body.dataset.control).toBe("agent");
    });

    it(`by the ${how}, while every try fails the bar never says the agent is in control, and after the third the person is plainly in control with Hand back focused and a failure that stays`, async () => {
      const page = await personInControl();
      let tries = 0;
      // A refusal and network failures alike count as not taken.
      page.answer = (body) => (body === "agent" ? (tries++ === 0 ? "refused" : "network") : "ok");
      const from = page.statusSets.length;
      page.handBack(how);
      await settle();
      const during = { control: "you", pending: "hand-back", viewOnly: true, status: HAND_BACK_RETRYING_TEXT };
      const now = () => ({ control: page.body.dataset.control, pending: page.body.dataset.pending, viewOnly: page.rfb.viewOnly, status: page.text("status-text") });
      expect(now()).toEqual(during);
      expect(page.button("hand-back")).toEqual({ shown: true, label: HANDING_BACK_TEXT, disabled: true });
      expectNoAgentSentenceWhileYou(page);
      await advance(249);
      expect(page.reports).toEqual(["you", "agent"]);
      expect(now()).toEqual(during);
      expectNoAgentSentenceWhileYou(page);
      await advance(1);
      expect(page.reports).toEqual(["you", "agent", "agent"]);
      expect(now()).toEqual(during);
      expect(page.button("hand-back")).toEqual({ shown: true, label: HANDING_BACK_TEXT, disabled: true });
      expectNoAgentSentenceWhileYou(page);
      await advance(749);
      expect(now()).toEqual(during);
      expectNoAgentSentenceWhileYou(page);
      await advance(1);
      expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
      // Plainly in control again: input on, the bar's own sentence, Hand back ready and focused, Take over still hidden.
      expect("pending" in page.body.dataset).toBe(false);
      expect(page.body.dataset.control).toBe("you");
      expect(page.rfb.viewOnly).toBe(false);
      expect(page.rfb.focusOnClick).toBe(true);
      expect(page.text("status-text")).toBe(YOU_TEXT);
      expect(page.button("hand-back")).toEqual({ shown: true, label: "Hand back", disabled: false });
      expect(page.button("take-over").shown).toBe(false);
      expect(page.active.name).toBe("hand-back");
      expect(page.focusCalls.at(-1)?.name).toBe("hand-back");
      expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
      expect(page.fallback()).toEqual({ hidden: true, text: "" });
      // The agent never continued: the note still says it is paused.
      expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
      // The bar went from Handing back… straight back to the person's sentence: it never said the agent was in control.
      expect(page.statusSets.slice(from)).not.toContain(AGENT_TEXT);
      expect(sentences(page, from)).toEqual([HANDING_BACK_STATUS, HAND_BACK_RETRYING_TEXT, YOU_TEXT]);
      // The failure has no timer, and no report is sent on its own.
      await advance(30_000);
      expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
      expect(page.reports).toHaveLength(4);
      expect(page.body.dataset.control).toBe("you");
      expect(page.text("status-text")).toBe(YOU_TEXT);
    });

    it(`by the ${how}, a try taken after a failed one shows the agent in control with Take over focused without a focus ring, and the continuing note`, async () => {
      const page = await personInControl();
      let refusals = 1;
      page.answer = (body) => (body === "agent" && refusals-- > 0 ? "refused" : "ok");
      const from = page.statusSets.length;
      page.handBack(how);
      await settle();
      expect(page.text("status-text")).toBe(HAND_BACK_RETRYING_TEXT);
      expect(page.body.dataset.control).toBe("you");
      expectNoAgentSentenceWhileYou(page);
      const focusFrom = page.focusCalls.length;
      await advance(250);
      expect(page.reports).toEqual(["you", "agent", "agent"]);
      expect("pending" in page.body.dataset).toBe(false);
      expect(page.body.dataset.control).toBe("agent");
      expect(page.rfb.viewOnly).toBe(true);
      expect(page.text("status-text")).toBe(AGENT_TEXT);
      expect(page.button("take-over")).toEqual({ shown: true, label: "Take over", disabled: false });
      expect(page.button("hand-back")).toEqual({ shown: false, label: "Hand back", disabled: false });
      expect(page.active.name).toBe("take-over");
      const toTakeOver = page.focusCalls.slice(focusFrom).filter((call) => call.name === "take-over");
      expect(toTakeOver).toHaveLength(1);
      expect(toTakeOver[0]!.options).toEqual({ preventScroll: true, focusVisible: false });
      expect(page.hint().hidden).toBe(true);
      expect(sentences(page, from)).toEqual([HANDING_BACK_STATUS, HAND_BACK_RETRYING_TEXT, AGENT_TEXT]);
      expect(page.note()).toEqual({ hidden: false, text: CONTINUING_TEXT });
      await advance(2_900);
      expect(page.note()).toEqual({ hidden: false, text: CONTINUING_TEXT });
      await advance(100);
      expect(page.note()).toEqual({ hidden: true, text: "" });
      await advance(5_000);
      expect(page.reports).toHaveLength(3);
    });
  }

  it("a hand-back taken at the first try focuses Take over without a focus ring, by the button and by the chord alike", async () => {
    for (const how of ["button", "chord"] as const) {
      const page = await personInControl();
      const focusFrom = page.focusCalls.length;
      page.handBack(how);
      await settle();
      expect(page.body.dataset.control).toBe("agent");
      expect(page.active.name).toBe("take-over");
      expect(page.focusCalls.slice(focusFrom).filter((call) => call.name === "take-over").map((call) => call.options)).toEqual([{ preventScroll: true, focusVisible: false }]);
      vi.useRealTimers();
    }
  });

  it("a second failed hand-back in a row adds the way out under the failure, in the same error box", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.click("hand-back");
    await advance(1_000);
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
    // The person is in control again, so Hand back sends the report again with its own tries; its start hides the failure.
    page.click("hand-back");
    await settle();
    expect(page.hint().hidden).toBe(true);
    expect(page.text("status-text")).toBe(HAND_BACK_RETRYING_TEXT);
    await advance(1_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent", "agent", "agent"]);
    expect(page.body.dataset.control).toBe("you");
    expect(page.text("status-text")).toBe(YOU_TEXT);
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("while a hand-back is on its way, the chord, Hand back and Take over send nothing and change nothing", async () => {
    const page = await personInControl();
    let release: (answer: Answer) => void = () => undefined;
    page.answer = (body) => (body === "agent" ? new Promise<Answer>((resolve) => { release = resolve; }) : "ok");
    page.chord();
    await settle();
    expect(page.reports).toEqual(["you", "agent"]);
    const pending = () => ({
      control: page.body.dataset.control, pending: page.body.dataset.pending, viewOnly: page.rfb.viewOnly, status: page.text("status-text"),
      handBack: page.button("hand-back"), takeOver: page.button("take-over").shown
    });
    const before = pending();
    expect(before).toEqual({ control: "you", pending: "hand-back", viewOnly: true, status: HANDING_BACK_STATUS, handBack: { shown: true, label: HANDING_BACK_TEXT, disabled: true }, takeOver: false });
    page.chord();
    page.click("hand-back");
    page.click("take-over");
    page.chord();
    await settle();
    expect(page.reports).toEqual(["you", "agent"]);
    expect(pending()).toEqual(before);
    release("ok");
    await settle();
    expect(page.body.dataset.control).toBe("agent");
    // Nothing was queued behind it: no second hand-back and no Take over.
    await advance(10_000);
    expect(page.reports).toEqual(["you", "agent"]);
    expect(page.body.dataset.control).toBe("agent");
    expect(page.text("status-text")).toBe(AGENT_TEXT);
  });

  it("a disconnect while a hand-back is on its way shows only the closed sentence and clears the pending state", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.click("hand-back");
    await settle();
    expect(page.body.dataset.pending).toBe("hand-back");
    page.rfb.emit("disconnect");
    await advance(2_000);
    expect(page.reports).toEqual(["you", "agent"]);
    expect(page.body.dataset.state).toBe("closed");
    expect("pending" in page.body.dataset).toBe(false);
    expect(page.body.dataset.control).toBeUndefined();
    expect(page.button("take-over").shown).toBe(false);
    expect(page.button("hand-back").shown).toBe(false);
    expect(page.hint().hidden).toBe(true);
  });
});

describe("desktop UX round 13i item 2: while Take over is on its way the bar says the agent will pause", () => {
  it("the bar says Taking over… the agent will pause. while the disabled button says Taking over…, and once taken the person is in control", async () => {
    const page = await connectedPage();
    let release: (answer: Answer) => void = () => undefined;
    page.answer = (body) => (body === "you" ? new Promise<Answer>((resolve) => { release = resolve; }) : "ok");
    page.click("take-over");
    await settle();
    expect(page.reports).toEqual(["you"]);
    expect(page.body.dataset.pending).toBe("take-over");
    expect(page.body.dataset.control).toBe("agent");
    expect(page.text("status-text")).toBe(TAKING_OVER_STATUS_TEXT);
    expect(page.button("take-over")).toEqual({ shown: true, label: TAKING_OVER_TEXT, disabled: true });
    expect(page.rfb.viewOnly).toBe(true);
    release("ok");
    await settle();
    expect("pending" in page.body.dataset).toBe(false);
    expect(page.body.dataset.control).toBe("you");
    expect(page.text("status-text")).toBe(YOU_TEXT);
    expect(page.rfb.viewOnly).toBe(false);
    expect(page.button("take-over")).toEqual({ shown: false, label: "Take over", disabled: false });
    expect(page.button("hand-back")).toEqual({ shown: true, label: "Hand back", disabled: false });
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
  });

  for (const answer of ["refused", "network"] as const) {
    it(`a Take over not taken (${answer}) puts the agent sentence back in the bar and shows the failure`, async () => {
      const page = await connectedPage();
      let release: (given: Answer) => void = () => undefined;
      page.answer = (body) => (body === "you" ? new Promise<Answer>((resolve) => { release = resolve; }) : "ok");
      const from = page.statusSets.length;
      page.click("take-over");
      await settle();
      expect(page.text("status-text")).toBe(TAKING_OVER_STATUS_TEXT);
      release(answer);
      await settle();
      expect("pending" in page.body.dataset).toBe(false);
      expect(page.body.dataset.control).toBe("agent");
      expect(page.text("status-text")).toBe(AGENT_TEXT);
      expect(sentences(page, from)).toEqual([TAKING_OVER_STATUS_TEXT, AGENT_TEXT]);
      expect(page.button("take-over")).toEqual({ shown: true, label: "Take over", disabled: false });
      expect(page.rfb.viewOnly).toBe(true);
      expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
      expect(page.reports).toEqual(["you"]);
    });
  }
});
