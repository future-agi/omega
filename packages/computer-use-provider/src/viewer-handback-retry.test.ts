import { spawn } from "node:child_process";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * A Hand back whose report does not reach the bridge: the page tries it again a few times, with the person's input stopped and the person
 * still shown in control, then says so and gives the person the desktop back, with Hand back, which sends the report again. While the
 * hand-back is on its way, Take over, Hand back and the chord send nothing. The page script runs here against a fake noVNC RFB, a fake document and a scripted `fetch`, with fake timers,
 * so the waits between the tries are exact. The live half is in viewer-handback.docker.test.ts.
 */
const open: BrowserViewer[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedScript(): Promise<string> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(viewer);
  await get(viewer.url);
  return (await get(`http://127.0.0.1:${viewer.port}/app.js`)).body;
}

const HAND_BACK_FAILED = "Hand back did not reach the desktop. Select Hand back to try again.";
const TAKE_OVER_FAILED = "Take over did not reach the desktop. Select Take over to try again.";
const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

interface Listener { readonly type: string; readonly fn: (event: FakeEvent) => void; readonly capture: boolean }
interface FakeEvent { readonly type: string; target?: FakeNode; stopped: boolean; stopPropagation(): void; preventDefault(): void; readonly [key: string]: unknown }

function makeEvent(type: string, init: Record<string, unknown> = {}): FakeEvent {
  return { ...init, type, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() { /* nothing to prevent here */ } } as FakeEvent;
}

class FakeNode {
  readonly listeners: Listener[] = [];
  readonly dataset: Record<string, string> = {};
  hidden = false;
  textContent = "";
  constructor(readonly name: string, private readonly page: FakePage) {}
  addEventListener(type: string, fn: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    this.listeners.push({ type, fn, capture: options === true || (typeof options === "object" && options.capture === true) });
  }
  remove(): void { /* the spinner and the meta tags */ }
  focus(): void { this.page.focused = this.name; }
  blur(): void { if (this.page.focused === this.name) this.page.focused = undefined; }
  dispatchEvent(event: FakeEvent): boolean { this.page.fire(this, event); return true; }
}

/** What the scripted `fetch` answers for one report: taken (`ok`), refused (`refused`, a non-2xx answer) or a network failure (`network`). */
type Answer = "ok" | "refused" | "network";

/** A page with a fake document, a fake noVNC RFB and a `fetch` that answers each report as `answer` says. */
class FakePage {
  /** The bodies of the control reports the page sent, in order. */
  readonly reports: string[] = [];
  answer: (body: string) => Answer | Promise<Answer> = () => "ok";
  focused: string | undefined;
  readonly window = new FakeNode("window", this);
  readonly document = new FakeNode("document", this);
  readonly body = new FakeNode("body", this);
  readonly nodes = new Map<string, FakeNode>();
  readonly canvas = new FakeNode("canvas", this);
  rfb!: { viewOnly: boolean; emit(type: string): void };

  constructor(script: string) {
    for (const id of ["status", "spinner", "status-text", "control-note", "take-over", "hand-back", "hints", "hint", "hint-fallback", "screen"]) this.nodes.set(id, new FakeNode(id, this));
    this.body.dataset.state = "connecting";
    for (const id of ["control-note", "take-over", "hand-back", "hint", "hint-fallback"]) this.nodes.get(id)!.hidden = true;
    const page = this;
    class FakeRfb {
      readonly listeners: Listener[] = [];
      viewOnly = false;
      scaleViewport = true;
      clipViewport = true;
      resizeSession = true;
      background = "";
      focusOnClick = true;
      constructor() { page.rfb = this; }
      addEventListener(type: string, fn: (event: FakeEvent) => void): void { this.listeners.push({ type, fn, capture: false }); }
      emit(type: string): void { for (const entry of this.listeners) if (entry.type === type) entry.fn(makeEvent(type)); }
      focus(): void { page.focused = "rfb"; }
      blur(): void { if (page.focused === "rfb") page.focused = undefined; }
      sendCredentials(): void { /* not used */ }
    }
    const document = Object.assign(this.document, {
      body: this.body,
      querySelector: (selector: string) => {
        if (selector.startsWith('meta[name="')) return { content: "value" };
        if (selector === "#screen canvas") return this.canvas;
        return null;
      },
      querySelectorAll: () => [],
      getElementById: (id: string) => this.nodes.get(id) ?? null
    });
    class Event { constructor(readonly type: string) { return makeEvent(type); } }
    class MouseEvent { constructor(type: string, init: Record<string, unknown> = {}) { return makeEvent(type, init); } }
    // The page's bar note and error styling follow the body and the hint through MutationObservers; desktop-ux-r13f.test.ts runs them. Here
    // they are stubbed: this file is about the reports and the control the page shows, which those observers only read.
    class MutationObserver {
      observe(): void { /* stubbed */ }
      disconnect(): void { /* stubbed */ }
      takeRecords(): never[] { return []; }
    }
    const context = vm.createContext({
      document, window: this.window, Event, MouseEvent, FakeRfb, MutationObserver,
      history: { replaceState: () => undefined },
      fetch: (url: string, init: { readonly body: string }) => {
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
    if (!script.startsWith(IMPORT_LINE)) throw new Error("the page script no longer starts with the RFB import");
    vm.runInContext(`"use strict";\nconst RFB = FakeRfb;\n${script.slice(IMPORT_LINE.length)}`, context);
  }

  /** Fires `event` at `target`: the window and document capture listeners, then the target's own. */
  fire(target: FakeNode, event: FakeEvent): void {
    event.target = target;
    for (const node of [this.window, this.document]) for (const entry of [...node.listeners]) if (!event.stopped && entry.type === event.type && entry.capture) entry.fn(event);
    for (const entry of [...target.listeners]) if (!event.stopped && entry.type === event.type) entry.fn(event);
  }

  click(id: string): void { this.fire(this.nodes.get(id)!, makeEvent("click")); }
  chord(): void { this.fire(this.canvas, makeEvent("keydown", { ctrlKey: true, altKey: true, shiftKey: true, code: "KeyH" })); }
  pointerDown(): void { this.fire(this.nodes.get("screen")!, makeEvent("pointerdown")); }

  /** What the person sees: who the page says holds the desktop, the buttons, the hint and whether noVNC sends input. */
  view(): { control: string | undefined; viewOnly: boolean; takeOver: boolean; handBack: boolean; hint: string | undefined } {
    const hint = this.nodes.get("hint")!;
    return {
      control: this.body.dataset.control,
      viewOnly: this.rfb.viewOnly,
      takeOver: !this.nodes.get("take-over")!.hidden,
      handBack: !this.nodes.get("hand-back")!.hidden,
      hint: hint.hidden ? undefined : hint.textContent
    };
  }
}

/** Lets the page's promise chains run: the fake `fetch` answers in a microtask. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** A connected page on fake timers, with the person in control after a Take over the bridge took. */
async function personInControl(): Promise<FakePage> {
  const page = new FakePage(await servedScript());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  page.rfb.emit("connect");
  page.click("take-over");
  await settle();
  expect(page.view()).toMatchObject({ control: "you", viewOnly: false });
  return page;
}

const IN_CONTROL_AGENT = { control: "agent", viewOnly: true, takeOver: true, handBack: false, hint: undefined };
// While the hand-back is on its way: the person's input is stopped, but the bar still shows the person in control, and Hand back stays.
const HANDING_BACK_VIEW = { control: "you", viewOnly: true, takeOver: false, handBack: true, hint: undefined };
// After every try failed the person is in control again: input on, Hand back offered, and the hint says the hand-back did not reach the desktop.
const HAND_BACK_FAILED_VIEW = { control: "you", viewOnly: false, takeOver: false, handBack: true, hint: HAND_BACK_FAILED };

describe("a hand-back report the bridge does not take", () => {
  it("is sent again after 250 ms and after 750 ms more, and the page shows the agent in control once one is taken", async () => {
    const page = await personInControl();
    let refusals = 2;
    page.answer = (body) => (body === "agent" && refusals-- > 0 ? "refused" : "ok");
    page.click("hand-back");
    await settle();
    expect(page.reports).toEqual(["you", "agent"]);
    // View-only from the start: the page does not wait for the bridge to stop the person's input. The agent is shown in control only once it is.
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    expect(page.body.dataset.pending).toBe("hand-back");
    await vi.advanceTimersByTimeAsync(249);
    expect(page.reports).toEqual(["you", "agent"]);
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.reports).toEqual(["you", "agent", "agent"]);
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(749);
    expect(page.reports).toEqual(["you", "agent", "agent"]);
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    expect(page.body.dataset.pending).toBeUndefined();
  });

  it("after three failed tries says Hand back did not reach the desktop, gives the person the desktop back and offers Hand back, and the hint stays", async () => {
    const page = await personInControl();
    let tries = 0;
    // A refusal and network failures alike count as not taken.
    page.answer = (body) => (body === "agent" ? (tries++ === 0 ? "refused" : "network") : "ok");
    page.click("hand-back");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.body.dataset.pending).toBeUndefined();
    expect(page.focused).toBe("hand-back");
    // Long past the 4 s of a passing hint, and a click on the desktop does not replace it.
    await vi.advanceTimersByTimeAsync(30_000);
    page.pointerDown();
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.reports).toHaveLength(4);
  });

  it("is sent again when the person selects Hand back, and once taken the page shows the agent in control", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.click("hand-back");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    page.answer = () => "ok";
    page.click("hand-back");
    await settle();
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    expect(page.focused).toBe("take-over");
    // Taken: no further report.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(page.reports).toHaveLength(5);
  });

  it("by Ctrl+Alt+Shift+H is tried the same way, and after the last try the person is in control with the focus on Hand back, so the chord sends it again", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.chord();
    await settle();
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    // While it is being tried the chord sends nothing more.
    page.chord();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.focused).toBe("hand-back");
    // In control again: the chord is the person's way back, and it is tried again with its own tries.
    page.chord();
    await settle();
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.focused).toBe("hand-back");
    page.answer = () => "ok";
    page.chord();
    await settle();
    expect(page.reports).toHaveLength(8);
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    expect(page.focused).toBe("take-over");
  });

  it("ignores a Take over selected while it is being tried: the person holds the desktop, so only the hand-back's tries are sent", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.click("hand-back");
    await settle();
    page.click("take-over");
    await settle();
    expect(page.reports).toEqual(["you", "agent"]);
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(1_000);
    // Every try of the hand-back, and no Take over queued behind them: the person is in control again with the Hand back failure.
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.reports).toHaveLength(4);
  });

  it("ignores Hand back and a Take over selected while it is being tried, and keeps the Hand back hint after the last try", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "refused");
    page.click("hand-back");
    await settle();
    page.click("hand-back");
    page.click("take-over");
    page.chord();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.view().hint).not.toBe(TAKE_OVER_FAILED);
  });

  // Review finding (rewritten for the person staying in control while a hand-back is on its way): a Take over selected then must not be
  // queued and applied after the hand-back is taken, or the page would show the person in control while the bridge has gone back to the agent.
  it("ignores a Take over selected while it is being tried, also when a later try is taken: the agent is in control and page and bridge agree", async () => {
    const page = await personInControl();
    let refusals = 1;
    page.answer = (body) => (body === "agent" && refusals-- > 0 ? "network" : "ok");
    page.click("hand-back");
    await settle();
    page.click("take-over");
    await settle();
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(250);
    expect(page.reports).toEqual(["you", "agent", "agent"]);
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(page.reports).toHaveLength(3);
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    // Take over works again from there, as a step of its own.
    page.click("take-over");
    await settle();
    expect(page.reports).toEqual(["you", "agent", "agent", "you"]);
    expect(page.view()).toEqual({ control: "you", viewOnly: false, takeOver: false, handBack: true, hint: undefined });
  });

  it("is sent again with its own tries when Hand back is selected after a failure, and fails the same way when none is taken: no Take over in between", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.click("hand-back");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    // Take over is hidden while the person is in control; a click on it sends nothing.
    page.click("take-over");
    page.click("hand-back");
    await settle();
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.focused).toBe("hand-back");
  });

  it("still applies a Take over taken when no Hand back was selected after it", async () => {
    const page = await personInControl();
    let release: (answer: Answer) => void = () => undefined;
    page.answer = (body) => (body === "agent" ? "ok" : new Promise<Answer>((resolve) => { release = resolve; }));
    page.click("hand-back");
    await settle();
    page.click("take-over");
    await settle();
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    release("ok");
    await settle();
    expect(page.view()).toEqual({ control: "you", viewOnly: false, takeOver: false, handBack: true, hint: undefined });
  });

  it("is not tried again once the page's connection closed, and the page shows only the closed sentence", async () => {
    const page = await personInControl();
    page.answer = (body) => (body === "agent" ? "network" : "ok");
    page.click("hand-back");
    await settle();
    expect(page.reports).toEqual(["you", "agent"]);
    page.rfb.emit("disconnect");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(page.reports).toEqual(["you", "agent"]);
    expect(page.body.dataset.state).toBe("closed");
    expect(page.body.dataset.pending).toBeUndefined();
    expect(page.view()).toMatchObject({ control: undefined, takeOver: false, handBack: false, hint: undefined });
  });
});

/**
 * A hand-back none of whose tries is answered within the page's 5 s: the bridge may still take a late one and give the agent the desktop,
 * so no answer is not a failure but unknown. The page stays view-only and asks the bridge again (the same hand-back report a Take over with
 * no answer leads to) before it turns the person's input back on: taken, the agent is shown in control; refused, the person is in control
 * as after any failed hand-back; still no answer, the page stays view-only and offers Hand back, as after a hand-back the page sent on its own.
 */
describe("a hand-back report the bridge does not answer in time", () => {
  const AGENT_MAY_BE_PAUSED = "The agent may still be paused. Select Hand back to let it continue.";
  /** Holds the first `count` hand-back answers until the test ends: each try ends at the page's 5 s timeout with no answer. */
  const unanswered = (count: number, then: (body: string) => Answer | Promise<Answer>) => {
    let left = count;
    return (body: string): Answer | Promise<Answer> => (body === "agent" && left-- > 0 ? new Promise<Answer>(() => undefined) : then(body));
  };
  /** Every view the page shows from now until `ms` later, sampled every 50 ms of fake time. */
  const views = async (page: FakePage, ms: number) => {
    const seen: ReturnType<FakePage["view"]>[] = [];
    for (let at = 0; at < ms; at += 50) { await vi.advanceTimersByTimeAsync(50); seen.push(page.view()); }
    return seen;
  };

  it("keeps the person's input off and asks the bridge again before anything else; taken, the agent is shown in control", async () => {
    const page = await personInControl();
    let release!: (answer: Answer) => void;
    page.answer = unanswered(3, () => new Promise<Answer>((resolve) => { release = resolve; }));
    page.click("hand-back");
    // Three tries of 5 s with no answer (with the 250 and 750 ms waits between them), then the page asks again.
    const during = await views(page, 17_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent"]);
    expect(during.every((view) => view.viewOnly)).toBe(true);
    expect(page.view()).toEqual(HANDING_BACK_VIEW);
    expect(page.body.dataset.pending).toBe("hand-back");
    release("ok");
    await settle();
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
    expect(page.body.dataset.pending).toBeUndefined();
  });

  it("gives the person the desktop back, input on, with the failure hint, only when the bridge refuses the hand-back asked again", async () => {
    const page = await personInControl();
    page.answer = unanswered(3, () => "refused");
    page.click("hand-back");
    const during = await views(page, 16_000);
    expect(during.every((view) => view.viewOnly)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(page.reports).toEqual(["you", "agent", "agent", "agent", "agent", "agent", "agent"]);
    expect(page.view()).toEqual(HAND_BACK_FAILED_VIEW);
    expect(page.focused).toBe("hand-back");
  });

  it("stays view-only and offers Hand back, saying the agent may still be paused, when asking again gets no answer either", async () => {
    const page = await personInControl();
    page.answer = unanswered(6, () => "ok");
    page.click("hand-back");
    const during = await views(page, 40_000);
    expect(page.reports).toHaveLength(7);
    expect(during.every((view) => view.viewOnly)).toBe(true);
    expect(page.view()).toEqual({ control: "you", viewOnly: true, takeOver: false, handBack: true, hint: HAND_BACK_FAILED });
    expect(page.nodes.get("status-text")!.textContent).toBe(AGENT_MAY_BE_PAUSED);
    expect(page.body.dataset.pending).toBeUndefined();
    expect(page.focused).toBe("hand-back");
    // Hand back sends it again, and once taken the agent is shown in control.
    page.click("hand-back");
    await settle();
    expect(page.reports).toHaveLength(8);
    expect(page.view()).toEqual(IN_CONTROL_AGENT);
  });
});
