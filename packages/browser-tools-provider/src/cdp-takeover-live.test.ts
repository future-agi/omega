// V2 INTERACTIVE-TAKEOVER — the CDP screencast + input + credential-safe human-action log against a REAL
// HEADLESS Chromium (gated like the other live tests; skipped when the browser binary isn't installed).
//
// This is THE headless proof of V2-P0→P3: with NO OS window,
//   - a take-over window opens → the CDP screencast pumps real JPEG frames OUT over the subscriber (V2-P1);
//   - a normalized-coordinate click dispatched IN drives the REAL page (a DOM effect is asserted) (V2-P2);
//   - the click lands as a credential-safe `takeover.human_action` in the append-only log (V2-P3);
//   - focusing a password field MASKS the outbound frames (no JPEG) + emits ONE `takeover.credential_masked`
//     marker + logs NO keystroke-derived entry for the typed secret (credential safety, code-enforced);
//   - endTakeover mints a receipt whose `humanActions` carries the click + the redacted credential segment,
//     and NEVER the typed text;
//   - input dispatch is REFUSED when no take-over window is open (fail-closed).

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createInMemoryBrowserArtifactSink } from "@omega/core";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { createPlaywrightBrowserSessionProvider, type TakeoverStreamFrame } from "./session-provider.js";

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
  console.warn("[browser-tools-provider] SKIPPING cdp-takeover live test: Playwright chromium not installed.");
}

// A page split top/bottom: the top half is a big click target that changes its own text (the DOM effect we
// assert a dispatched click drove); the bottom half is a large password field (focusing it triggers the mask).
const PAGE_HTML = `<!doctype html><html><head><title>V2 Takeover</title><style>
*{margin:0;box-sizing:border-box}
#target{position:absolute;top:0;left:0;width:100%;height:50%;font-size:48px}
#pw{position:absolute;top:50%;left:0;width:100%;height:50%;font-size:48px}
</style></head><body>
<button id="target" name="go" aria-label="Click Target">CLICK TARGET</button>
<input id="pw" name="password" type="password" autocomplete="current-password" placeholder="password" />
<script>document.getElementById('target').addEventListener('click',()=>{document.getElementById('target').textContent='CLICKED_OK';});</script>
</body></html>`;

// A viewport-filling surface whose mousemove handler mirrors the highest `MouseEvent.buttons` bitmask it has
// seen into a banner. This is the EXACT thing the drag-text-selection gap is about: a move during a held button
// must carry buttons:1 so Chromium treats it as a DRAG (extend selection / drag-and-drop), not a plain hover.
// Proving the page's own mousemove events see buttons:1 is deterministic (no glyph-geometry flakiness) and is
// the mechanism the browser's native selection keys off. The banner also confirms a plain hover reports 0.
const SELECT_PAGE = `<!doctype html><html><head><title>SEL</title><style>*{margin:0}
#out{position:fixed;top:0;left:0;right:0;height:12%;font-size:26px;background:#fff;z-index:9}
#pad{position:absolute;top:0;left:0;width:100%;height:1600px}
</style></head><body>
<div id="out">B:0</div>
<div id="pad"></div>
<script>
var maxB=0;
document.addEventListener('mousemove',function(e){ if(e.buttons>maxB){ maxB=e.buttons; document.getElementById('out').textContent='B:'+maxB; } });
</script>
</body></html>`;

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url?.startsWith("/select") ? SELECT_PAGE : PAGE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("CDP interactive take-over — LIVE headless Chromium", () => {
  it.skipIf(!BROWSER_AVAILABLE)(
    "streams frames OUT, drives the real page with input IN, masks credentials, and logs a credential-safe human-action trail",
    async () => {
      const pw = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
      const sink = createInMemoryBrowserArtifactSink();
      const provider = createPlaywrightBrowserSessionProvider({ page: pw, artifactSink: sink });
      const taskId = "cdp-live-1";
      try {
        await provider.ensureOpen(taskId, { protocol: "omega-agent-process-ref/v0", id: "proc-cdp" } as never);
        await pw.open({ url: `${origin}/` });
        await provider.recordNavigate(taskId, `${origin}/`, { title: await pw.pageTitle() });

        // FAIL-CLOSED: input is refused with no take-over window open (a live authed browser is not drivable).
        await expect(provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.5, ny: 0.25 })).rejects.toThrow(/takeover/i);

        // Open the take-over window and subscribe to the frame stream (V2-P1).
        await provider.startTakeover(taskId, { actor: "user", reason: "login" });
        expect(provider.canStreamTakeover(taskId)).toBe(true);
        const frames: TakeoverStreamFrame[] = [];
        const unsubscribe = await provider.subscribeTakeoverFrames(taskId, (f) => frames.push(f));
        await sleep(500); // let the first real frames paint + arrive

        // Real JPEG frames flow OUT while unmasked.
        const realFrames = frames.filter((f) => !f.masked && typeof f.base64 === "string" && f.base64.length > 0);
        expect(realFrames.length).toBeGreaterThan(0);

        // Input IN drives the REAL page: a normalized click on the top target changes its text (a DOM effect).
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "move", nx: 0.5, ny: 0.25 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.5, ny: 0.25, button: "left", clickCount: 1 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "up", nx: 0.5, ny: 0.25, button: "left", clickCount: 1 });
        await sleep(400);
        expect(await pw.pageText()).toContain("CLICKED_OK");

        // The click landed as a credential-safe human-action event (V2-P3), never a pixel/value.
        const clickEvents = (await provider.events(taskId)).filter((e) => e.kind === "takeover.human_action" && e.data["kind"] === "click");
        expect(clickEvents.length).toBeGreaterThanOrEqual(1);

        // Focus the password field → the mask engages: a single credential_masked marker + frame masking.
        const humanActionsBeforeSecret = (await provider.events(taskId)).filter((e) => e.kind === "takeover.human_action").length;
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.5, ny: 0.75, button: "left", clickCount: 1 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "up", nx: 0.5, ny: 0.75, button: "left", clickCount: 1 });
        await sleep(400);
        const maskMarkers = (await provider.events(taskId)).filter((e) => e.kind === "takeover.credential_masked");
        expect(maskMarkers.length).toBe(1);

        // Type the secret INTO the password field. Each keystroke causes a repaint → a MASKED frame (no JPEG),
        // and NO keystroke-derived human-action entry is written (zero-retention + suppression).
        const maskFromIdx = frames.length;
        for (const ch of ["h", "u", "n", "t", "e", "r", "2"]) {
          await provider.dispatchTakeoverInput(taskId, { type: "key", keyAction: "down", key: ch, text: ch });
          await provider.dispatchTakeoverInput(taskId, { type: "key", keyAction: "up", key: ch });
        }
        await sleep(500);

        const framesDuringMask = frames.slice(maskFromIdx);
        expect(framesDuringMask.length).toBeGreaterThan(0);
        expect(framesDuringMask.some((f) => f.masked)).toBe(true);
        // A masked frame NEVER carries a JPEG of the filled password field.
        expect(framesDuringMask.filter((f) => f.masked).every((f) => f.base64 === undefined)).toBe(true);
        // No new human-action entry was logged for the typed secret.
        const humanActionsAfterSecret = (await provider.events(taskId)).filter((e) => e.kind === "takeover.human_action").length;
        expect(humanActionsAfterSecret).toBe(humanActionsBeforeSecret);

        // Resume: the receipt carries the human-action trail — the click + the redacted credential segment, and
        // NEVER the typed text.
        unsubscribe();
        const receipt = await provider.endTakeover(taskId, { reason: "user resumed" });
        expect(receipt.actor).toBe("user");
        expect(receipt.humanActions.some((a) => a.kind === "click")).toBe(true);
        const credentialEntry = receipt.humanActions.find((a) => a.kind === "credential_masked");
        expect(credentialEntry?.redacted).toBe(true);
        const serialized = JSON.stringify(receipt.humanActions);
        expect(serialized).not.toContain("hunter2");
        expect(serialized).not.toContain("hunter");
      } finally {
        await pw.close();
      }
    },
    45_000
  );

  it.skipIf(!BROWSER_AVAILABLE)(
    "delivers a CONTINUOUS cadence on a STATIC page (the heartbeat keeps frames flowing, not one-then-frozen)",
    async () => {
      const pw = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
      const sink = createInMemoryBrowserArtifactSink();
      // A brisk heartbeat so the assertion window is short + deterministic (~20fps floor).
      const provider = createPlaywrightBrowserSessionProvider({ page: pw, artifactSink: sink, takeoverHeartbeatMs: 50 });
      const taskId = "cdp-cadence-1";
      try {
        await provider.ensureOpen(taskId, { protocol: "omega-agent-process-ref/v0", id: "proc-cad" } as never);
        await pw.open({ url: `${origin}/` });
        await provider.recordNavigate(taskId, `${origin}/`);
        await provider.startTakeover(taskId, { actor: "user", reason: "login" });

        // Record the arrival time of every unmasked frame over a 1s window on a page that NEVER changes.
        const arrivals: number[] = [];
        const unsubscribe = await provider.subscribeTakeoverFrames(taskId, (f) => {
          if (!f.masked) arrivals.push(Date.now());
        });
        await sleep(1_000);
        unsubscribe();

        // On a static page the raw CDP screencast would emit ~1 frame then go silent. The heartbeat means many
        // frames flow across the second — the panel shows a live surface, not a frozen first paint.
        expect(arrivals.length).toBeGreaterThanOrEqual(8);

        // And the cadence is CONTINUOUS: no long silent gap between consecutive frames.
        const gaps: number[] = [];
        for (let i = 1; i < arrivals.length; i += 1) gaps.push(arrivals[i]! - arrivals[i - 1]!);
        const maxGap = Math.max(...gaps);
        const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        // eslint-disable-next-line no-console
        console.log(`[cdp-cadence] static-page frames=${arrivals.length} avgGap=${avgGap.toFixed(0)}ms maxGap=${maxGap}ms`);
        expect(maxGap).toBeLessThan(400); // never freezes for ~half a second
      } finally {
        await pw.close();
      }
    },
    30_000
  );

  it.skipIf(!BROWSER_AVAILABLE)(
    "a held-button drag delivers the CDP `buttons` bitmask to the page's mousemove (a drag, not a hover)",
    async () => {
      const pw = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
      const provider = createPlaywrightBrowserSessionProvider({ page: pw, artifactSink: createInMemoryBrowserArtifactSink() });
      const taskId = "cdp-drag-1";
      try {
        await provider.ensureOpen(taskId, { protocol: "omega-agent-process-ref/v0", id: "proc-drag" } as never);
        await pw.open({ url: `${origin}/select` });
        await provider.recordNavigate(taskId, `${origin}/select`);
        await provider.startTakeover(taskId, { actor: "user", reason: "select" });
        const unsubscribe = await provider.subscribeTakeoverFrames(taskId, () => undefined);
        await sleep(300);

        // Plain hover (no button held) → the page's mousemove sees buttons:0.
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "move", nx: 0.2, ny: 0.3 });
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "move", nx: 0.8, ny: 0.6 });
        await sleep(150);
        expect(await pw.pageText()).toContain("B:0");

        // Press and DRAG: down, then moves with the LEFT button HELD → the page's mousemove now sees buttons:1.
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "down", nx: 0.2, ny: 0.3, button: "left", clickCount: 1 });
        for (const [nx, ny] of [[0.35, 0.35], [0.5, 0.45], [0.65, 0.55], [0.8, 0.6]] as const) {
          await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "move", nx, ny });
          await sleep(30);
        }
        await provider.dispatchTakeoverInput(taskId, { type: "mouse", action: "up", nx: 0.8, ny: 0.6, button: "left", clickCount: 1 });
        await sleep(200);
        expect(await pw.pageText()).toContain("B:1");

        unsubscribe();
        await provider.endTakeover(taskId, { reason: "done" });
      } finally {
        await pw.close();
      }
    },
    30_000
  );
});
