import { spawn } from "node:child_process";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * Desktop UX round 13f: the bar names the hand-back chord and says what the agent does around take-over, a failed change of control looks
 * like an error and offers a way out on the second failure, the desktop has a green frame while the person is in control, and the click
 * hint is shorter. The static half reads the served page; the behaviour half runs the served /app.js against a fake document, a fake noVNC
 * RFB and a fake MutationObserver, with vitest's fake timers for the 3 s note and the 4 s hint. Since round 13i the paused note says the agent's
 * actions wait for Hand back, the way-out line names the app, the failure and its way-out line share one error box, and a hand-back the bridge
 * refuses after every try leaves the person in control with the paused note.
 */
const YOU_TEXT = "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.";
const AGENT_TEXT = "The agent is in control. Select Take over to use the desktop.";
const PAUSED_TEXT = "The agent is paused. Select Hand back to let it continue.";
const CONTINUING_TEXT = "The agent is continuing.";
const TAKE_OVER_FAILED_TEXT = "Take over did not reach the desktop. Select Take over to try again.";
const HAND_BACK_FAILED_TEXT = "Hand back did not reach the desktop. Select Hand back to try again.";
const FALLBACK_TEXT = "If it keeps failing, close this tab and open the desktop viewer again from your app.";
const HINT_TEXT = "Select Take over (top right) to use the desktop yourself.";

const open: BrowserViewer[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedPage(): Promise<{ html: string; css: string; script: string; csp: unknown; viewer: BrowserViewer }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(viewer);
  const base = `http://127.0.0.1:${viewer.port}`;
  const page = await get(viewer.url);
  return { html: page.body, csp: page.headers["content-security-policy"], css: (await get(`${base}/viewer.css`)).body, script: (await get(`${base}/app.js`)).body, viewer };
}

/** The opening tag and content of the element with `id`, as served. */
function element(html: string, tag: string, id: string): { attributes: string; content: string } {
  const match = new RegExp(`<${tag} id="${id}"([^>]*)>([^<]*)</${tag}>`, "u").exec(html);
  if (match === null) throw new Error(`no <${tag} id="${id}"> in the page`);
  return { attributes: match[1]!, content: match[2]! };
}

/** The declarations of the CSS rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string | undefined {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) if (match[1]!.trim() === selector) return match[2];
  return undefined;
}

describe("desktop UX round 13f item 1: the bar names the hand-back chord and the buttons are named by their labels", () => {
  it("the you-are-in-control sentence names Hand back and its shortcut", async () => {
    const { script } = await servedPage();
    expect(script).toContain(`const YOU_TEXT = "${YOU_TEXT}";`);
  });

  it("Take over and Hand back carry no aria-label, so the visible label is the accessible name; Hand back keeps its shortcut", async () => {
    const { html } = await servedPage();
    const takeOver = element(html, "button", "take-over");
    const handBack = element(html, "button", "hand-back");
    expect(takeOver.attributes).not.toContain("aria-label");
    expect(handBack.attributes).not.toContain("aria-label");
    expect(takeOver.attributes).not.toContain("aria-labelledby");
    expect(handBack.attributes).not.toContain("aria-labelledby");
    expect(takeOver.content).toBe("Take over");
    expect(handBack.content).toBe("Hand back");
    expect(html).toContain('<button id="take-over" type="button" hidden>Take over</button>');
    expect(html).toContain('<button id="hand-back" type="button" aria-keyshortcuts="Control+Alt+Shift+H" title="Hand back (Ctrl+Alt+Shift+H)" hidden>Hand back</button>');
  });

  it("after Take over the bar says the new sentence, and after Hand back the agent sentence again", async () => {
    const page = await connectedPage();
    await page.takeOver();
    expect(page.nodes.get("status-text")!.textContent).toBe(YOU_TEXT);
    page.click("hand-back");
    await flush();
    expect(page.nodes.get("status-text")!.textContent).toBe(AGENT_TEXT);
  });
});

describe("desktop UX round 13f item 2: the bar says the agent is paused while the person is in control, and continuing after Hand back", () => {
  it("the page has a hidden control note inside the status bar's polite live region, right after the status text", async () => {
    const { html, css, script } = await servedPage();
    expect(html).toContain('<div id="status" role="status" aria-live="polite"><span id="spinner" aria-hidden="true"></span><span id="status-text">Connecting to the desktop…</span><span id="control-note" hidden></span></div>');
    // The bar's own polite region announces the note; a live region nested inside it could read the note twice.
    expect(/<span id="control-note"[^>]*>/u.exec(html)?.[0]).not.toContain("aria-live");
    expect(hiddenRule(css)).toContain("#control-note[hidden]");
    expect(script).toContain(`"${PAUSED_TEXT}"`);
    expect(script).toContain(`"${CONTINUING_TEXT}"`);
  });

  it("at the first connect, with the agent in control, the note is hidden and empty", async () => {
    const page = await connectedPage();
    await flush();
    expect(page.note()).toEqual({ hidden: true, text: "" });
  });

  it("after Take over the note shows the paused sentence and stays while the person is in control", async () => {
    const page = await connectedPage();
    await page.takeOver();
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
  });

  for (const how of ["button", "chord"] as const) {
    it(`after Hand back by the ${how} the note says the agent is continuing, still at 2.9 s, and is gone at 3 s`, async () => {
      const page = await connectedPage();
      await page.takeOver();
      if (how === "chord") page.chord(); else page.click("hand-back");
      await flush();
      expect(page.body.dataset.control).toBe("agent");
      expect(page.note()).toEqual({ hidden: false, text: CONTINUING_TEXT });
      vi.advanceTimersByTime(2_900);
      await flush();
      expect(page.note()).toEqual({ hidden: false, text: CONTINUING_TEXT });
      vi.advanceTimersByTime(100);
      await flush();
      expect(page.note()).toEqual({ hidden: true, text: "" });
    });
  }

  it("a Take over within the 3 s keeps the paused sentence: the continuing timer does not hide it", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.click("hand-back");
    await flush();
    vi.advanceTimersByTime(1_000);
    await page.takeOver();
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
  });

  it("a disconnect while the person is in control hides the note", async () => {
    const page = await connectedPage();
    await page.takeOver();
    expect(page.note().hidden).toBe(false);
    page.disconnect();
    await flush();
    expect(page.note()).toEqual({ hidden: true, text: "" });
  });

  it("a disconnect while the continuing sentence shows hides it at once, and nothing shows it again", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.click("hand-back");
    await flush();
    expect(page.note().text).toBe(CONTINUING_TEXT);
    page.disconnect();
    await flush();
    expect(page.note()).toEqual({ hidden: true, text: "" });
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(page.note()).toEqual({ hidden: true, text: "" });
  });
});

describe("desktop UX round 13f item 3: a failed change of control looks like an error, and a second failure in a row offers a way out", () => {
  it("the hint and a hidden polite fallback sit in one fixed column at the top right", async () => {
    const { html, css } = await servedPage();
    expect(html).toContain('<div id="hints"><div id="hint" role="status" aria-live="polite" hidden></div><div id="hint-fallback" role="status" aria-live="polite" hidden></div></div>');
    const hints = rule(css, "#hints") ?? "";
    expect(hints).toContain("position:fixed;top:44px;right:8px;");
    expect(hints).toContain("display:flex;flex-direction:column;");
    expect(hiddenRule(css)).toContain("#hint-fallback[hidden]");
  });

  it("the error style is amber on dark brown with an amber border, one box around the hint and the way-out line, and its prefix is a warning sign", async () => {
    const { css } = await servedPage();
    // Round 13i: the hints column is the one box while its hint is an error; the hint and the way-out line inside it have no box of their own.
    expect(rule(css, "#hints:has(>#hint.hint-error)")).toBe("box-sizing:border-box;padding:8px 12px;gap:2px;align-items:flex-start;background:#3d2200;border:1px solid #f59e0b;border-radius:6px;color:#fde68a");
    expect(rule(css, "#hints:has(>#hint.hint-error)>#hint,#hints:has(>#hint.hint-error)>#hint-fallback")).toBe("padding:0;margin:0;background:none;border:0;border-radius:0;color:inherit");
    expect(rule(css, "#hint.hint-error,#hint-fallback")).toBeUndefined();
    expect(rule(css, "#hint.hint-error::before")).toMatch(/^content:"\\26A0/u);
    // Assistive tech hears the word "Error:" for the sign where the browser supports alternative text for generated content.
    expect(rule(css, "#hint.hint-error::before")).toMatch(/;content:"\\26A0\\FE0E  " \/ "Error: "$/u);
    // The ordinary hint keeps its arrow.
    expect(rule(css, "#hint::before")).toBe('content:"\\2191  "');
  });

  it("the page script knows both failure sentences and the fallback sentence", async () => {
    const { script: served } = await servedPage();
    expect(served).toContain(`"${TAKE_OVER_FAILED_TEXT}"`);
    expect(served).toContain(`"${HAND_BACK_FAILED_TEXT}"`);
    expect(served).toContain(`"${FALLBACK_TEXT}"`);
  });

  it("a failed Take over shows the failure sentence with the error style, and the fallback stays hidden", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
  });

  it("a second failed Take over in a row shows the fallback with its exact sentence", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    await page.failedTakeOver();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("a second failure after the first hint has shown for 4 s still counts as in a row", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    vi.advanceTimersByTime(4_000);
    await flush();
    // The failure's hint stays past the 4 s of a plain hint (round 13g); the count does not depend on it either way.
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    await page.failedTakeOver();
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("a successful Take over between two failures resets the count: the next failure shows no fallback", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    await page.takeOver();
    page.click("hand-back");
    await flush();
    await page.failedTakeOver();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
    // The count starts again from there: one more failure in a row brings the fallback.
    await page.failedTakeOver();
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("the click hint on the desktop while the agent is in control has no error style", async () => {
    const page = await connectedPage();
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HINT_TEXT, error: false });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
  });

  it("the click hint after a failure drops the error style and the fallback", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    await page.failedTakeOver();
    expect(page.fallback().hidden).toBe(false);
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HINT_TEXT, error: false });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
  });

  it("the Hand back failure sentence takes the error style too", async () => {
    const page = await connectedPage();
    const hint = page.nodes.get("hint")!;
    hint.textContent = HAND_BACK_FAILED_TEXT;
    hint.hidden = false;
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
  });

  it("a Hand back failure hint replaces the continuing note: the bar does not say the agent is continuing", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.click("hand-back");
    await flush();
    expect(page.note()).toEqual({ hidden: false, text: CONTINUING_TEXT });
    const hint = page.nodes.get("hint")!;
    hint.textContent = HAND_BACK_FAILED_TEXT;
    hint.hidden = false;
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.note()).toEqual({ hidden: true, text: "" });
  });

  it("a failure hint while the person is in control keeps the paused note", async () => {
    const page = await connectedPage();
    await page.takeOver();
    const hint = page.nodes.get("hint")!;
    hint.textContent = HAND_BACK_FAILED_TEXT;
    hint.hidden = false;
    await flush();
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
  });

  it("a real Hand back the bridge refuses after every try shows its failure sentence with the error style, no fallback, and the person keeps control with the paused note", async () => {
    const page = await connectedPage();
    await page.takeOver();
    await page.failedHandBack();
    expect(page.reports.filter((entry) => entry === "/control:agent")).toHaveLength(3);
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
    // Round 13i: the agent never got the desktop back, so the bar keeps saying it is paused, and never said it was continuing.
    expect(page.body.dataset.control).toBe("you");
    expect(page.note()).toEqual({ hidden: false, text: PAUSED_TEXT });
    expect(page.notes).not.toContain(CONTINUING_TEXT);
  });

  it("two real Hand backs in a row the bridge refuses show the fallback: selecting Hand back again does not reset the count", async () => {
    const page = await connectedPage();
    await page.takeOver();
    await page.failedHandBack();
    // Hand back is offered again with the person still in control; selecting it sends the report again with its own tries.
    expect(page.nodes.get("hand-back")!.hidden).toBe(false);
    await page.failedHandBack();
    expect(page.reports.filter((entry) => entry === "/control:agent")).toHaveLength(6);
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("a Hand back the bridge takes after one that failed ends the run of failures: the hint and the fallback go", async () => {
    const page = await connectedPage();
    await page.takeOver();
    await page.failedHandBack();
    await page.failedHandBack();
    expect(page.fallback().hidden).toBe(false);
    page.click("hand-back");
    await flush();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
  });

  it("the fallback stays with the hint: no timer hides either, both still shown 60 s after the second failure", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    await page.failedTakeOver();
    vi.advanceTimersByTime(4_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
    vi.advanceTimersByTime(56_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });
});

describe("desktop UX round 13f item 4: a green frame around the desktop while the person is in control", () => {
  it("the frame is an outline in the green of the you-are-in-control bar, inside the canvas, and only for data-control=you", async () => {
    const { css } = await servedPage();
    const frame = rule(css, 'body[data-control="you"] #screen canvas');
    expect(frame).toBe("outline:3px solid #22c55e!important;outline-offset:-3px");
    const bar = rule(css, 'body[data-control="you"] #status') ?? "";
    const barGreen = /border-left:6px solid (#[0-9a-f]{6})/u.exec(bar)?.[1];
    expect(barGreen).toBe("#22c55e");
    expect(frame).toContain(`solid ${barGreen!}`);
    // No frame while the agent is in control, and the frame is the only canvas rule.
    expect(css).not.toMatch(/data-control="agent"\][^{]*canvas/u);
    const canvasRules = [...css.matchAll(/([^{}]+)\{[^{}]*\}/gu)].map((match) => match[1]!.trim()).filter((selector) => selector.includes("canvas"));
    expect(canvasRules).toEqual(['body[data-control="you"] #screen canvas']);
  });

  it("the frame changes no size, padding, margin, border or transform, so the picture does not shift and stays 1:1", async () => {
    const { css, script: served } = await servedPage();
    const frame = rule(css, 'body[data-control="you"] #screen canvas') ?? "";
    expect(frame).not.toBe("");
    expect(frame).not.toMatch(/(^|;)\s*(width|height|min-|max-|padding|margin|border|transform|zoom|scale|box-sizing|position|top|left|right|bottom)/u);
    expect(served).toMatch(/rfb\.scaleViewport = false;/u);
  });

  it("the stylesheet loads nothing from outside and the page's content security policy is unchanged", async () => {
    const { css, csp, viewer } = await servedPage();
    expect(css).not.toContain("url(");
    expect(css).not.toContain("@import");
    expect(css).not.toMatch(/https?:|\/\//u);
    const host = `127.0.0.1:${viewer.port}`;
    expect(csp).toBe(`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src ws://${host} ${host}/control; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  });
});

describe("desktop UX round 13f item 5: a shorter click hint", () => {
  it("the page script carries the new hint sentence and not the old one", async () => {
    const { script: served } = await servedPage();
    expect(served).toContain(`const HINT_TEXT = "${HINT_TEXT}";`);
    expect(served).not.toContain("Select Take over at the top right to use the desktop.");
  });

  it("a press on the desktop while the agent is in control shows the new hint for 4 s", async () => {
    const page = await connectedPage();
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HINT_TEXT, error: false });
    vi.advanceTimersByTime(3_999);
    await flush();
    expect(page.hint().text).toBe(HINT_TEXT);
    vi.advanceTimersByTime(1);
    await flush();
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
  });
});

describe("desktop UX round 13g: an error hint stays until the next change of control or the person's next step", () => {
  it("a failed Take over's hint stays past 4 s: still shown, with the error style, at 4 s and at 60 s", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    vi.advanceTimersByTime(4_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    vi.advanceTimersByTime(56_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
  });

  it("a real Hand back the bridge refuses after every try keeps its hint and the fallback past 4 s", async () => {
    const page = await connectedPage();
    await page.takeOver();
    await page.failedHandBack();
    await page.failedHandBack();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("selecting Take over again is the person's next step: the failure hint and the fallback go at once, while its report is in flight", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    await page.failedTakeOver();
    expect(page.fallback().hidden).toBe(false);
    page.holdReports = true;
    page.click("take-over");
    await flush();
    expect(page.held).toHaveLength(1);
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
    // A third failure in a row brings both back: the count is not reset by the person's step, only by a change of control that went through.
    page.held.shift()!(false);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.fallback()).toEqual({ hidden: false, text: FALLBACK_TEXT });
  });

  it("a Take over the bridge takes after a failure hides the failure hint and the fallback", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    await page.failedTakeOver();
    await page.takeOver();
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
  });

  it("a press on the desktop after a failure shows the click hint in its place, which goes after its own 4 s", async () => {
    const page = await connectedPage();
    await page.failedTakeOver();
    vi.advanceTimersByTime(10_000);
    await flush();
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HINT_TEXT, error: false });
    vi.advanceTimersByTime(3_999);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HINT_TEXT, error: false });
    vi.advanceTimersByTime(1);
    await flush();
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    expect(page.fallback()).toEqual({ hidden: true, text: "" });
  });

  it("a press on the desktop after a failed Hand back leaves the Hand back hint, as that is the step left", async () => {
    const page = await connectedPage();
    await page.takeOver();
    await page.failedHandBack();
    page.pointerOnScreen();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
  });
});

describe("desktop UX round 13g: Take over shows that it is pending, and a report gets no answer after 5 s is a failure", () => {
  const TAKING_OVER_TEXT = "Taking over\u2026";
  const button = (page: FakePage) => { const node = page.nodes.get("take-over")! as FakeNode & { disabled?: boolean }; return { text: node.textContent, disabled: node.disabled === true, hidden: node.hidden }; };
  const takeOverLabel = (page: FakePage) => { page.nodes.get("take-over")!.textContent = "Take over"; };

  it("while the Take over report is in flight the button says Taking over\u2026 and is disabled; the bridge taking it restores both", async () => {
    const page = await connectedPage();
    takeOverLabel(page);
    page.holdReports = true;
    page.click("take-over");
    await flush();
    expect(button(page)).toEqual({ text: TAKING_OVER_TEXT, disabled: true, hidden: false });
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(button(page)).toEqual({ text: TAKING_OVER_TEXT, disabled: true, hidden: false });
    page.held.shift()!(true);
    await flush();
    expect(page.body.dataset.control).toBe("you");
    expect(button(page)).toEqual({ text: "Take over", disabled: false, hidden: true });
  });

  it("a refused Take over restores the label and enables the button, and shows the failure hint", async () => {
    const page = await connectedPage();
    takeOverLabel(page);
    page.holdReports = true;
    page.click("take-over");
    await flush();
    expect(button(page)).toEqual({ text: TAKING_OVER_TEXT, disabled: true, hidden: false });
    page.held.shift()!(false);
    await flush();
    expect(button(page)).toEqual({ text: "Take over", disabled: false, hidden: false });
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
  });

  it("a Take over report with no answer after 5 s is aborted and fails like any other: the error hint, and the button back", async () => {
    const page = await connectedPage();
    takeOverLabel(page);
    page.holdReports = true;
    page.click("take-over");
    await flush();
    page.holdReports = false;
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(page.hint().hidden).toBe(true);
    expect(page.signals[0]?.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    await flush();
    expect(page.signals[0]?.aborted).toBe(true);
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(button(page)).toEqual({ text: "Take over", disabled: false, hidden: false });
    expect(page.body.dataset.control).toBe("agent");
    expect(page.rfb!.viewOnly).toBe(true);
  });

  it("after the timeout the page reports the agent in control, so a bridge that took the Take over late ends where the page shows", async () => {
    const page = await connectedPage();
    page.holdReports = true;
    page.click("take-over");
    await flush();
    page.holdReports = false;
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(page.reports).toEqual(["/control:you", "/control:agent"]);
  });

  it("an answer that comes after the timeout does not apply the control, even one that says the bridge took it", async () => {
    const page = await connectedPage();
    page.holdReports = true;
    page.click("take-over");
    await flush();
    page.holdReports = false;
    const late = page.held.shift()!;
    vi.advanceTimersByTime(5_000);
    await flush();
    late(true);
    await flush();
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(page.body.dataset.control).toBe("agent");
    expect(page.rfb!.viewOnly).toBe(true);
    expect(page.nodes.get("take-over")!.hidden).toBe(false);
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
  });

  it("each try of a hand-back gets the same 5 s: with no answer at all, the page asks again after 5 + 0.25 + 5 + 0.75 + 5 s, view-only, and the Hand back failure shows once that gets none either", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.holdReports = true;
    page.click("hand-back");
    await flush();
    const agentReports = () => page.reports.filter((entry) => entry === "/control:agent").length;
    const before = agentReports();
    expect(before).toBeGreaterThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(5_249);
    expect(agentReports()).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(agentReports()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(5_749);
    expect(agentReports()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(agentReports()).toBe(before + 2);
    await vi.advanceTimersByTimeAsync(4_999);
    await flush();
    expect(page.hint().hidden).toBe(true);
    expect(agentReports()).toBe(before + 2);
    // No answer is unknown, not a failure: the person's input stays off and the page asks the bridge again at once.
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(page.hint().hidden).toBe(true);
    expect(page.rfb!.viewOnly).toBe(true);
    expect(agentReports()).toBe(before + 3);
    expect(page.signals.slice(-4).map((signal) => signal?.aborted)).toEqual([true, true, true, false]);
    // That ask gets no answer to any of its tries either: the failure shows, and the page stays view-only.
    await vi.advanceTimersByTimeAsync(15_999);
    await flush();
    expect(page.hint().hidden).toBe(true);
    expect(agentReports()).toBe(before + 5);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.rfb!.viewOnly).toBe(true);
    expect(page.signals.slice(-3).map((signal) => signal?.aborted)).toEqual([true, true, true]);
  });

  it("a hand-back try answered within 5 s is taken as before: no hint, and nothing is aborted", async () => {
    const page = await connectedPage();
    await page.takeOver();
    page.holdReports = true;
    page.click("hand-back");
    await flush();
    await vi.advanceTimersByTimeAsync(4_900);
    page.held.shift()!(true);
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.hint().hidden).toBe(true);
    expect(page.body.dataset.control).toBe("agent");
    expect(page.signals.at(-1)?.aborted).toBe(false);
  });
});

describe("desktop UX round 13g: a Take over with no answer, the focus on a failed Take over, and a press while Take over is pending", () => {
  /** Selects Take over with the focus on it and lets its report go unanswered for 5 s, while the bridge refuses hand-backs as `refuse` says. */
  async function timedOutTakeOver(page: FakePage, refuse: boolean): Promise<void> {
    page.nodes.get("take-over")!.focus();
    page.holdReports = true;
    page.click("take-over");
    await flush();
    page.holdReports = false;
    page.refuseHandBack = refuse;
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
  }

  it("a Take over with no answer whose follow-up hand-back is refused after every try shows the failed Hand back, and its hint stays", async () => {
    const page = await connectedPage();
    await timedOutTakeOver(page, true);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(page.reports).toEqual(["/control:you", "/control:agent", "/control:agent", "/control:agent"]);
    expect(page.body.dataset.control).toBe("agent");
    expect(page.rfb!.viewOnly).toBe(true);
    expect(page.nodes.get("take-over")!.hidden).toBe(true);
    expect(page.nodes.get("hand-back")!.hidden).toBe(false);
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    expect(page.active.name).toBe("hand-back");
    // The bar does not say the agent is in control (the bridge may hold the person's late Take over): it names the step left.
    expect(page.nodes.get("status-text")!.textContent).toBe("The agent may still be paused. Select Hand back to let it continue.");
    // It is the failed Hand back state: a press on the desktop leaves its hint, which stays past 60 s.
    page.pointerOnScreen();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HAND_BACK_FAILED_TEXT, error: true });
    // Hand back sends the report again, and the bridge taking it ends the failure.
    page.refuseHandBack = false;
    page.click("hand-back");
    // Until the bridge answers, the page says Handing back… on the disabled Hand back and in the bar, and does not offer Take over.
    expect(page.body.dataset.pending).toBe("hand-back");
    expect(page.nodes.get("status-text")!.textContent).toBe("Handing back… the agent will continue.");
    expect(page.nodes.get("take-over")!.hidden).toBe(true);
    expect(page.nodes.get("hand-back")!.hidden).toBe(false);
    await flush();
    expect(page.body.dataset.pending).toBeUndefined();
    expect(page.nodes.get("status-text")!.textContent).toBe("The agent is in control. Select Take over to use the desktop.");
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    expect(page.nodes.get("take-over")!.hidden).toBe(false);
    expect(page.nodes.get("hand-back")!.hidden).toBe(true);
  });

  it("a Take over with no answer whose follow-up hand-back the bridge takes shows the Take over failure, with the focus back on Take over", async () => {
    const page = await connectedPage();
    await timedOutTakeOver(page, false);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.nodes.get("take-over")!.hidden).toBe(false);
    expect(page.nodes.get("hand-back")!.hidden).toBe(true);
    expect(page.active.name).toBe("take-over");
  });

  it("a follow-up hand-back refused after every try changes nothing once the page has disconnected", async () => {
    const page = await connectedPage();
    await timedOutTakeOver(page, true);
    page.disconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    expect(page.nodes.get("hand-back")!.hidden).toBe(true);
    expect(page.nodes.get("take-over")!.hidden).toBe(true);
  });

  it("a refused Take over selected with the focus on it puts the focus back on Take over", async () => {
    const page = await connectedPage();
    page.nodes.get("take-over")!.focus();
    page.holdReports = true;
    page.click("take-over");
    await flush();
    // Disabled while pending, the button has lost the focus.
    expect(page.active.name).toBe("body");
    page.held.shift()!(false);
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.active.name).toBe("take-over");
  });

  it("a refused Take over selected with the focus elsewhere leaves the focus where it is", async () => {
    const page = await connectedPage();
    page.nodes.get("take-over")!.blur();
    expect(page.active.name).toBe("body");
    const from = page.log.length;
    await page.failedTakeOver();
    expect(page.hint()).toEqual({ hidden: false, text: TAKE_OVER_FAILED_TEXT, error: true });
    expect(page.active.name).toBe("body");
    expect(page.log.slice(from)).not.toContain("focus:take-over");
  });

  it("a press on the desktop while Take over is pending shows no click hint, and the Take over still goes through", async () => {
    const page = await connectedPage();
    page.holdReports = true;
    page.click("take-over");
    await flush();
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
    page.held.shift()!(true);
    await flush();
    expect(page.body.dataset.control).toBe("you");
    expect(page.hint()).toEqual({ hidden: true, text: "", error: false });
  });

  it("a press on the desktop after a refused Take over shows the click hint again", async () => {
    const page = await connectedPage();
    page.holdReports = true;
    page.click("take-over");
    await flush();
    page.held.shift()!(false);
    await flush();
    page.pointerOnScreen();
    await flush();
    expect(page.hint()).toEqual({ hidden: false, text: HINT_TEXT, error: false });
  });
});

describe("desktop UX round 13g: below 960 px wide the connected bar wraps instead of cutting off the note", () => {
  const NARROW = [
    'body[data-state="connected"]{display:flex;flex-direction:column}',
    'body[data-state="connected"] #status{position:relative;flex:none;height:auto;white-space:normal;overflow:visible}',
    'body[data-state="connected"] #control-note:not([hidden]){display:table;margin:4px 0 0}',
    'body[data-state="connected"] #screen{flex:1 1 0;min-height:0;height:auto;padding-top:0}',
    'body[data-state="connected"] #hints{position:static;flex:none;max-width:none;margin:0 8px}',
    "#hint,#hint-fallback{margin-top:4px;white-space:normal}"
  ].join("\n");

  it("one @media (max-width:959px) block holds exactly the narrow rules, and it is the only width query", async () => {
    const { css } = await servedPage();
    expect(css).toContain(`@media (max-width:959px){${NARROW}}\n`);
    expect(css.match(/@media \([a-z-]*width/gu)).toEqual(["@media (max-width"]);
  });

  it("the wide bar is unchanged: one 38 px line, the note cut off with an ellipsis, and the screen 38 px down", async () => {
    const { css } = await servedPage();
    expect(css).toContain('body[data-state="connected"] #status{height:38px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n');
    expect(css).toContain('body[data-state="connected"] #screen{box-sizing:border-box;padding-top:38px}\n');
    // The buttons stay fixed at the top right, and the bar keeps the room for them on its right at every width.
    expect(rule(css, "#status")).toContain("padding:9px 140px 9px 8px;");
    expect(rule(css, "#take-over,#hand-back")).toContain("position:fixed;top:4px;right:8px;");
    expect(NARROW).not.toMatch(/padding-right|padding:|#take-over|#hand-back/u);
  });

  it("the narrow note keeps the hidden rule: it applies to a shown note only, so a hidden one stays display:none", async () => {
    const { css } = await servedPage();
    expect(hiddenRule(css)).toContain("#control-note[hidden]");
    expect(NARROW).toContain("#control-note:not([hidden])");
  });
});

/** The selectors of the rule that hides elements with the hidden attribute. */
function hiddenRule(css: string): string[] {
  for (const match of css.matchAll(/([^{}]+)\{display:none\}/gu)) if (match[1]!.includes("[hidden]")) return match[1]!.trim().split(",");
  return [];
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The behaviour harness: modelled on the FakePage of desktop-ux-r13b.test.ts, with a MutationObserver, a classList and every node the page reads.

let SERVED_SCRIPT = "";
let scriptViewer: BrowserViewer | undefined;
beforeAll(async () => {
  scriptViewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  await get(scriptViewer.url);
  SERVED_SCRIPT = (await get(`http://127.0.0.1:${scriptViewer.port}/app.js`)).body;
});
afterAll(async () => { await scriptViewer?.close(); });

/** Lets every pending promise and MutationObserver delivery run. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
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

interface Record_ { readonly type: "attributes" | "childList" | "characterData"; readonly target: FakeNode; readonly attributeName?: string }
interface ObserveOptions { readonly attributes?: boolean; readonly attributeFilter?: readonly string[]; readonly childList?: boolean; readonly characterData?: boolean; readonly subtree?: boolean }

const IMPORT_LINE = 'import RFB from "/novnc/core/rfb.js";';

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
    // setAttribute queues a record every time; removeAttribute only when the attribute was there.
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
    if (this.name === "control-note") this.page.notes.push(this.text);
    // Replacing the children queues a childList record when a node was removed or added.
    if (was !== "" || this.text !== "") this.page.mutate({ type: "childList", target: this });
  }
  addEventListener(type: string, fn: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    this.listeners.push({ type, fn, capture: options === true || (typeof options === "object" && options.capture === true) });
  }
  appendChild(child: FakeNode): void { child.parent = this; this.children.push(child); }
  remove(): void { /* the spinner and the meta tags */ }
  focus(): void { this.page.log.push(`focus:${this.name}`); this.page.active = this; }
  blur(): void { this.page.log.push(`blur:${this.name}`); if (this.page.active === this) this.page.active = this.page.body; }
  dispatchEvent(event: FakeEvent): boolean {
    this.page.log.push(`dispatch:${this.name}:${event.type}`);
    this.page.fire(this, event);
    return !event.defaultPrevented;
  }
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

interface FakeObserver { readonly callback: (records: Record_[], observer: unknown) => void; readonly targets: Array<{ node: FakeNode; options: ObserveOptions }>; queue: Record_[] }

/** A page with a fake document, a fake noVNC RFB and a fake MutationObserver; `log` records what the page did, in order. */
class FakePage {
  readonly log: string[] = [];
  readonly reports: string[] = [];
  /** Every text the control note was given, in order. */
  readonly notes: string[] = [];
  readonly window: FakeNode;
  readonly document: FakeNode;
  readonly body: FakeNode;
  readonly nodes = new Map<string, FakeNode>();
  readonly observers: FakeObserver[] = [];
  canvas: FakeNode | undefined;
  rfb: { viewOnly: boolean; emit(type: string): void } | undefined;
  /** Whether the bridge refuses the next Take over reports. */
  refuseTakeOver = false;
  refuseHandBack = false;
  /** Whether the next reports wait for the test's answer, and the answers still to give, oldest first. */
  holdReports = false;
  readonly held: Array<(ok: boolean) => void> = [];
  /** The signal each report was sent with, in order. */
  readonly signals: Array<AbortSignal | undefined> = [];
  /** The document's activeElement: where focus() last moved the focus. */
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
      focus(): void { page.log.push("focus:rfb"); page.active = page.canvas!; }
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
    const window = this.window;
    const context = vm.createContext({
      document, window, Event, MouseEvent, FakeRfb, MutationObserver,
      history: { replaceState: () => undefined },
      // The page's control reports: each is recorded; a Take over is refused while `refuseTakeOver` is set, a Hand back while `refuseHandBack` is.
      // With `holdReports` set, a report's answer waits in `held` until the test gives it (true for a 2xx, false for a refusal).
      fetch: (url: string, init: { readonly body: string; readonly signal?: AbortSignal }) => {
        page.reports.push(`${url}:${init.body}`);
        // A held report is aborted as in a browser: its signal's abort rejects the fetch, and an answer given after that changes nothing.
        page.signals.push(init.signal);
        if (page.holdReports) {
          return new Promise((resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted.")));
            page.held.push((ok) => resolve({ ok }));
          });
        }
        return Promise.resolve({ ok: !(init.body === "you" && page.refuseTakeOver) && !(init.body === "agent" && page.refuseHandBack) });
      },
      location: { host: "127.0.0.1:1" },
      // The fake timers vitest installed, so the note's 3 s and the hint's 4 s are under the test's control.
      setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, AbortController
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

  connect(): void { this.rfb!.emit("connect"); }
  disconnect(): void { this.rfb!.emit("disconnect"); }
  click(id: string): void { this.fire(this.nodes.get(id)!, makeEvent("click")); }
  async takeOver(): Promise<void> {
    this.refuseTakeOver = false;
    this.click("take-over");
    await flush();
    if (this.body.dataset.control !== "you") throw new Error("Take over did not reach the page");
  }
  /** Selects Take over while the bridge refuses it, and lets the refusal come back. */
  async failedTakeOver(): Promise<void> {
    this.refuseTakeOver = true;
    this.click("take-over");
    await flush();
    this.refuseTakeOver = false;
    if (this.body.dataset.control !== "agent") throw new Error("a refused Take over changed the control");
  }
  /** Selects Hand back while the bridge refuses every try of it, and lets the tries (0, 250 and 750 ms apart) come back. */
  async failedHandBack(): Promise<void> {
    this.refuseHandBack = true;
    this.click("hand-back");
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    this.refuseHandBack = false;
  }
  chord(): void { this.fire(this.canvas!, makeEvent("keydown", { ctrlKey: true, altKey: true, shiftKey: true, code: "KeyH" })); }
  pointerOnScreen(): void { this.fire(this.canvas!, makeEvent("pointerdown", { clientX: 40, clientY: 60, buttons: 1, button: 0 })); }
  note(): { hidden: boolean; text: string } {
    const node = this.nodes.get("control-note")!;
    return { hidden: node.hidden, text: node.textContent };
  }
  hint(): { hidden: boolean; text: string; error: boolean } {
    const node = this.nodes.get("hint")!;
    return { hidden: node.hidden, text: node.textContent, error: node.classList.contains("hint-error") };
  }
  fallback(): { hidden: boolean; text: string } {
    const node = this.nodes.get("hint-fallback")!;
    return { hidden: node.hidden, text: node.textContent };
  }
}

/** A connected page with the agent in control, on vitest's fake timers. */
async function connectedPage(): Promise<FakePage> {
  vi.useFakeTimers();
  const page = new FakePage(SERVED_SCRIPT);
  page.connect();
  await flush();
  expect(page.body.dataset.control).toBe("agent");
  return page;
}
