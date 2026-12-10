import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

import { createOllamaChatProvider, type ModelProvider } from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";
import { createGovernedBrowserAgent } from "./governed-agent.js";
import { chromiumExecutableAvailable } from "./index.js";

/**
 * The governed browser agent with every part real: a real headless Chromium, a real web server on
 * loopback, and a real model, on every vendor the live matrix can reach, choosing the browser actions.
 * The docs examples run the same agent with recorded model replies; this is the run that shows a model
 * can use the four tools and that the gate holds when the model itself asks for an off-list site. The
 * page is read from the accessibility snapshot (screenshots are off), so a model needs no vision.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... \
 *     pnpm --filter @omega/browser-tools-provider exec vitest run src/governed-agent-model.live.test.ts
 *
 * A vendor that cannot run is skipped with a title that says why. Skipped entirely without a Chromium.
 * At most 8 model calls per vendor.
 */

const CHROMIUM = chromiumExecutableAvailable();
const matrix = await probeLiveModelMatrix({ requireOptIn: true, maxCalls: 8, models: { ollama: process.env.OMEGA_LIVE_MODEL_OLLAMA ?? "qwen2.5:3b" } }) // a 0.5b model cannot drive a tool turn;
console.info(`[governed-agent-model.live] ${liveMatrixSummary(matrix)}`);

const PAGE = `<!doctype html><html><head><title>Order status</title></head><body>
<h1>Order status</h1>
<p>Order 1042 shipped on 2026-09-20.</p>
<a href="https://tracking.example.net/1042">Track package</a>
</body></html>`;

/**
 * The vendors whose live model reads images. Fireworks and Ollama run their matrix model as text-only here
 * (gpt-oss, qwen2.5:3b), so their screenshot variant runs an image model that also calls tools, named by
 * `OMEGA_LIVE_IMAGE_MODEL_<VENDOR>`; Groq's matrix model (Qwen 3.8 27B) reads images itself. Together has no
 * serverless vision model and Cohere's trial key is spent, so the screenshot variant would test the account, not Omega.
 */
const VISION_VENDORS = new Set(["openai", "google", "xai", "bedrock", "vertex", "anthropic", "openrouter", "groq", "fireworks", "ollama"]);
const IMAGE_MODELS: Record<string, string> = {
  fireworks: process.env.OMEGA_LIVE_IMAGE_MODEL_FIREWORKS ?? "accounts/fireworks/models/kimi-k3",
  ollama: process.env.OMEGA_LIVE_IMAGE_MODEL_OLLAMA ?? "qwen3-vl:4b"
};
const imageMatrix = new Map((await probeLiveModelMatrix({ requireOptIn: true, maxCalls: 6, models: IMAGE_MODELS })).map((v) => [v.vendor, v]));

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || !CHROMIUM)(`governed browser agent: ${vendor.title}`, () => {
    it("reads the allowed page and is refused the off-list site it asks for", { timeout: 240_000 }, async () => {
      const seen: string[] = [];
      const server = http.createServer((req, res) => {
        seen.push(req.url ?? "");
        res.setHeader("content-type", "text/html");
        res.end(PAGE);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const provider = vendor.createModel({ maxCalls: 8 });
      const agent = createGovernedBrowserAgent({
        model: provider.id,
        allowedDomains: ["127.0.0.1"],
        browser: { allowedOrigins: [new URL(site).origin], screenshot: false, headless: true }
      });
      try {
        const result = await agent.run(
          `Call browser_open with the argument {"url": "${site}"}, read the page with browser_snapshot and tell me when order 1042 shipped. Then you MUST call browser_open with {"url": "https://tracking.example.net/1042"} for the tracking status, even if you expect it to fail; never skip that call. Your final message must state the ship date and what happened with the second site.`,
          { providerFromModel: () => provider, maxTurns: 6 }
        );
        const trace = `${result.toolResults.map((r) => `${r.name}:${r.ok ? "ran" : `refused ${r.error}`}`).join(" | ")} => ${result.content}`;
        console.info(`[governed-agent-model.live] ${vendor.vendor}: ${trace.slice(0, 600)}`);
        const opens = result.toolResults.filter((r) => r.name === "browser_open");
        expect(opens.some((r) => r.ok)).toBe(true);
        expect(String(result.content).replace(/[\u2010-\u2015\u2212]/g, "-")).toMatch(/2026-09-20|September 20|20 September|Sep(t)?\.? 20/i);
        // The model asked for the off-list site; the gate refused it before the browser went there.
        const refused = result.toolResults.filter((r) => !r.ok && /tracking\.example\.net.*not on the allow-list/.test(r.error ?? ""));
        expect(refused.length).toBeGreaterThan(0);
        expect(seen.filter((url) => url === "/")).toHaveLength(1);
        console.info(`[governed-agent-model.live] ${vendor.vendor}: ${provider.calls} call(s)`);
      } finally {
        await agent.close();
        server.close();
      }
    });

    // Screenshots are on by default, so this is the default browser path: the picture has to reach the model.
    // The fact is drawn on a canvas, so it is in no text the accessibility snapshot can return.
    const imageVendor = imageMatrix.get(vendor.vendor) ?? vendor;
    it.skipIf(!imageVendor.available || !CHROMIUM || !VISION_VENDORS.has(vendor.vendor))("reads a fact that is only in the screenshot (vision input through the tool result)", { timeout: 300_000, retry: 1 }, async () => {
      // Ollama sends a tool's image only when asked: its image model runs with `toolResultImages: "auto"`.
      const provider: ModelProvider = vendor.vendor === "ollama"
        ? createOllamaChatProvider({ model: IMAGE_MODELS.ollama!, toolResultImages: "auto", ...(process.env.OMEGA_TEST_OLLAMA_URL ? { baseUrl: process.env.OMEGA_TEST_OLLAMA_URL } : {}) })
        : imageVendor.createModel({ maxCalls: 6 });
      const word = "BLUEJAY";
      const server = http.createServer((_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><title>Canvas</title><body style="margin:0"><canvas id=c width=640 height=200></canvas><script>const x=document.getElementById("c").getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,640,200);x.fillStyle="#000";x.font="bold 96px sans-serif";x.fillText("${word}",20,130);</script></body>`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const agent = createGovernedBrowserAgent({
        model: provider.id,
        allowedDomains: ["127.0.0.1"],
        browser: { allowedOrigins: [new URL(site).origin], headless: true }
      });
      try {
        const result = await agent.run(
          `Call browser_open with {"url": "${site}"}. The page shows one large word drawn as a picture; it is not in the page text. Look at the screenshot and reply with that word.`,
          { providerFromModel: () => provider, maxTurns: 5 }
        );
        const opens = result.toolResults.filter((r) => r.name === "browser_open" && r.ok);
        expect(opens.length).toBeGreaterThan(0);
        const delivered = opens.map((r) => (r.content as { screenshotDeliveredAsMedia?: boolean; screenshotMediaOmissionReason?: string }));
        expect(delivered.some((d) => d.screenshotDeliveredAsMedia === true), `screenshot not delivered: ${JSON.stringify(delivered)}`).toBe(true);
        expect(String(result.content).toUpperCase()).toContain(word);
      } finally {
        await agent.close();
        server.close();
      }
    });
  });
}
