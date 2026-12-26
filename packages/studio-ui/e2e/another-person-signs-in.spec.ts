// Two people, one after the other, in one open tab behind the BUILT `omega serve` with a project sign-in: the key of the first is
// refused, the second signs in in the card, and nothing that the first typed and did not send is on the page or in its boxes. The
// first one signs in again and has it back. What the first one sent and is still on its way goes nowhere under the second one's key,
// and Back brings no page of the first one out of the browser's own cache.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLI,
  e2eEngines,
  launchEngine,
  omegaDevEnv,
  watchedContext,
  workspace,
} from "./harness.js";

const ADA = "first-of-two",
  BEN = "second-of-two";
const USERS = {
  [ADA]: { kind: "user", id: "ada", attributes: { name: "Ada Lovelace" } },
  [BEN]: { kind: "user", id: "ben", attributes: { name: "Ben Okafor" } },
};

describe.each(e2eEngines())(
  "another person signs in on an open page in %s (built omega serve)",
  (engine) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let serve: ChildProcess;
    let browser: Browser;
    let url = "";
    let out = "";
    const allow = (...keys: string[]) =>
      writeFileSync(path.join(ws.dir, "allowed.json"), JSON.stringify(keys));

    beforeAll(async () => {
      ws = await workspace(`another-person-${engine}`);
      allow(ADA, BEN);
      const manifestFile = path.join(ws.project, "omega.studio.json");
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
      writeFileSync(
        manifestFile,
        JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }),
      );
      writeFileSync(
        path.join(ws.project, "auth.mjs"),
        `import { readFileSync } from "node:fs";
const users = ${JSON.stringify(USERS)};
export const auth = {
  authenticate: ({ headers }) => {
    const key = String(headers.authorization ?? "").replace(/^Bearer /, "");
    return JSON.parse(readFileSync(${JSON.stringify(path.join(ws.dir, "allowed.json"))}, "utf8")).includes(key) ? users[key] : undefined;
  },
  auth: {}
};
`,
      );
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
          path.join(ws.dir, "serve-token"),
          "--create-token-file",
          "--store",
          path.join(ws.dir, "runs.sqlite"),
        ],
        {
          cwd: ws.project,
          env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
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
      browser = await launchEngine(engine, ws.env);
    }, 180_000);
    afterAll(async () => {
      serve?.kill("SIGTERM");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    /** Everything the page shows and holds in its boxes. */
    const all = (page: Page) =>
      page.evaluate(() =>
        [
          document.documentElement.textContent ?? "",
          ...[...document.querySelectorAll<HTMLInputElement>("input, textarea")].map(
            (box) => box.value,
          ),
        ].join("\n"),
      );
    const boxes = (page: Page) =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLInputElement>("input, textarea")]
          .map((box) => box.value)
          .join("\n"),
      );
    /** The key that is in use is refused, and the card takes the one of the next person. */
    const signIn = async (page: Page, key: string, name: string) => {
      allow(key);
      const box = page.locator('[data-testid="gate-key"]');
      // The page asks the server again when the browser tells of its network, unless it is asking already with the old answer.
      await expect
        .poll(
          async () => {
            await page.evaluate(() => window.dispatchEvent(new Event("offline")));
            return box.count();
          },
          { timeout: 15_000, interval: 500 },
        )
        .toBe(1);
      await box.fill(key);
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.locator('[data-testid="caller-chip"]').textContent(), { timeout: 15_000 })
        .toContain(name);
    };
    const card = (page: Page) =>
      page.locator('[data-testid="agent-card"][data-entry-id="router"] [data-testid="ask-box"]');

    it("shows nothing the first one typed, and gives it back to them", async () => {
      const { context } = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      try {
        await page.goto(`${url}/#t=${ADA}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        // One send whose answer never came, one text on a card, one in an agent's open box.
        await page.route("**/studio/v1/threads", (route) =>
          route.request().method() === "POST" ? route.abort() : route.continue(),
        );
        await card(page).fill("ADA-UNCONFIRMED where is order 17");
        const cut = page.waitForEvent("requestfailed", (request) =>
          request.url().endsWith("/studio/v1/threads"),
        );
        await card(page).press("Enter");
        await cut;
        await page.waitForSelector('[data-testid="home-send-review"]');
        await page.unroute("**/studio/v1/threads");
        await card(page).fill("ADA-ON-A-CARD and order 18");
        const other = page
          .locator(
            '[data-testid="agent-card"]:not([data-entry-id="router"]) [data-testid="ask-box"]',
          )
          .first();
        const id = await other.evaluate(
          (box) => box.closest("[data-entry-id]")!.getAttribute("data-entry-id")!,
        );
        await page.evaluate((entry) => {
          window.location.hash = `#/e/${entry}`;
        }, id);
        await page.locator('[data-testid="composer-message"]').fill("ADA-IN-A-BOX and order 19");

        await signIn(page, BEN, "Ben Okafor");
        expect(await all(page)).not.toContain("ADA-");
        expect(await page.locator('[data-testid="composer-message"]').inputValue()).toBe("");
        await page.evaluate(() => {
          window.location.hash = "#/";
        });
        await card(page).waitFor();
        expect(await all(page)).not.toContain("ADA-");
        await card(page).fill("BEN-ON-A-CARD");

        await signIn(page, ADA, "Ada Lovelace");
        await card(page).waitFor();
        const back = await all(page);
        for (const words of ["ADA-UNCONFIRMED", "ADA-ON-A-CARD", "ADA-IN-A-BOX"])
          expect(back).toContain(words);
        expect(back).not.toContain("BEN-");
      } finally {
        await context.close();
      }
    }, 120_000);

    /** The next person's link is opened in the tab, and they say that they want to be the one on it. */
    const switchTo = async (page: Page, key: string, name: string) => {
      await page.evaluate((next) => {
        window.location.hash = `#t=${next}`;
      }, key);
      await page.locator('[data-testid="link-offer-switch"]').click();
      await expect
        .poll(() => page.locator('[data-testid="caller-chip"]').textContent(), { timeout: 15_000 })
        .toContain(name);
    };

    it.each([
      ["it is known whether the model has a key", "GET", /\/model-need$/u],
      ["the conversation is made", "POST", /\/studio\/v1\/threads$/u],
      ["the message is answered", "POST", /\/chat\/messages$/u],
    ])(
      "sends nothing on and moves nothing when the next one signs in before %s",
      async (_, method, slow) => {
        allow(ADA, BEN);
        const { context } = await watchedContext(browser, {
          viewport: { width: 1280, height: 900 },
        });
        const page = await context.newPage();
        page.setDefaultTimeout(20_000);
        const sent: string[] = [];
        page.on("request", (request) => {
          if (request.method() === "POST")
            sent.push(`${request.headers().authorization ?? ""} ${request.postData() ?? ""}`);
        });
        let answer = () => undefined as void;
        const wanted = new Promise<void>((resolve) => {
          answer = resolve;
        });
        let answered = false;
        try {
          await page.goto(`${url}/#t=${ADA}`);
          await page.waitForSelector('[data-testid="caller-chip"]');
          await page.evaluate(() => {
            window.location.hash = "#/e/support";
          });
          const asked = page.waitForRequest(
            (request) => request.method() === method && slow.test(request.url()),
          );
          await page.route(slow, async (route) => {
            if (route.request().method() !== method) return route.continue();
            const response = await route.fetch();
            await wanted;
            await route.fulfill({ response });
            answered = true;
          });
          await page.locator('[data-testid="chat-input"]').fill("ADA-FIRST where is order 20");
          await page.keyboard.press("Enter");
          await asked;
          await switchTo(page, BEN, "Ben Okafor");
          const at = await page.evaluate(() => window.location.hash);
          answer();
          await expect.poll(() => answered, { timeout: 15_000 }).toBe(true);
          await page.waitForTimeout(1_500);
          expect(
            sent.filter((line) => line.includes(BEN) && line.includes("ADA-")),
            "the first one's words under the next one's key",
          ).toEqual([]);
          expect(await page.evaluate(() => window.location.hash)).toBe(at);
          expect(await page.title()).not.toContain("ADA-");
          expect(await boxes(page)).not.toContain("ADA-");
        } finally {
          answer();
          await context.close();
        }
      },
      120_000,
    );

    it("sends nothing of the first one's while the server is asked whose the next key is", async () => {
      allow(ADA, BEN);
      const { context } = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      const sent: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && (request.postData() ?? "").includes("ADA-"))
          sent.push(`${request.headers().authorization ?? ""} ${request.url()}`);
      });
      let answer = () => undefined as void;
      const wanted = new Promise<void>((resolve) => {
        answer = resolve;
      });
      try {
        await page.goto(`${url}/#t=${ADA}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.evaluate(() => {
          window.location.hash = "#/e/support";
        });
        const box = page.locator('[data-testid="chat-input"]');
        await box.fill("ADA-WAITS where is order 23");
        // The key is asked about once by the question on the page, and once more when the tab takes it: that answer is slow.
        await page.evaluate((next) => {
          window.location.hash = `#t=${next}&/e/support`;
        }, BEN);
        const yes = page.locator('[data-testid="link-offer-switch"]');
        await yes.waitFor();
        let asked = 0;
        await page.route("**/studio/v1/info", async (route) => {
          if ((route.request().headers().authorization ?? "").includes(BEN)) {
            asked += 1;
            await wanted;
          }
          await route.continue();
        });
        await yes.click();
        await expect.poll(() => asked, { timeout: 10_000 }).toBeGreaterThan(0);
        await box.press("Enter");
        await page.waitForTimeout(1_000);
        expect(sent, "while nobody has said whose the key is").toEqual([]);
        answer();
        await expect
          .poll(() => page.locator('[data-testid="caller-chip"]').textContent(), {
            timeout: 15_000,
          })
          .toContain("Ben Okafor");
        await page.waitForTimeout(1_500);
        expect(sent).toEqual([]);
        expect(await boxes(page)).not.toContain("ADA-");
      } finally {
        answer();
        await context.close();
      }
    }, 120_000);

    it("shows no name of the first one's chat while a key is asked for", async () => {
      allow(ADA);
      const { context } = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      try {
        await page.goto(`${url}/#t=${ADA}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await card(page).fill("ADA-NAMES-A-CHAT");
        await card(page).press("Enter");
        await expect.poll(() => page.title(), { timeout: 15_000 }).toContain("ADA-NAMES-A-CHAT");
        allow(BEN);
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        await page.waitForSelector('[data-testid="gate-key"]');
        expect(await page.title()).not.toContain("ADA-");
        expect(await page.locator("header").first().innerText()).not.toContain("ADA-");
        const seen = await page.evaluate(() => document.body.innerText);
        expect(seen).not.toContain("ADA-");
      } finally {
        allow(ADA, BEN);
        await context.close();
      }
    }, 120_000);

    it("loads a page anew that a browser kept all the same, once the tab's key has changed", async () => {
      allow(ADA, BEN);
      const { context } = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      // The browsers of these tests keep no pages: what the tab's next page does, and the event of a kept page, are made here. A kept page
      // may see the slot with the next one's key, or still with its own.
      const shownAgain = (since?: { slot?: string }) =>
        page.evaluate((change) => {
          (window as { stays?: boolean }).stays = true;
          if (change !== undefined) {
            if (change.slot !== undefined)
              window.sessionStorage.setItem("omega-studio-token", change.slot);
            const tab = window.sessionStorage.getItem("omega-studio-tab");
            window.localStorage.setItem(`omega-studio-tab:${tab}`, String(Math.random()));
          }
          window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        }, since);
      const stays = () => page.evaluate(() => (window as { stays?: boolean }).stays === true);
      const chip = page.locator('[data-testid="caller-chip"]');
      try {
        await page.goto(`${url}/#t=${ADA}`);
        await card(page).fill("ADA-NEVER-SENT and order 21");
        await shownAgain();
        await page.waitForTimeout(500);
        expect(await stays()).toBe(true);
        expect(await card(page).inputValue()).toContain("ADA-NEVER-SENT");
        // Somebody else signed in in this tab since.
        await shownAgain({ slot: BEN });
        await expect
          .poll(() => chip.textContent().catch(() => ""), { timeout: 15_000 })
          .toContain("Ben Okafor");
        expect(await stays()).toBe(false);
        await card(page).waitFor();
        expect(await all(page)).not.toContain("ADA-NEVER-SENT");
        // Another change, and this page still finds its own key in the slot: it is not signed in with it again.
        await shownAgain({});
        await page.waitForSelector('[data-testid="gate-key"]');
        expect(await stays()).toBe(false);
      } finally {
        await context.close();
      }
    }, 120_000);

    it("tells the browser to keep no page", async () => {
      const page = await fetch(`${url}/`);
      expect(page.headers.get("cache-control")).toBe("no-store");
    });

    // The full Chromium keeps pages, unlike the small one that these tests use. Where it is not installed, the test above stands alone.
    it.skipIf(engine !== "chromium" || !existsSync(chromium.executablePath()))(
      "shows nothing of the first one's when Back brings their page out of the browser's cache",
      async () => {
        allow(ADA, BEN);
        const keeps = await chromium.launch({
          channel: "chromium",
          env: { ...ws.env } as Record<string, string>,
          ignoreDefaultArgs: ["--disable-back-forward-cache"],
          args: ["--enable-features=BackForwardCache"],
        });
        try {
          const page = await (await keeps.newContext()).newPage();
          page.setDefaultTimeout(20_000);
          const cdp = await page.context().newCDPSession(page);
          const back = async () => {
            const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
            await cdp.send("Page.navigateToHistoryEntry", {
              entryId: entries[currentIndex - 1]!.id,
            });
          };
          const read = async (expression: string) =>
            (await cdp.send("Runtime.evaluate", { expression, returnByValue: true })).result
              .value as unknown;
          const words =
            "document.documentElement.textContent + [...document.querySelectorAll('input, textarea')].map((box) => box.value).join(' ')";
          await page.addInitScript(() =>
            window.addEventListener("pageshow", (event) => {
              (window as { kept?: boolean }).kept = event.persisted;
            }),
          );
          const elsewhere = `${url.replace("127.0.0.1", "localhost")}/health`;
          await page.goto(`${url}/#t=${ADA}`);
          await card(page).fill("ADA-NEVER-SENT and order 22");
          // From elsewhere somebody else opens Studio with their own link.
          await cdp.send("Page.navigate", { url: elsewhere });
          await expect.poll(() => read("location.href"), { timeout: 10_000 }).toBe(elsewhere);
          await cdp.send("Page.navigate", { url: `${url}/#t=${BEN}` });
          const press = "document.querySelector('[data-testid=\"link-offer-switch\"]')?.click()";
          const chip = "document.querySelector('[data-testid=\"caller-chip\"]')?.textContent";
          await expect
            .poll(async () => (await read(press), read(chip)), { timeout: 15_000 })
            .toContain("Ben Okafor");
          await back();
          await expect.poll(() => read("location.href"), { timeout: 10_000 }).toBe(elsewhere);
          await back();
          await expect.poll(() => read(chip), { timeout: 15_000 }).toContain("Ben Okafor");
          expect(await read("window.kept")).toBe(false);
          expect(await read(words)).not.toContain("ADA-NEVER-SENT");
        } finally {
          await keeps.close();
        }
      },
      120_000,
    );
  },
);
