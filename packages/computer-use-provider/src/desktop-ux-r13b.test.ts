import { spawn } from "node:child_process";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * Desktop UX round 13b: the hand-back keeps the desktop clean. The page script runs here against a fake noVNC RFB and a fake
 * document, so the order of what it does on hand-back is checked on behaviour and not on source order. The live half is in
 * viewer-browser.docker.test.ts. Since round 13i the person keeps control (and the page says the hand-back is pending) until the bridge takes the
 * hand-back; the keys and the button are let go and the viewer turns view-only at its start, before the report.
 */
const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedScript(): Promise<string> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(viewer);
  await get(viewer.url);
  return (await get(`http://127.0.0.1:${viewer.port}/app.js`)).body;
}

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

const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

class FakeNode {
  readonly listeners: Listener[] = [];
  readonly dataset: Record<string, string> = {};
  readonly children: FakeNode[] = [];
  hidden = false;
  textContent = "";
  parent: FakeNode | undefined;
  constructor(readonly name: string, private readonly page: FakePage) {}
  addEventListener(type: string, fn: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    this.listeners.push({ type, fn, capture: options === true || (typeof options === "object" && options.capture === true) });
  }
  appendChild(child: FakeNode): void { child.parent = this; this.children.push(child); }
  remove(): void { /* the spinner and the meta tags */ }
  focus(): void { this.page.log.push(`focus:${this.name}`); }
  blur(): void { this.page.log.push(`blur:${this.name}`); }
  /** Dispatches a page-made event on this node, through the fake capture and bubble path. */
  dispatchEvent(event: FakeEvent): boolean {
    this.page.log.push(`dispatch:${this.name}:${event.type}${eventText(event)}:viewOnly=${String(this.page.rfb?.viewOnly)}`);
    this.page.fire(this, event);
    return !event.defaultPrevented;
  }
}

function eventText(event: FakeEvent): string {
  return "clientX" in event ? `(${String(event.clientX)},${String(event.clientY)},buttons=${String(event.buttons)})` : "";
}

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

/** A page with a fake document and a fake noVNC RFB; `log` records what the page did, in order. */
class FakePage {
  readonly log: string[] = [];
  /** The control reports the page sent, as `<path>:<body>`. */
  readonly reports: string[] = [];
  readonly window = new FakeNode("window", this);
  readonly document = new FakeNode("document", this);
  readonly body = new FakeNode("body", this);
  readonly nodes = new Map<string, FakeNode>();
  canvas: FakeNode | undefined;
  rfb: FakeRfb | undefined;
  /** noVNC's capture proxy: a full-page layer shown from a press on the canvas to the release, which passes every move and the release on. */
  readonly proxy = new FakeNode("noVNC_mouse_capture_elem", this);
  capturing = false;

  constructor(script: string) {
    this.document.appendChild(this.body);
    for (const id of ["status", "spinner", "status-text", "control-note", "take-over", "hand-back", "hints", "hint", "hint-fallback", "screen"]) {
      const node = new FakeNode(id, this);
      this.nodes.set(id, node);
      this.body.appendChild(node);
    }
    this.body.dataset.state = "connecting";
    this.nodes.get("take-over")!.hidden = true;
    this.nodes.get("hand-back")!.hidden = true;
    this.nodes.get("hint")!.hidden = true;
    this.nodes.get("control-note")!.hidden = true;
    this.nodes.get("hint-fallback")!.hidden = true;
    this.body.appendChild(this.proxy);
    const page = this;
    // The fake noVNC RFB: draws into a canvas inside the target, listens for keys on that canvas like noVNC's keyboard does,
    // and records every change of viewOnly.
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
        page.canvas.addEventListener("keydown", (event) => { page.log.push(`novnc:keydown:${String(event.code)}`); });
        // noVNC's _handleMouse stops every mouse event at the canvas; a press there captures the pointer.
        page.canvas.addEventListener("mousedown", (event) => { event.stopPropagation(); page.capturing = true; });
        page.canvas.addEventListener("mousemove", (event) => { event.stopPropagation(); });
        page.canvas.addEventListener("mouseup", (event) => { event.stopPropagation(); page.log.push(`novnc:mouseup:buttons=${String(event.buttons)}:viewOnly=${String(this.view)}`); });
        // The capture proxy passes a copy of each move and of the release to the canvas, then lets the capture go on the release.
        for (const type of ["mousemove", "mouseup"]) {
          page.proxy.addEventListener(type, (event) => {
            const { type: kind, clientX, clientY, buttons, button } = event;
            page.fire(page.canvas!, makeEvent(kind, { clientX, clientY, buttons, button }));
            event.stopPropagation();
            if (kind === "mouseup") page.capturing = false;
          });
        }
      }
      get viewOnly(): boolean { return this.view; }
      set viewOnly(value: boolean) { page.log.push(`viewOnly=${String(value)}`); this.view = value; }
      addEventListener(type: string, fn: (event: FakeEvent) => void): void { this.listeners.push({ type, fn, capture: false }); }
      emit(type: string): void { for (const entry of this.listeners) if (entry.type === type) entry.fn(makeEvent(type)); }
      focus(): void { page.log.push("focus:rfb"); }
      blur(): void { page.log.push("blur:rfb"); }
      sendCredentials(): void { /* not used */ }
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
    class Event { constructor(readonly type: string) { return makeEvent(type); } }
    class MouseEvent { constructor(type: string, init: Record<string, unknown> = {}) { return makeEvent(type, init); } }
    // The page watches the body's data-state and data-control and the hint's text with MutationObservers, for the control
    // note and the failed-hint style. This fake never calls back: these tests are about keys, buttons and view-only, and the
    // note and hint behaviour is covered in desktop-ux-r13f.test.ts.
    class MutationObserver {
      constructor(readonly callback: unknown) {}
      observe(): void { /* no-op: see above */ }
      disconnect(): void { /* no-op: see above */ }
    }
    const window = this.window;
    const context = vm.createContext({
      document, window, Event, MouseEvent, MutationObserver, FakeRfb,
      history: { replaceState: () => undefined },
      // The page's control reports: each is recorded and the bridge takes it.
      fetch: (url: string, init: { readonly body: string }) => { page.reports.push(`${url}:${init.body}`); return Promise.resolve({ ok: true }); },
      location: { host: "127.0.0.1:1" },
      setTimeout, clearTimeout, AbortController
    });
    // The served script is an ES module whose one import is noVNC's RFB; here the fake takes its place.
    if (!script.startsWith(IMPORT_LINE)) throw new Error("the page script no longer starts with the RFB import");
    // Any global the page reads that the fake does not give is a missing name here, so the test says so instead of passing quietly.
    vm.runInContext(`"use strict";\nconst RFB = FakeRfb;\n${script.slice(IMPORT_LINE.length)}`, context);
  }

  /** The propagation path to `target`: window, document, then every ancestor down to the target. */
  private path(target: FakeNode): FakeNode[] {
    const chain: FakeNode[] = [];
    for (let node: FakeNode | undefined = target; node !== undefined; node = node.parent) chain.unshift(node);
    return [this.window, ...chain];
  }

  /** Fires `event` at `target`: capture listeners from the window down, the target's own, then bubble listeners back up. */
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

  connect(): void { this.rfb!.emit("connect"); }
  click(id: string): void { this.fire(this.nodes.get(id)!, makeEvent("click")); }
  /** Selects Take over and lets the page's report to the bridge come back, as the page switches only once the bridge has it. */
  async takeOver(): Promise<void> {
    this.click("take-over");
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    if (this.body.dataset.control !== "you") throw new Error("Take over did not reach the page");
  }
  /** A key pressed while the desktop's canvas has the focus. */
  key(init: Record<string, unknown>): void { this.fire(this.canvas!, makeEvent("keydown", { ctrlKey: false, altKey: false, shiftKey: false, ...init })); }
  chord(): void { this.key({ ctrlKey: true, altKey: true, shiftKey: true, code: "KeyH" }); }
  /**
   * A real press, move or release over the desktop's canvas (or over `on`): the pointer and the mouse event a browser fires. While noVNC
   * holds the capture, the browser's event lands on the capture proxy, as in a real page, and reaches the canvas only as noVNC's copy.
   */
  mouse(kind: "down" | "move" | "up", x: number, y: number, buttons: number, on?: FakeNode): void {
    const pointer = { down: "pointerdown", move: "pointermove", up: "pointerup" }[kind];
    const mouse = { down: "mousedown", move: "mousemove", up: "mouseup" }[kind];
    const target = this.capturing && kind !== "down" ? this.proxy : on ?? this.canvas!;
    this.fire(on ?? this.canvas!, makeEvent(pointer, { clientX: x, clientY: y, buttons, button: 0 }));
    this.fire(target, makeEvent(mouse, { clientX: x, clientY: y, buttons, button: 0 }));
  }
  /** One of noVNC's touch gestures, as its gesture handler dispatches it on the canvas: not bubbling, the position in `detail`. */
  gesture(kind: "start" | "move" | "end", type: string, x: number, y: number): void {
    this.fire(this.canvas!, makeEvent(`gesture${kind}`, { bubbles: false, detail: { type, clientX: x, clientY: y } }));
  }
}
type FakeRfb = { viewOnly: boolean; emit(type: string): void };

/** Lets the page's hand-back report and its answer (the bridge takes it) run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
}

/** Right after a hand-back is selected the person is still in control and the hand-back is pending; once the bridge has taken it, the agent is. */
async function handedBack(page: FakePage): Promise<void> {
  expect(page.body.dataset.control).toBe("you");
  expect(page.body.dataset.pending).toBe("hand-back");
  await settle();
  expect(page.body.dataset.control).toBe("agent");
  expect(page.body.dataset.pending).toBeUndefined();
}

async function connectedPage(): Promise<FakePage> {
  const page = new FakePage(await servedScript());
  page.connect();
  expect(page.body.dataset.control).toBe("agent");
  return page;
}

describe("desktop UX round 13b: the hand-back chord is the page's, in the capture phase", () => {
  it("the page registers one keydown listener, on the document, in the capture phase", async () => {
    const page = await connectedPage();
    const keydown = [page.window, page.document, page.body, ...page.nodes.values()].flatMap((node) => node.listeners.filter((entry) => entry.type === "keydown").map((entry) => ({ node: node.name, capture: entry.capture })));
    expect(keydown).toEqual([{ node: "document", capture: true }]);
  });

  it("the chord pressed on the desktop's canvas hands back before noVNC sees the H, and other keys reach noVNC", async () => {
    const page = await connectedPage();
    await page.takeOver();
    expect(page.body.dataset.control).toBe("you");
    page.key({ code: "KeyA" });
    page.key({ ctrlKey: true, altKey: true, code: "KeyH" });
    page.chord();
    await handedBack(page);
    expect(page.log.filter((entry) => entry.startsWith("novnc:keydown"))).toEqual(["novnc:keydown:KeyA", "novnc:keydown:KeyH"]);
  });
});

describe("desktop UX round 13b: on hand-back the held keys are let go before the viewer turns view-only", () => {
  for (const how of ["chord", "button"] as const) {
    it(`by the ${how}: the window blur that makes noVNC release its keys runs while input is still on`, async () => {
      const page = await connectedPage();
      await page.takeOver();
      page.log.length = 0;
      if (how === "chord") page.chord(); else page.click("hand-back");
      const blur = page.log.indexOf("dispatch:window:blur:viewOnly=false");
      expect(blur).toBeGreaterThanOrEqual(0);
      expect(blur).toBeLessThan(page.log.indexOf("viewOnly=true"));
      expect(page.log.filter((entry) => entry === "viewOnly=true")).toHaveLength(1);
    });
  }

  it("a hand-back while the agent already has control sends no blur", async () => {
    const page = await connectedPage();
    page.log.length = 0;
    page.click("hand-back");
    expect(page.log.filter((entry) => entry.startsWith("dispatch:window:blur"))).toEqual([]);
  });
});

describe("desktop UX round 13b: a mouse button held through the hand-back chord is let go on the desktop", () => {
  it("the chord with a button down sends noVNC a release with no button at the last pointer position, before view-only", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.mouse("down", 300, 200, 1);
    page.mouse("move", 310, 214, 1);
    page.log.length = 0;
    page.chord();
    expect(page.body.dataset).toMatchObject({ control: "you", pending: "hand-back" });
    const release = page.log.indexOf("novnc:mouseup:buttons=0:viewOnly=false");
    expect(release).toBeGreaterThanOrEqual(0);
    expect(page.log).toContain("dispatch:canvas:mouseup(310,214,buttons=0):viewOnly=false");
    // Keys first, then the button, then view-only.
    expect(page.log.indexOf("dispatch:window:blur:viewOnly=false")).toBeLessThan(release);
    expect(release).toBeLessThan(page.log.indexOf("viewOnly=true"));
    await handedBack(page);
    // The person's own release later reaches a view-only RFB, which sends nothing.
    page.log.length = 0;
    page.mouse("up", 310, 214, 0);
    expect(page.log).toEqual(["novnc:mouseup:buttons=0:viewOnly=true"]);
  });

  // In a browser noVNC's capture layer covers the button while a press on the desktop is held; this pins that the page's own hand-back
  // path lets the button go whichever way it is reached.
  it("the Hand back button with a button held on the desktop lets it go the same way", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.mouse("down", 120, 80, 2);
    page.log.length = 0;
    page.click("hand-back");
    expect(page.log).toContain("dispatch:canvas:mouseup(120,80,buttons=0):viewOnly=false");
    expect(page.log.indexOf("novnc:mouseup:buttons=0:viewOnly=false")).toBeLessThan(page.log.indexOf("viewOnly=true"));
  });

  it("with no button down the hand-back sends no pointer event", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.mouse("down", 300, 200, 1);
    page.mouse("up", 300, 200, 0);
    page.mouse("move", 320, 220, 0);
    page.log.length = 0;
    page.chord();
    await handedBack(page);
    expect(page.log.filter((entry) => entry.includes("mouseup"))).toEqual([]);
  });

  it("a release seen only on noVNC's capture layer counts: the next hand-back sends nothing", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.mouse("down", 300, 200, 1);
    expect(page.capturing).toBe(true);
    page.mouse("move", 330, 240, 1);
    page.mouse("up", 330, 240, 0);
    expect(page.capturing).toBe(false);
    page.log.length = 0;
    page.chord();
    expect(page.log.filter((entry) => entry.includes("mouseup"))).toEqual([]);
  });

  it("a press off the desktop dragged onto it is no button noVNC holds: the hand-back sends nothing", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.mouse("down", 10, 10, 1, page.nodes.get("status"));
    page.mouse("move", 300, 200, 1);
    page.log.length = 0;
    page.chord();
    await handedBack(page);
    expect(page.log.filter((entry) => entry.includes("mouseup"))).toEqual([]);
  });

  for (const [gesture, button] of [["drag", "left"], ["longpress", "right"]] as const) {
    it(`a touch ${gesture} (noVNC's ${button} button) still held at hand-back is let go at its last position, before view-only`, async () => {
      const page = await connectedPage();
      await page.takeOver();
      page.gesture("start", gesture, 200, 150);
      page.gesture("move", gesture, 220, 160);
      page.log.length = 0;
      page.chord();
      expect(page.log).toContain("dispatch:canvas:mouseup(220,160,buttons=0):viewOnly=false");
      expect(page.log.indexOf("novnc:mouseup:buttons=0:viewOnly=false")).toBeLessThan(page.log.indexOf("viewOnly=true"));
    });
  }

  it("a touch drag that ended, or a two-finger scroll, holds no button: the hand-back sends nothing", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.gesture("start", "drag", 200, 150);
    page.gesture("end", "drag", 210, 150);
    page.gesture("start", "twodrag", 200, 150);
    page.gesture("move", "twodrag", 200, 190);
    page.log.length = 0;
    page.chord();
    expect(page.log.filter((entry) => entry.includes("mouseup"))).toEqual([]);
  });

  it("a button pressed while the agent is in control is not released by a later hand-back", async () => {
    const page = await connectedPage();
    page.mouse("down", 50, 60, 1);
    page.mouse("up", 50, 60, 0);
    await page.takeOver();
    page.log.length = 0;
    page.chord();
    expect(page.log.filter((entry) => entry.includes("mouseup"))).toEqual([]);
  });
});
