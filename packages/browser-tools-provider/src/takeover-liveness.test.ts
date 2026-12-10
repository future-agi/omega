// DEAD-BROWSER honesty (DEEP-VERIFY defect #4): the provider must fail CLOSED — not report false success —
// when the backing browser is absent or has died. These prove the provider-level primitives the take-over
// surface is built on:
//   - canScreencast()/hasPage() are false before any page opens (no live Chromium);
//   - dispatchInput() THROWS with no live channel (so /input answers not_active, never a silent {ok} no-op);
//   - startScreencast() THROWS on an absent/dead page (so /stream downgrades to 409, never 200 + 0 frames);
//   - against a REAL Chromium killed out from under the provider, canScreencast() flips true→false and the
//     onDisconnect feed fires (the signal the session provider uses to END the window). Live case is gated on
//     the browser binary, like the other live tests.

import net from "node:net";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const BROWSER_AVAILABLE = ((): boolean => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();
// Allow the CDP disconnect event to be scheduled under a saturated full-suite
// run without weakening the liveness assertions below.
const LIVE_BROWSER_TEST_TIMEOUT_MS = 15_000;
if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn("[browser-tools-provider] SKIPPING takeover-liveness LIVE test: Playwright chromium not installed.");
}

/** A free loopback TCP port for the throwaway Chromium's remote-debugging (CDP) endpoint. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** Poll the CDP HTTP endpoint until it answers (the remote-debugging server can lag the launch by a tick). */
async function waitCdpReady(port: number, deadlineMs = 5_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) {
        return;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("CDP endpoint did not become ready in time");
}

describe("OmegaPlaywrightBrowserToolsProvider — dead/absent-page honesty (defect #4)", () => {
  it("canScreencast() and hasPage() are false before any page opens (no live Chromium)", () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider();
    expect(provider.canScreencast()).toBe(false);
    expect(provider.hasPage()).toBe(false);
  });

  it("dispatchInput() THROWS with no live screencast channel — never a silent success over a no-op", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider();
    await expect(provider.dispatchInput({ type: "mouse", action: "down", nx: 0.5, ny: 0.5 })).rejects.toThrow(
      /no live screencast channel/i
    );
  });

  it("startScreencast() THROWS on an absent/dead page (so the /stream route downgrades to 409, not 200 + 0 frames)", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider();
    await expect(provider.startScreencast({ onFrame: () => undefined })).rejects.toThrow(/not live/i);
  });
});

describe("OmegaPlaywrightBrowserToolsProvider — liveness against a REAL Chromium killed mid-flight (defect #4)", () => {
  it.skipIf(!BROWSER_AVAILABLE)(
    "canScreencast() flips true→false and onDisconnect fires when the attached browser dies (CDP link drops)",
    async () => {
      const port = await freePort();
      // A throwaway Chromium that ALSO serves CDP over the loopback port so the provider can attach to it and we
      // can kill it out from under the provider (the exact 'user closed it / it crashed' scenario).
      const real = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${port}`] });
      try {
        await waitCdpReady(port);
        const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: `http://127.0.0.1:${port}` });
        await provider.open({ url: "data:text/html,<title>live</title><h1>hi</h1>", includeScreenshot: false });

        // A live attached Chromium page IS screencast-capable.
        expect(provider.canScreencast()).toBe(true);
        expect(provider.hasPage()).toBe(true);

        let disconnects = 0;
        provider.onDisconnect(() => {
          disconnects += 1;
        });

        // Kill the backing browser (0 Chromium processes left) — the provider's CDP link drops.
        await real.close();
        await new Promise((res) => setTimeout(res, 400)); // let 'disconnected' propagate through the handler.

        // The surface is now HONEST: not screencast-capable, and the disconnect feed fired exactly once so the
        // take-over authority can end the window instead of leaving it green over a dead browser.
        expect(provider.canScreencast()).toBe(false);
        expect(provider.hasPage()).toBe(false);
        expect(disconnects).toBe(1);

        await provider.close().catch(() => undefined);
      } finally {
        await real.close().catch(() => undefined);
      }
    },
    LIVE_BROWSER_TEST_TIMEOUT_MS
  );
});
