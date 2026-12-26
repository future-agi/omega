// A page behind the BUILT `omega serve` with its token alone, left for another site and signed out of since: Back shows the card that
// asks for the token, not the page that was left. It needs the full Chromium, which keeps pages, unlike the browsers of the other tests.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI, e2eEngines, omegaDevEnv, workspace } from "./harness.js";

describe.skipIf(!e2eEngines().includes("chromium") || !existsSync(chromium.executablePath()))(
  "a signed-out page of omega serve with its token alone",
  () => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let serve: ChildProcess;
    let browser: Browser;
    let url = "";
    let token = "";
    beforeAll(async () => {
      ws = await workspace("signed-out");
      const file = path.join(ws.dir, "serve-token");
      serve = spawn(
        process.execPath,
        [
          CLI,
          "serve",
          "--project",
          ws.project,
          "--port",
          "0",
          "--token-file",
          file,
          "--create-token-file",
          "--store",
          path.join(ws.dir, "runs.sqlite"),
        ],
        { cwd: ws.project, env: omegaDevEnv(ws.env), stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      serve.stderr!.on("data", (chunk) => {
        out += String(chunk);
      });
      await new Promise<void>((resolve, reject) => {
        serve.stdout!.on("data", (chunk) => {
          out += String(chunk);
          const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/);
          if (found !== null && out.includes("Studio ")) {
            url = found[1]!;
            resolve();
          }
        });
        serve.on("close", (code) =>
          reject(new Error(`omega serve exited ${String(code)}: ${out}`)),
        );
      });
      token = readFileSync(file, "utf8").trim();
      browser = await chromium.launch({
        channel: "chromium",
        env: { ...ws.env } as Record<string, string>,
        ignoreDefaultArgs: ["--disable-back-forward-cache"],
        args: ["--enable-features=BackForwardCache"],
      });
    }, 180_000);
    afterAll(async () => {
      serve?.kill("SIGTERM");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it("does not come back signed in", async () => {
      expect((await fetch(`${url}/`)).headers.get("cache-control")).toBe("no-store");
      const page = await (await browser.newContext()).newPage();
      page.setDefaultTimeout(20_000);
      const cdp = await page.context().newCDPSession(page);
      const read = async (expression: string) =>
        (await cdp.send("Runtime.evaluate", { expression, returnByValue: true })).result
          .value as unknown;
      const back = async () => {
        const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
        await cdp.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1]!.id });
      };
      const elsewhere = `${url.replace("127.0.0.1", "localhost")}/health`;
      const box = '[data-testid="agent-card"][data-entry-id="router"] [data-testid="ask-box"]';
      await page.goto(`${url}/#t=${token}`);
      await page.locator(box).fill("NEVER-SENT where is order 24");
      await page.goto(elsewhere);
      // Studio once more in the tab, and signed out there.
      await page.goto(`${url}/`);
      await page.locator('[data-testid="caller-chip"]').click();
      await page.locator('[data-testid="caller-sign-out"]').click();
      await page.locator('[data-testid="gate-key"]').waitFor();
      await back();
      await expect.poll(() => read("location.href"), { timeout: 10_000 }).toBe(elsewhere);
      await back();
      await expect
        .poll(() => read("document.querySelector('[data-testid=\"gate-key\"]') !== null"), {
          timeout: 15_000,
        })
        .toBe(true);
      const words =
        "document.documentElement.textContent + [...document.querySelectorAll('input, textarea')].map((box) => box.value).join(' ')";
      expect(await read(words)).not.toContain("NEVER-SENT");
      expect(await read("document.querySelector('[data-testid=\"caller-chip\"]')")).toBeNull();
    }, 120_000);
  },
);
