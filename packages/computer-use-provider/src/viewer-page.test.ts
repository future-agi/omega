import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/** The page the viewer serves: its markup, style and script, read from a bridge that tunnels to `cat`. */
const open: BrowserViewer[] = [];

afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedPage(): Promise<{ html: string; css: string; script: string }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(viewer);
  const base = `http://127.0.0.1:${viewer.port}`;
  const html = (await get(viewer.url)).body;
  return { html, css: (await get(`${base}/viewer.css`)).body, script: (await get(`${base}/app.js`)).body };
}

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  const start = css.indexOf(`${selector}{`);
  if (start < 0) return "";
  return css.slice(start, css.indexOf("}", start));
}

describe("the closed state of the viewer page", () => {
  it("dims the canvas, blocks its pointer and centres the status over the viewport", async () => {
    const { css } = await servedPage();
    const screen = rule(css, 'body[data-state="closed"] #screen');
    expect(screen).toMatch(/opacity:\s*\.35/u);
    expect(screen).toContain("pointer-events:none");
    const status = rule(css, 'body[data-state="closed"] #status');
    expect(status).toContain("translate(-50%,-50%)");
    expect(status).toContain("position:fixed");
  });

  it("announces status changes to screen readers", async () => {
    const { html } = await servedPage();
    expect(html).toMatch(/<div id="status" role="status" aria-live="polite">/u);
  });

  it("says one sentence for every disconnect and lets go of the keyboard", async () => {
    const { script } = await servedPage();
    expect(script).toContain("This viewer has closed or lost its connection to the desktop. Ask your code or the agent for a new viewer link.");
    expect(script).not.toContain("Open a new viewer from your code");
    expect(script).not.toContain("detail.clean");
    expect(script).toContain('document.body.dataset.state = "closed"');
    expect(script).toMatch(/try \{ rfb\.blur\(\); \} catch/u);
  });
});

describe("the control indicator of the viewer page", () => {
  it("tells the person whether the agent or they hold the desktop, and moves control only with the Take over and Hand back buttons", async () => {
    const { script, css } = await servedPage();
    expect(script).toContain("The agent is in control. Select Take over to use the desktop.");
    expect(script).toContain("You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.");
    expect(script).toContain('takeOver.addEventListener("click", () => setControl("you"))');
    expect(script).toContain('handBack.addEventListener("click", () => setControl("agent"))');
    expect(script).toContain("rfb.viewOnly = !you;");
    expect(script).toContain("rfb.blur");
    expect(script).not.toContain("focusin");
    expect(script).not.toContain("focusout");
    expect(script).not.toContain("Escape");
    expect(css).toContain('body[data-control="you"]');
    expect(css).toContain('body[data-control="agent"]');
  });
});
