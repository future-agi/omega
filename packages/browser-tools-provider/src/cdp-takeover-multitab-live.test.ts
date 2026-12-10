// V2.1 MULTI-TAB — THE headless proof that the interactive take-over is a real, full browser: multiple tabs,
// a re-pointing screencast+input, followed popups, working navigation, and a per-active-tab credential mask —
// all against a REAL HEADLESS Chromium (gated like the other live tests; skipped when the binary isn't there).
//
// Proves, with NO OS window:
//   - open a SECOND tab (control `new`) → the strip grows + the new tab is active, and frames now stamp the
//     new target's id + url (the screencast re-pointed);
//   - INPUT follows the active tab: a click drives the NEW tab's DOM, not the old one, and switching back
//     drives the OLD tab again (the strong proof the CDP session physically moved);
//   - a POPUP the page itself opens (`target=_blank`) appears in the strip and AUTO-ACTIVATES (the screencast
//     follows the OAuth-style window the human never explicitly opened);
//   - navigate / back on the active tab work;
//   - closing the ACTIVE tab activates a neighbor;
//   - the credential mask still holds on the ACTIVE tab (a focused password field masks its frames + emits one
//     marker), even with tab state piggy-backed on every frame.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createInMemoryBrowserArtifactSink } from "@omega/core";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { createPlaywrightBrowserSessionProvider, type BrowserTabInfo, type TakeoverStreamFrame } from "./session-provider.js";

const BROWSER_AVAILABLE = ((): boolean => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();
if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn("[browser-tools-provider] SKIPPING multi-tab live test: Playwright chromium not installed.");
}

// Tab 1 ("/"): a top click-target that changes its own text; a middle full-width link that opens a popup
// (target=_blank); a bottom password field (focusing it triggers the mask). Tab 2 ("/two"): its own
// click-target. The popup ("/popup"): a distinctly-titled page.
const FAVICON_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const PAGE_ONE = `<!doctype html><html><head><title>ONE</title><link rel="icon" href="${FAVICON_URI}"><style>
*{margin:0;box-sizing:border-box}
#t1{position:absolute;top:0;left:0;width:100%;height:40%;font-size:40px}
#pop{position:absolute;top:40%;left:0;width:100%;height:30%;font-size:40px;display:flex;align-items:center;justify-content:center;background:#eee}
#pw{position:absolute;top:70%;left:0;width:100%;height:30%;font-size:40px}
</style></head><body>
<button id="t1" name="go1" aria-label="Target One">TARGET_ONE</button>
<a id="pop" href="/popup" target="_blank">OPEN_POPUP</a>
<input id="pw" name="password" type="password" autocomplete="current-password" placeholder="password" />
<script>document.getElementById('t1').addEventListener('click',()=>{document.getElementById('t1').textContent='CLICKED_ONE';});</script>
</body></html>`;

const PAGE_TWO = `<!doctype html><html><head><title>TWO</title><style>*{margin:0}#t2{width:100%;height:100vh;font-size:40px}</style></head><body>
<button id="t2" name="go2" aria-label="Target Two">TARGET_TWO</button>
<script>document.getElementById('t2').addEventListener('click',()=>{document.getElementById('t2').textContent='CLICKED_TWO';});</script>
</body></html>`;

const PAGE_POPUP = `<!doctype html><html><head><title>POPUP</title></head><body><h1>POPUP_PAGE</h1></body></html>`;

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    // A deliberately-slow page so a loading state + a Stop are observable (the body arrives ~700ms late).
    if (req.url?.startsWith("/slow")) {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><head><title>SLOW</title></head><body><h1>SLOW_PAGE</h1></body></html>`);
      }, 700);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url?.startsWith("/two")) res.end(PAGE_TWO);
    else if (req.url?.startsWith("/popup")) res.end(PAGE_POPUP);
    else res.end(PAGE_ONE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Polls until `holds` is true or `timeoutMs` passes, and says which: a state is waited for, never guessed by a fixed sleep. */
const waitUntil = async (holds: () => boolean, timeoutMs = 15_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!holds() && Date.now() < deadline) await sleep(25);
  return holds();
};
const byUrlSuffix = (tabs: readonly BrowserTabInfo[], suffix: string): BrowserTabInfo | undefined =>
  tabs.find((t) => t.url.endsWith(suffix));

describe("CDP MULTI-TAB take-over — LIVE headless Chromium", () => {
  it.skipIf(!BROWSER_AVAILABLE)(
    "opens/switches/closes tabs, follows a popup, navigates, and keeps the mask per active tab — the full browser",
    async () => {
      const pw = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
      const provider = createPlaywrightBrowserSessionProvider({ page: pw, artifactSink: createInMemoryBrowserArtifactSink() });
      const taskId = "cdp-multitab-1";
      try {
        await provider.ensureOpen(taskId, { protocol: "omega-agent-process-ref/v0", id: "proc-mt" } as never);
        await pw.open({ url: `${origin}/` });
        await provider.recordNavigate(taskId, `${origin}/`, { title: await pw.pageTitle() });

        // FAIL-CLOSED: tab control is refused with no take-over window open.
        await expect(provider.controlTakeoverTabs(taskId, { action: "list" })).rejects.toThrow(/takeover/i);

        await provider.startTakeover(taskId, { actor: "user", reason: "login" });
        const frames: TakeoverStreamFrame[] = [];
        const unsubscribe = await provider.subscribeTakeoverFrames(taskId, (f) => frames.push(f));
        await sleep(400);

        // One tab to start; frames stamp its id + url.
        const listed = await provider.controlTakeoverTabs(taskId, { action: "list" });
        expect(listed.tabs.length).toBe(1);
        const tab1Id = listed.tabs[0]!.id;
        expect(frames.at(-1)?.activeTabId).toBe(tab1Id);

        // ── OPEN A SECOND TAB → the screencast re-points; INPUT now drives TAB 2's DOM. ──
        const afterNew = await provider.controlTakeoverTabs(taskId, { action: "new", url: `${origin}/two` });
        expect(afterNew.tabs.length).toBe(2);
        const tab2 = byUrlSuffix(afterNew.tabs, "/two")!;
        expect(tab2.active).toBe(true);
        await sleep(400);
        // Frames now reflect the NEW target (the re-point is observable on the stream).
        expect(frames.at(-1)?.activeTabId).toBe(tab2.id);
        expect(frames.at(-1)?.url?.endsWith("/two")).toBe(true);

        // Drive tab 2: a click changes ITS button text (proves input physically re-pointed to tab 2).
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "up", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 });
        await sleep(300);
        expect(await pw.pageText()).toContain("CLICKED_TWO");

        // ── SWITCH BACK to tab 1 → input drives the OLD tab again. ──
        await provider.controlTakeoverTabs(taskId, { action: "activate", id: tab1Id });
        await sleep(300);
        const backText = await pw.pageText();
        expect(backText).toContain("TARGET_ONE");
        expect(backText).not.toContain("CLICKED_TWO");
        expect(frames.at(-1)?.activeTabId).toBe(tab1Id);

        // ── FOLLOW A POPUP: click the target=_blank link on tab 1 → a new tab appears + AUTO-ACTIVATES. ──
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.5, ny: 0.55, button: "left", clickCount: 1 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "up", nx: 0.5, ny: 0.55, button: "left", clickCount: 1 });
        await sleep(700);
        const afterPopup = await provider.controlTakeoverTabs(taskId, { action: "list" });
        expect(afterPopup.tabs.length).toBe(3);
        const popup = byUrlSuffix(afterPopup.tabs, "/popup");
        expect(popup).toBeDefined();
        expect(popup!.active).toBe(true); // the screencast followed the popup the page opened
        await sleep(200);
        expect(frames.at(-1)?.activeTabId).toBe(popup!.id);

        // ── NAVIGATE + BACK on the active (popup) tab. ──
        await provider.controlTakeoverTabs(taskId, { action: "navigate", url: `${origin}/two` });
        await sleep(300);
        expect((await provider.controlTakeoverTabs(taskId, { action: "list" })).tabs.find((t) => t.active)!.url.endsWith("/two")).toBe(true);
        await provider.controlTakeoverTabs(taskId, { action: "back" });
        await sleep(300);
        expect((await provider.controlTakeoverTabs(taskId, { action: "list" })).tabs.find((t) => t.active)!.url.endsWith("/popup")).toBe(true);

        // ── CLOSE the ACTIVE tab → a neighbor activates. ──
        const activeBeforeClose = (await provider.controlTakeoverTabs(taskId, { action: "list" })).tabs.find((t) => t.active)!;
        const afterClose = await provider.controlTakeoverTabs(taskId, { action: "close", id: activeBeforeClose.id });
        expect(afterClose.tabs.length).toBe(2);
        expect(afterClose.tabs.some((t) => t.active)).toBe(true);
        expect(afterClose.tabs.find((t) => t.id === activeBeforeClose.id)).toBeUndefined();

        // ── The credential MASK still holds on the active tab. Switch to tab 1, focus its password field. ──
        await provider.controlTakeoverTabs(taskId, { action: "activate", id: tab1Id });
        await sleep(300);
        const maskFromIdx = frames.length;
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.5, ny: 0.85, button: "left", clickCount: 1 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "up", nx: 0.5, ny: 0.85, button: "left", clickCount: 1 });
        await sleep(400);
        const maskMarkers = (await provider.events(taskId)).filter((e) => e.kind === "takeover.credential_masked");
        expect(maskMarkers.length).toBe(1);
        const framesDuringMask = frames.slice(maskFromIdx);
        expect(framesDuringMask.some((f) => f.masked)).toBe(true);
        // A masked frame still carries NO JPEG (even though tab metadata is stamped on it).
        expect(framesDuringMask.filter((f) => f.masked).every((f) => f.base64 === undefined)).toBe(true);
        // …and it still carries the active tab id so the strip stays live during credential entry.
        expect(framesDuringMask.find((f) => f.masked)?.activeTabId).toBe(tab1Id);

        unsubscribe();
        const receipt = await provider.endTakeover(taskId, { reason: "resumed" });
        expect(receipt.actor).toBe("user");
      } finally {
        await pw.close();
      }
    },
    60_000
  );

  it.skipIf(!BROWSER_AVAILABLE)(
    "captures a real favicon, streams loading start→done, flips canGoBack after a navigation, and Stop aborts a load",
    async () => {
      const pw = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
      const provider = createPlaywrightBrowserSessionProvider({ page: pw, artifactSink: createInMemoryBrowserArtifactSink() });
      const taskId = "cdp-complete-1";
      try {
        await provider.ensureOpen(taskId, { protocol: "omega-agent-process-ref/v0", id: "proc-c" } as never);
        await pw.open({ url: `${origin}/` });
        await provider.recordNavigate(taskId, `${origin}/`, { title: await pw.pageTitle() });
        await provider.startTakeover(taskId, { actor: "user", reason: "login" });
        const frames: TakeoverStreamFrame[] = [];
        const unsubscribe = await provider.subscribeTakeoverFrames(taskId, (f) => frames.push(f));
        expect(await waitUntil(() => frames.length > 0)).toBe(true);

        // ── FAVICON: the real <link rel="icon"> data URI is captured onto the tab (not a generic globe). ──
        const listed = await provider.controlTakeoverTabs(taskId, { action: "list" });
        expect(listed.tabs[0]!.favicon).toBe(FAVICON_URI);

        // At the newest history entry Forward is unavailable (there is nowhere ahead to go).
        expect(frames.at(-1)?.canGoForward).toBe(false);

        // ── LOADING: kick off a SLOW navigation without awaiting; a frame mid-flight stamps loading:true. ──
        const sinceNavigate = frames.length;
        const navPromise = provider.controlTakeoverTabs(taskId, { action: "navigate", url: `${origin}/slow` });
        expect(await waitUntil(() => frames.slice(sinceNavigate).some((f) => f.loading === true))).toBe(true);

        // ── STOP: abort the in-flight load → loading flips to false (the Stop→Reload swap). ──
        await provider.controlTakeoverTabs(taskId, { action: "stop" });
        await navPromise.catch(() => undefined);
        expect(await waitUntil(() => frames.at(-1)?.loading === false)).toBe(true);

        // ── HISTORY: navigate somewhere real, then Back → canGoForward becomes available. ──
        await provider.controlTakeoverTabs(taskId, { action: "navigate", url: `${origin}/two` });
        expect(await waitUntil(() => frames.at(-1)?.canGoBack === true)).toBe(true);
        await provider.controlTakeoverTabs(taskId, { action: "back" });
        expect(await waitUntil(() => frames.at(-1)?.canGoForward === true)).toBe(true);

        unsubscribe();
        await provider.endTakeover(taskId, { reason: "resumed" });
      } finally {
        await pw.close();
      }
    },
    60_000
  );
});
