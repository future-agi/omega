// A take-over must not break Playwright's own downloads. Against a REAL Chromium (skipped when none is
// installed): the `connectOverCDP` adopt path drives the browser's DEFAULT context (`contexts()[0]`), the one a
// `Browser.setDownloadBehavior` without a context id lands on. A download before, during and after a take-over
// must each leave Playwright's `download.path()` pointing at a file that exists, `onDownload` must hear the one
// during the take-over, and no take-over download folder may appear in the temp folder.

import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Page } from "playwright";
import { CdpTakeoverChannel, type TakeoverDownload } from "./cdp-takeover.js";
import { resolveChromiumExecutablePath } from "./index.js";

const EXECUTABLE = resolveChromiumExecutablePath();
if (EXECUTABLE === undefined) {
  // eslint-disable-next-line no-console
  console.warn("[browser-tools-provider] SKIPPING take-over download live test: no Chromium-compatible browser installed.");
}
const LIVE_TIMEOUT_MS = 60_000;

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/orders.csv") {
      res.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename=orders.csv" });
      res.end("id,total\n1,2\n");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><a id="dl" href="/orders.csv" download>orders</a>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** Click the link and return whether Playwright's saved file exists. */
async function downloadExists(page: Page): Promise<boolean> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15_000 }), page.click("#dl")]);
  const saved = await download.path();
  return existsSync(saved);
}

const takeoverFolders = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith("omega-takeover-downloads-"));

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("take-over downloads on the default browser context (connectOverCDP adopt path)", () => {
  it.skipIf(EXECUTABLE === undefined)(
    "Playwright's download.path() exists before, during and after a take-over, and onDownload hears the one during it",
    async () => {
      const port = await freePort();
      const launched = await chromium.launch({ executablePath: EXECUTABLE!, args: [`--remote-debugging-port=${port}`] });
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const foldersBefore = new Set(takeoverFolders());
      try {
        const context = browser.contexts()[0]!;
        const page = context.pages()[0] ?? (await context.newPage());
        await page.goto(origin);
        expect(await downloadExists(page)).toBe(true);

        const channel = new CdpTakeoverChannel(page);
        const heard: TakeoverDownload[] = [];
        await channel.start({ onFrame: () => {}, heartbeatIntervalMs: 0, handlers: { onDownload: (info) => heard.push(info) } });
        try {
          expect(await downloadExists(page)).toBe(true);
          await expect.poll(() => heard.map((info) => info.state).at(-1)).toBe("completed");
          expect(heard[0]).toEqual({ id: expect.any(String), state: "begin", filename: "orders.csv", url: `${origin}/orders.csv` });
          expect(heard.at(-1)).toEqual({ ...heard[0], state: "completed" });
        } finally {
          await channel.stop();
        }

        expect(await downloadExists(page)).toBe(true);
        expect(takeoverFolders().filter((name) => !foldersBefore.has(name))).toEqual([]);
      } finally {
        await browser.close().catch(() => undefined);
        await launched.close().catch(() => undefined);
      }
    },
    LIVE_TIMEOUT_MS
  );
});
