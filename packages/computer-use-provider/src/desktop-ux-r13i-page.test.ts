import { spawn } from "node:child_process";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * Desktop UX round 13i, the served page: a disabled Take over or Hand back looks busy (a progress cursor, grey with dark text), a failed change
 * of control and its way-out line sit in one amber error box below the bar, the bar says the agent's actions wait for Hand back and what is
 * pending ("Handing back…", "Taking over… the agent will pause."), the way-out line names the app as the place to open the viewer again, and
 * below 960 px wide noVNC scales the desktop down to fit while at 960 px and wider it stays 1:1. The green bar and the green canvas frame
 * while the person is in control, and the page's content security policy, are as before. Each colour pair the round adds reads at a WCAG
 * contrast of at least 4.5:1. The static half reads the served /viewer.css and /app.js; the narrow fit runs the served /app.js against a
 * fake document, a fake noVNC RFB and a fake `matchMedia`. The behaviour of Hand back and Take over is in desktop-ux-r13i.test.ts and the
 * live half is in viewer-browser.docker.test.ts.
 */
const PAUSED_TEXT = "The agent is paused. Select Hand back to let it continue.";
const FALLBACK_TEXT = "If it keeps failing, close this tab and open the desktop viewer again from your app.";
const HANDING_BACK_TEXT = "Handing back…";
const TAKING_OVER_STATUS_TEXT = "Taking over… the agent will pause.";
const OLD_PAUSED_TEXT = "The agent is paused until you hand back.";
const OLD_FALLBACK_TEXT = "If it keeps failing, close this tab and ask your code or the agent for a new viewer link.";

const DISABLED_RULE = "#take-over:disabled,#hand-back:disabled{cursor:progress;background:#9ca3af;border-color:#9ca3af;color:#111}";
const ERROR_BOX_RULE = "#hints:has(>#hint.hint-error){box-sizing:border-box;padding:8px 12px;gap:2px;align-items:flex-start;background:#3d2200;border:1px solid #f59e0b;border-radius:6px;color:#fde68a}";
const ERROR_BOX_LINES_RULE = "#hints:has(>#hint.hint-error)>#hint,#hints:has(>#hint.hint-error)>#hint-fallback{padding:0;margin:0;background:none;border:0;border-radius:0;color:inherit}";

const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedPage(): Promise<{ css: string; script: string; viewer: BrowserViewer; headers: Record<string, unknown>[] }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(viewer);
  const base = `http://127.0.0.1:${viewer.port}`;
  const page = await get(viewer.url);
  const css = await get(`${base}/viewer.css`);
  const script = await get(`${base}/app.js`);
  const missing = await get(`${base}/nothing-here`);
  return { css: css.body, script: script.body, viewer, headers: [page.headers, css.headers, script.headers, missing.headers] };
}

/** The declarations of the CSS rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string | undefined {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) if (match[1]!.trim() === selector) return match[2];
  return undefined;
}

/** The value of `property` in a rule's declarations. */
function declared(declarations: string, property: string): string | undefined {
  for (const entry of declarations.split(";")) {
    const [name, ...value] = entry.split(":");
    if (name!.trim() === property) return value.join(":").trim();
  }
  return undefined;
}

/** The WCAG 2 relative luminance of a #rgb or #rrggbb colour. */
function luminance(hex: string): number {
  const digits = hex.length === 4 ? [...hex.slice(1)].map((digit) => digit + digit).join("") : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(digits.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** The WCAG 2 contrast ratio of two colours, from 1 to 21. */
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

describe("desktop UX round 13i: a disabled Take over or Hand back looks busy", () => {
  it("the stylesheet has the exact disabled rule for both buttons: a progress cursor, grey background and border, dark text", async () => {
    const { css } = await servedPage();
    expect(css).toContain(`${DISABLED_RULE}\n`);
    expect(rule(css, "#take-over:disabled,#hand-back:disabled")).toBe("cursor:progress;background:#9ca3af;border-color:#9ca3af;color:#111");
    // The enabled look is as before.
    expect(rule(css, "#take-over,#hand-back")).toContain("background:#ddd;color:#111;");
    expect(rule(css, "#take-over,#hand-back")).toContain("cursor:pointer");
    expect(rule(css, "#hand-back")).toBe("background:#22c55e;border-color:#22c55e");
  });

  it("the disabled label reads at a contrast of at least 4.5:1 on its grey", async () => {
    const { css } = await servedPage();
    const declarations = rule(css, "#take-over:disabled,#hand-back:disabled") ?? "";
    const text = declared(declarations, "color");
    const background = declared(declarations, "background");
    expect([text, background]).toEqual(["#111", "#9ca3af"]);
    expect(contrast(text!, background!)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("desktop UX round 13i: a failure and its way-out line sit in one error box below the bar", () => {
  it("the hints column wears the one amber box while its hint is an error, and the hint and the way-out line inside it have no box of their own", async () => {
    const { css } = await servedPage();
    expect(css).toContain(`${ERROR_BOX_RULE}\n`);
    expect(css).toContain(`${ERROR_BOX_LINES_RULE}\n`);
    // The old second box for the way-out line is gone.
    expect(rule(css, "#hint.hint-error,#hint-fallback")).toBeUndefined();
    expect(css).not.toMatch(/(^|[,}\n])#hint-fallback\{[^}]*background:#3d2200/u);
    // The warning sign stays on the error hint, and the plain hint keeps its arrow.
    expect(rule(css, "#hint.hint-error::before")).toMatch(/^content:"\\26A0\\FE0E  ";content:"\\26A0\\FE0E  " \/ "Error: "$/u);
    expect(rule(css, "#hint::before")).toBe('content:"\\2191  "');
  });

  it("the box sits just below the bar: fixed at 44 px from the top on the right at 960 px and wider, and in the flow under the bar below that", async () => {
    const { css } = await servedPage();
    expect(rule(css, "#hints")).toContain("position:fixed;top:44px;right:8px;");
    expect(css).toMatch(/@media \(max-width:959px\)\{[^@]*body\[data-state="connected"\] #hints\{position:static;/u);
  });

  it("the error text and the way-out line read at a contrast of at least 4.5:1 on the box", async () => {
    const { css } = await servedPage();
    const box = rule(css, "#hints:has(>#hint.hint-error)") ?? "";
    const text = declared(box, "color");
    const background = declared(box, "background");
    expect([text, background]).toEqual(["#fde68a", "#3d2200"]);
    expect(contrast(text!, background!)).toBeGreaterThanOrEqual(4.5);
    // The lines inside take the box's colour and paint no background of their own.
    const lines = rule(css, "#hints:has(>#hint.hint-error)>#hint,#hints:has(>#hint.hint-error)>#hint-fallback") ?? "";
    expect(declared(lines, "color")).toBe("inherit");
    expect(declared(lines, "background")).toBe("none");
  });
});

describe("desktop UX round 13i: what the bar and the way-out line say", () => {
  it("the page script has the new paused, way-out, handing-back and taking-over sentences", async () => {
    const { script } = await servedPage();
    expect(script).toContain(`"${PAUSED_TEXT}"`);
    expect(script).toContain(`"${FALLBACK_TEXT}"`);
    expect(script).toContain(`"${HANDING_BACK_TEXT}"`);
    expect(script).toContain(`"${TAKING_OVER_STATUS_TEXT}"`);
    expect(script).toContain('"Handing back… the agent will continue."');
    expect(script).toContain('"The agent may still be paused. Select Hand back to let it continue."');
    // Take over's own label while pending is as before.
    expect(script).toContain('"Taking over…"');
  });

  it("the old paused sentence and the old way-out sentence are gone", async () => {
    const { script } = await servedPage();
    expect(script).not.toContain(OLD_PAUSED_TEXT);
    expect(script).not.toContain("paused until you hand back");
    expect(script).not.toContain(OLD_FALLBACK_TEXT);
    expect(script).not.toContain("close this tab and ask your code or the agent for a new viewer link");
  });

  it("the bar's other sentences are as before", async () => {
    const { script } = await servedPage();
    expect(script).toContain('"The agent is in control. Select Take over to use the desktop."');
    expect(script).toContain('"You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done."');
    expect(script).toContain('"Hand back did not reach the desktop. Select Hand back to try again."');
    expect(script).toContain('"Take over did not reach the desktop. Select Take over to try again."');
    expect(script).toContain('"The agent is continuing."');
  });
});

describe("desktop UX round 13i: the green bar and frame while the person is in control, and the page's policy, are as before", () => {
  it("the bar has its 6 px green left border and the canvas its 3 px green outline for data-control=you", async () => {
    const { css } = await servedPage();
    expect(rule(css, 'body[data-control="you"] #status')).toBe("border-left:6px solid #22c55e;background:#06301acc");
    expect(rule(css, 'body[data-control="you"] #screen canvas')).toBe("outline:3px solid #22c55e!important;outline-offset:-3px");
    expect(rule(css, 'body[data-control="agent"] #status')).toBe("border-left:6px solid #3b82f6;background:#0b1e3acc");
  });

  it("every answer carries the content security policy byte for byte as before", async () => {
    const { headers, viewer } = await servedPage();
    const host = `127.0.0.1:${viewer.port}`;
    // The policy as the viewer sent it before this round.
    const before = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src ws://${host} ${host}/control; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
    expect(headers).toHaveLength(4);
    for (const entry of headers) expect(entry["content-security-policy"]).toBe(before);
  });
});

describe("desktop UX round 13i: below 960 px noVNC scales the desktop to fit, at 960 px and wider it is 1:1", () => {
  it("the script sets 1:1 first, then follows the (max-width: 959px) query with noVNC's own scaling, not with CSS", async () => {
    const { script, css } = await servedPage();
    const oneToOne = script.indexOf("rfb.scaleViewport = false;");
    const query = script.indexOf('const narrow = window.matchMedia?.("(max-width: 959px)");');
    expect(oneToOne).toBeGreaterThan(0);
    expect(query).toBeGreaterThan(oneToOne);
    expect(script.indexOf("rfb.scaleViewport = narrow.matches")).toBeGreaterThan(query);
    expect(script).not.toMatch(/scaleViewport = true/u);
    // No CSS scaling of the canvas: noVNC maps the pointer through its own scale only.
    expect(css).not.toMatch(/canvas\{[^}]*(max-width|width|height|transform|zoom|object-fit)/u);
  });

  for (const narrowAtStart of [false, true]) {
    it(`a window ${narrowAtStart ? "below" : "at or above"} 960 px at the start gets ${narrowAtStart ? "scaling" : "1:1"}, and each change of the query switches it`, async () => {
      const { script } = await servedPage();
      const page = runPage(script, narrowAtStart);
      expect(page.queries).toEqual(["(max-width: 959px)"]);
      // 1:1 is set first; then the query decides.
      expect(page.scales[0]).toBe(false);
      expect(page.rfb.scaleViewport).toBe(narrowAtStart);
      page.change(!narrowAtStart);
      expect(page.rfb.scaleViewport).toBe(!narrowAtStart);
      page.change(narrowAtStart);
      expect(page.rfb.scaleViewport).toBe(narrowAtStart);
      // The picture is never cropped to the window: noVNC's clipping stays off at every width.
      expect(page.rfb.clipViewport).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// A minimal fake page for the narrow fit: every element is an inert stub, the RFB records each scaleViewport it is given, and matchMedia
// answers one query list whose matches the test sets and whose change listeners the test calls.

const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

interface FakeMediaQueryList { matches: boolean; readonly media: string; addEventListener(type: string, fn: (event: { matches: boolean }) => void): void; addListener(fn: (event: { matches: boolean }) => void): void; removeEventListener(): void; removeListener(): void; onchange: ((event: { matches: boolean }) => void) | null }

function runPage(served: string, narrowAtStart: boolean): { queries: string[]; scales: boolean[]; rfb: { scaleViewport: boolean; clipViewport: boolean }; change(matches: boolean): void } {
  const queries: string[] = [];
  const scales: boolean[] = [];
  const listeners: Array<(event: { matches: boolean }) => void> = [];
  const media: FakeMediaQueryList = {
    matches: narrowAtStart,
    media: "(max-width: 959px)",
    addEventListener(type, fn) { if (type === "change") listeners.push(fn); },
    addListener(fn) { listeners.push(fn); },
    removeEventListener() { /* not used */ },
    removeListener() { /* not used */ },
    onchange: null
  };
  const matchMedia = (query: string) => { queries.push(query); return media; };
  const stub = () => ({
    hidden: true, textContent: "", disabled: false, dataset: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, focus() {}, blur() {}, remove() {}, appendChild() {}, dispatchEvent() { return true; }
  });
  const nodes = new Map<string, ReturnType<typeof stub>>();
  const body = stub();
  body.dataset.state = "connecting";
  const document = {
    body,
    activeElement: body,
    addEventListener() {},
    querySelector: (selector: string) => (selector.startsWith('meta[name="') ? { content: "value" } : null),
    querySelectorAll: () => [],
    getElementById: (id: string) => { if (!nodes.has(id)) nodes.set(id, stub()); return nodes.get(id)!; }
  };
  let rfb: { scaleViewport: boolean; clipViewport: boolean } | undefined;
  class FakeRfb {
    private scale = true;
    clipViewport = true;
    resizeSession = true;
    background = "";
    viewOnly = false;
    focusOnClick = true;
    constructor() { rfb = this; }
    get scaleViewport(): boolean { return this.scale; }
    set scaleViewport(value: boolean) { scales.push(value); this.scale = value; }
    addEventListener() {}
    focus() {}
    blur() {}
    sendCredentials() {}
  }
  class MutationObserver { observe() {} disconnect() {} }
  class Event { constructor(readonly type: string) {} }
  class MouseEvent { constructor(readonly type: string) {} }
  const window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }, matchMedia };
  const context = vm.createContext({
    document, window, matchMedia, FakeRfb, MutationObserver, Event, MouseEvent,
    history: { replaceState: () => undefined },
    location: { host: "127.0.0.1:1" },
    fetch: () => new Promise(() => undefined),
    setTimeout, clearTimeout, AbortController
  });
  if (!served.startsWith(IMPORT_LINE)) throw new Error("the page script no longer starts with the RFB import");
  vm.runInContext(`"use strict";\nconst RFB = FakeRfb;\n${served.slice(IMPORT_LINE.length)}`, context);
  if (rfb === undefined) throw new Error("the page made no RFB");
  return {
    queries, scales, rfb,
    change(matches: boolean) {
      media.matches = matches;
      for (const fn of listeners) fn({ matches });
      media.onchange?.({ matches });
    }
  };
}

describe("desktop UX round 13i review lens: a pending change of control says one thing, and the hints never block the desktop", () => {
  it("while a change of control is pending the paused note gives way to the bar's own sentence, and the desktop shows a progress cursor during a hand-back", async () => {
    const { css } = await servedPage();
    expect(css).toContain("body[data-pending] #control-note{display:none}");
    expect(css).toContain('body[data-pending="hand-back"] #screen{cursor:progress}');
  });

  it("the hints let clicks through to the desktop under them: nothing in them is clickable", async () => {
    const { css } = await servedPage();
    expect(css).toContain("#hints{pointer-events:none}");
  });
});
