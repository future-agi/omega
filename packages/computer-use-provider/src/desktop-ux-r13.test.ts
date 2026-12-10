import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { waitForStillScreen, waitForWindowTitle } from "./desktop-wait.js";
import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { get } from "./viewer.test-support.js";

/**
 * Desktop UX round 13: an explicit Take over / Hand back in the viewer, a 1:1 picture, one wording style, one page background
 * and a tidier build output. The live half of each item is in viewer-browser.docker.test.ts.
 */
const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});

async function servedPage(): Promise<{ html: string; css: string; script: string; viewer: BrowserViewer }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(viewer);
  const base = `http://127.0.0.1:${viewer.port}`;
  const html = (await get(viewer.url)).body;
  return { html, css: (await get(`${base}/viewer.css`)).body, script: (await get(`${base}/app.js`)).body, viewer };
}

describe("desktop UX round 13 item 1: an explicit Take over and Hand back", () => {
  it("the page has a Take over and a Hand back button, both real buttons with a label, hidden until the desktop connects", async () => {
    const { html } = await servedPage();
    expect(html).toMatch(/<button id="take-over" type="button" hidden>Take over<\/button>/u);
    expect(html).toMatch(/<button id="hand-back" type="button" aria-keyshortcuts="Control\+Alt\+Shift\+H" title="Hand back \(Ctrl\+Alt\+Shift\+H\)" hidden>Hand back<\/button>/u);
    // Neither button carries an aria-label, so its accessible name is its visible label, "Take over" or "Hand back".
    for (const id of ["take-over", "hand-back"]) {
      const button = new RegExp(`<button id="${id}"[^>]*>([^<]*)</button>`, "u").exec(html);
      expect(button?.[0]).not.toContain("aria-label");
      expect(button?.[1]).toBe(id === "take-over" ? "Take over" : "Hand back");
    }
    // Neither button is inside the live status region, so pressing one does not read the whole bar again.
    const status = /<div id="status"[^>]*>.*?<\/div>/su.exec(html)?.[0] ?? "";
    expect(status).not.toContain("<button");
  });

  it("the buttons show a visible focus ring for the keyboard", async () => {
    const { css } = await servedPage();
    expect(css).toMatch(/#take-over:focus-visible,#hand-back:focus-visible\{outline:3px solid #fff;outline-offset:2px\}/u);
  });

  it("the desktop starts view-only: a click on the canvas sends nothing and shows a hint that points at the button", async () => {
    const { html, script } = await servedPage();
    expect(script).toMatch(/rfb\.viewOnly = true;/u);
    expect(script.indexOf("rfb.viewOnly = true;")).toBeLessThan(script.indexOf('addEventListener("connect"'));
    expect(html).toMatch(/<div id="hints"><div id="hint" role="status" aria-live="polite" hidden><\/div>/u);
    expect(script).toContain('const HINT_TEXT = "Select Take over (top right) to use the desktop yourself.";');
    // Control follows the buttons, not where the keyboard focus is.
    expect(script).not.toMatch(/addEventListener\("focus(in|out)"/u);
  });

  it("Escape is not handled by the page: it reaches the desktop like any other key", async () => {
    const { script } = await servedPage();
    expect(script).not.toContain("Escape");
    // The one key listener the page has is the Ctrl+Alt+Shift+H hand-back chord; it lets every other key through.
    expect(script.split('addEventListener("keydown"').length - 1).toBe(1);
    expect(script).toContain('!event.ctrlKey || !event.altKey || !event.shiftKey || event.code !== "KeyH") return;');
  });
});

describe("desktop UX round 13 item 2: a crisp 1:1 picture", () => {
  it("noVNC draws the framebuffer at its own size at 960 px and wider, and scales it to fit only below 960 px (round 13i)", async () => {
    const { script } = await servedPage();
    // 1:1 is set first; then the narrow query alone switches noVNC's scaling, at the start and on each change. Nothing sets it on for every width.
    expect(script).toMatch(/rfb\.scaleViewport = false;/u);
    const query = script.indexOf('const narrow = window.matchMedia?.("(max-width: 959px)");');
    expect(query).toBeGreaterThan(script.indexOf("rfb.scaleViewport = false;"));
    expect(script.indexOf("rfb.scaleViewport = narrow.matches")).toBeGreaterThan(query);
    expect(script).toMatch(/narrow\.(addEventListener\("change", |addListener\(|onchange = )/u);
    expect(script).not.toMatch(/scaleViewport = true/u);
    expect(script).toMatch(/rfb\.clipViewport = false;/u);
  });

  it("the connected picture sits below the status bar and scrolls when the window is smaller", async () => {
    const { css } = await servedPage();
    expect(css).toContain('body[data-state="connected"] #screen{box-sizing:border-box;padding-top:38px}');
  });
});

describe("desktop UX round 13 item 3: one wording style", () => {
  const NEXT = "Ask your code or the agent for a new viewer link.";

  it("the closed and the used card end with the same next step", async () => {
    const { script, viewer } = await servedPage();
    expect(script).toContain(`status.textContent = "This viewer has closed or lost its connection to the desktop. ${NEXT}";`);
    expect(script).not.toContain("Open a new viewer from your code");
    const used = (await get(viewer.url)).body;
    expect(/<p id="gone">([^<]*)<\/p>/u.exec(used)?.[1]?.endsWith(NEXT)).toBe(true);
  });

  it("the used page is one byte-identical body for a used, an unissued, a mistyped, an empty and an expired token", async () => {
    const { viewer } = await servedPage();
    const base = `http://127.0.0.1:${viewer.port}`;
    const bodies = [
      await get(viewer.url),
      await get(`${base}/v/${"A".repeat(32)}`),
      await get(`${viewer.url}x`),
      await get(`${base}/v/`)
    ];
    const short = await openBrowserViewer({ password: "Abcd2345", tokenTtlMs: 1, spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
    open.push(short);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const expired = await get(short.url);
    for (const reply of [...bodies, expired]) {
      expect(reply.status).toBe(404);
      expect(reply.body).toBe(bodies[0]!.body);
    }
  });

  it("the status bar says who is in control once: no 'Agent •' or 'You •' prefix before the sentence", async () => {
    const { css } = await servedPage();
    expect(css).not.toMatch(/content:"(Agent|You) /u);
    expect(css).not.toMatch(/data-control="(agent|you)"\] #status::before/u);
  });

  it("a waitForWindow timeout ends with a next step", async () => {
    const error = await waitForWindowTitle(async () => [], "Terminal", { timeoutMs: 40, intervalMs: 5 }).then(() => undefined, (cause: unknown) => cause as Error & { reason?: string });
    expect(error?.reason).toBe("wait_timeout");
    expect(error?.message).toBe('no window titled "Terminal" appeared within 40 ms. Check the app started, or raise timeoutMs.');
  });

  it("a waitForStill timeout ends with a next step", async () => {
    let frame = 0;
    const changing = async () => new Uint8Array([frame++ & 0xff]);
    const error = await waitForStillScreen(changing, { timeoutMs: 40, stableMs: 20, intervalMs: 5 }).then(() => undefined, (cause: unknown) => cause as Error & { reason?: string });
    expect(error?.reason).toBe("wait_timeout");
    expect(error?.message).toBe("the screen did not stay still for 20 ms within 40 ms. Check that nothing on the screen keeps changing, or raise timeoutMs.");
  });
});

describe("desktop UX round 13 item 4: the connecting page has the same background as the used and closed pages", () => {
  it("noVNC's own screen layer takes the page colour, so nothing lighter sits behind the card", async () => {
    const { script, css } = await servedPage();
    expect(script).toMatch(/rfb\.background = "#1e1e1e";/u);
    expect(script.indexOf('rfb.background = "#1e1e1e";')).toBeLessThan(script.indexOf('addEventListener("connect"'));
    expect(css).toContain("html,body{margin:0;height:100%;background:#1e1e1e;");
  });
});

describe("desktop UX round 13 item 5: build output polish", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-r13-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  let counter = 0;
  const stubBin = (name: string, body: string): string => {
    counter += 1;
    const bin = mkdtempSync(path.join(scratch, `bin${counter}-`));
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
    return bin;
  };
  const buildWith = (size: string): string => {
    const bin = stubBin("docker", ['case "$1" in', "  build) echo sha256:0123 ;;", `  image) echo ${size} ;;`, "esac"].join("\n"));
    const result = spawnSync("sh", [path.join(root, "docker", "computer-use", "build.sh")], { cwd: scratch, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    expect(result.status).toBe(0);
    return result.stdout.split("\n")[0]!;
  };

  it("build.sh puts a space between the image size and its unit", () => {
    expect(buildWith("470MB")).toBe("Built omega-computer-use:local (470 MB)");
    expect(buildWith("1.2GB")).toBe("Built omega-computer-use:local (1.2 GB)");
    expect(buildWith("512kB")).toBe("Built omega-computer-use:local (512 kB)");
    expect(buildWith("900B")).toBe("Built omega-computer-use:local (900 B)");
  });

  it("build-computer-use.sh prints the esbuild note after the Building line", () => {
    const cwd = mkdtempSync(path.join(scratch, "tree-"));
    const dir = path.join(cwd, "node_modules", ".pnpm", "esbuild@0.25.12", "node_modules", "esbuild", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "esbuild"), "#!/usr/bin/env node\nrequire('../install.js')\n");
    const bin = stubBin("pnpm", "exit 0");
    const tmp = mkdtempSync(path.join(scratch, "tmp-"));
    const result = spawnSync("sh", [path.join(root, "scripts", "build-computer-use.sh")], { cwd, encoding: "utf8", env: { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n").slice(0, 2)).toEqual([
      "Building the computer-use provider and what it depends on (about a minute on first build)",
      "Note: pnpm's 'Ignored build scripts: esbuild' message is safe to ignore; esbuild ships a prebuilt binary."
    ]);
  });
});

describe("desktop UX round 13 review follow-ups: a keyboard way back, no stuck keys, a one-line bar", () => {
  it("Ctrl+Alt+Shift+H hands back from the keyboard, and the Hand back button names the shortcut", async () => {
    const { html, script } = await servedPage();
    expect(html).toContain('<button id="hand-back" type="button" aria-keyshortcuts="Control+Alt+Shift+H" title="Hand back (Ctrl+Alt+Shift+H)" hidden>Hand back</button>');
    expect(script).toMatch(/document\.addEventListener\("keydown", \(event\) => \{\n  if \(document\.body\.dataset\.control !== "you" \|\| !event\.ctrlKey \|\| !event\.altKey \|\| !event\.shiftKey \|\| event\.code !== "KeyH"\) return;/u);
    expect(script).not.toContain("Escape");
  });

  it("keys still held when the person hands back are released on the desktop before the viewer turns view-only", async () => {
    const { script } = await servedPage();
    const release = script.indexOf('window.dispatchEvent(new Event("blur"));');
    expect(release).toBeGreaterThan(0);
    // Round 13i: the hand-back turns the viewer view-only at its start, before its report, and the release comes first.
    const viewOnly = script.indexOf("rfb.viewOnly = true;", release);
    expect(viewOnly).toBeGreaterThan(release);
    expect(script.slice(release, viewOnly)).not.toContain("report(");
    expect(script.indexOf('report("agent")', viewOnly)).toBeGreaterThan(viewOnly);
  });

  it("the connected status bar stays one line tall, so the 38px offset of the picture holds in a narrow window", async () => {
    const { css } = await servedPage();
    expect(css).toContain('body[data-state="connected"] #status{height:38px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}');
  });
});
