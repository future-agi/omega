import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium } from "playwright";
import { createOmegaPlaywrightBrowserToolsProvider } from "../src/index.js";

/** The existing credential regression's installed-Chromium fallback, shared by its live cases. */
export function resolveRegressionChromium(): string | undefined {
  let pinned: string;
  try { pinned = chromium.executablePath(); } catch { return undefined; }
  if (existsSync(pinned)) return pinned;
  const layout = /^(.*[/\\])chromium-\d+([/\\].*)$/u.exec(pinned);
  if (layout === null || !existsSync(layout[1]!)) return undefined;
  const [, root = "", tail = ""] = layout;
  return readdirSync(root)
    .filter((entry) => /^chromium-\d+$/u.test(entry))
    .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
    .map((entry) => `${root}${entry}${tail}`)
    .find(existsSync);
}

export const REGRESSION_CHROMIUM = resolveRegressionChromium();

export async function liveBrowserFixture(body: string) {
  if (REGRESSION_CHROMIUM === undefined) throw new Error("No installed Chromium for the live regression.");
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "/");
    response.writeHead(200, {
      "content-type": "text/html",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'",
    });
    response.end(`<!doctype html><html><head><title>Private regression</title></head><body>${body}</body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    headless: true,
    screenshot: false,
    allowedOrigins: [origin],
    launchOptions: { executablePath: REGRESSION_CHROMIUM },
  });
  return {
    origin, provider, requests,
    async close() {
      try { await provider.close(); }
      finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    },
  };
}

/** Optional receipt output for a release run; ordinary product tests need no evidence directory. */
export async function recordBrowserRegression(name: string, result: unknown) {
  const folder = process.env["OMEGA_BROWSER_REGRESSION_EVIDENCE"];
  if (!folder) return;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(path.join(folder, `${name}.json`), JSON.stringify({
    observedAt: new Date().toISOString(), executablePath: REGRESSION_CHROMIUM, result,
  }, null, 2) + "\n");
}
