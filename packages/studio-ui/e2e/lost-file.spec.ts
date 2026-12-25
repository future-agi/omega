// One lost request for a file (a phone between two cells, a proxy's 502, a server upgraded under an open tab) never takes the whole
// of Studio down: Runs, Projects, Help, Monitor, the caller's popover, Home's list of chats and Switch to a real model say that they did not
// load, ask again by themselves, and open. Chromium, the built omega dev, and the built omega serve for the caller's popover.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  CLI,
  launchEngine,
  omegaDevEnv,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";
import { initWorkspace } from "./l5-support.js";

type Workspace = Awaited<ReturnType<typeof workspace>>;
const made: Workspace[] = [];
let dev: DevServer;
let echo: DevServer;
let serve: { readonly child: ChildProcess; readonly link: string };
let browser: Browser;

/** The built omega serve on the fixture project, its page signed in with the server token. */
async function startServe(ws: Workspace): Promise<typeof serve> {
  const tokenFile = path.join(ws.dir, "serve-token");
  const flags = ["--port", "0", "--token-file", tokenFile, "--create-token-file"];
  const child = spawn(
    process.execPath,
    [CLI, "serve", "--project", ws.project, ...flags, "--store", path.join(ws.dir, "runs.sqlite")],
    { cwd: ws.project, env: omegaDevEnv(ws.env), stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  const url = await new Promise<string>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      out += String(chunk);
      const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/);
      if (found !== null && out.includes("Studio ")) resolve(found[1]!);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  return { child, link: `${url}/#t=${readFileSync(tokenFile, "utf8").trim()}` };
}

beforeAll(async () => {
  const [own, served, desk] = [
    await workspace("lost-file"),
    await workspace("lost-file-serve"),
    await initWorkspace("lost-file-echo"),
  ];
  made.push(own, served, desk);
  dev = await startDev(own.project, own.env);
  // Home offers an agent's list of chats once the agent has run.
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const { id } = await client.createThread({ entryId: "router" });
  await client.runOnThread(id, { input: { question: "Which route is this?" } });
  serve = await startServe(served);
  // A project whose agent answers with the offline echo model, so its answer offers a real one.
  echo = await startDev(desk.project, desk.env);
  browser = await launchEngine("chromium", own.env);
}, 240_000);

afterAll(async () => {
  for (const server of [dev, echo]) {
    server?.child.kill("SIGKILL");
    await server?.exited;
  }
  serve?.child.kill("SIGKILL");
  await browser?.close();
  for (const ws of made) await rm(ws.dir, { recursive: true, force: true, maxRetries: 3 });
});

/** Home, an agent or an echo answer, quiet; from then on `lose` says whether a script request is refused. */
async function open(from: "Home" | "an agent" | "an echo answer", link = dev.link) {
  const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
  const page = await watched.context.newPage();
  page.setDefaultTimeout(15_000);
  const network = { lose: (): boolean => false };
  await page.route(/\/assets\/[^?]*\.js/, (route) =>
    network.lose() ? route.abort("connectionreset") : route.continue(),
  );
  await page.goto(link);
  await page.locator(S.entriesHome).waitFor();
  if (from === "an agent") {
    await page.locator(S.entryRow("router")).click();
    await page.locator('[data-testid="studio-node"]').first().waitFor();
  }
  if (from === "an echo answer") {
    const ask = page.locator(".agent-card").last().locator("textarea, input").first();
    await ask.fill("Hello there");
    await ask.press("Enter");
    await page.getByTestId("echo-switch-model").first().waitFor({ timeout: 30_000 });
  }
  await page.waitForTimeout(1_000);
  return { watched, page, network };
}
const crashed = (page: Page) => page.getByText("Something went wrong in Omega Studio").count();

const PLACES = [
  {
    name: "Runs",
    press: "runs-open",
    there: (page: Page) => page.locator("main h1:not(.sr-only)", { hasText: /^Runs$/ }),
  },
  {
    name: "Projects",
    press: "projects-link",
    there: (page: Page) => page.locator("main h1:not(.sr-only)", { hasText: /^Projects$/ }),
  },
  {
    name: "Help",
    press: "header-help",
    there: (page: Page) => page.locator('[data-testid="help-sheet"]'),
  },
] as const;
// Monitor's button is on Home; inside an agent it is an item of the Deploy menu.
const MONITOR = {
  name: "Monitor",
  press: "monitor-open",
  there: (page: Page) => page.locator('[data-testid="monitor-sheet"]'),
} as const;

describe.each(["Home", "an agent"] as const)("one lost file, from %s", (from) => {
  it.each(from === "Home" ? [...PLACES, MONITOR] : PLACES)(
    "$name opens at the next attempt",
    async ({ press, there }) => {
      const { watched, page, network } = await open(from);
      try {
        let lost = 0;
        network.lose = () => lost++ === 0;
        await page.getByTestId(press).click();
        await there(page).waitFor();
        expect(
          lost,
          "its code was asked for when it was opened, and the first request was lost",
        ).toBeGreaterThan(1);
        expect(await crashed(page), "the error screen").toBe(0);
        expect(await page.getByTestId("header").count(), "the header stays").toBe(1);
      } finally {
        await watched.context.close();
      }
    },
    60_000,
  );
});

it.each([...PLACES, MONITOR])(
  "$name says that it did not load while its file stays away, and Try again opens it",
  async ({ name, press, there }) => {
    const { watched, page, network } = await open("Home");
    try {
      network.lose = () => true;
      await page.getByTestId(press).click();
      await page.getByText(`${name} did not load. Try again.`, { exact: true }).waitFor();
      expect(await crashed(page), "the error screen").toBe(0);
      network.lose = () => false;
      await page.getByTestId("chunk-retry").click();
      await there(page).waitFor();
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);

it("Monitor's Close takes the note away while its file stays away, and gives the button the focus back", async () => {
  const { watched, page, network } = await open("Home");
  try {
    network.lose = () => true;
    await page.getByTestId("monitor-open").click();
    const frame = page.getByRole("dialog", { name: "Monitor" });
    await frame.getByText(/^Monitor did not load\./).waitFor();
    await frame.getByRole("button", { name: "Close" }).click();
    await frame.waitFor({ state: "detached" });
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    await expect.poll(focused).toBe("monitor-open");
  } finally {
    await watched.context.close();
  }
}, 60_000);

// The places another page or server has: the caller's popover behind omega serve, Home's list of chats, an echo answer's way out.
const MORE = [
  {
    name: "This panel",
    from: "Home",
    link: () => serve.link,
    press: (page: Page) => page.getByTestId("caller-chip"),
    there: (page: Page) => page.getByTestId("caller-popover"),
  },
  {
    name: "This panel",
    from: "an agent",
    link: () => serve.link,
    press: (page: Page) => page.getByTestId("caller-chip"),
    there: (page: Page) => page.getByTestId("caller-popover"),
  },
  {
    name: "The list of chats",
    from: "Home",
    link: () => dev.link,
    press: (page: Page) => page.getByTestId("home-history").first(),
    there: (page: Page) =>
      page.locator('.home-history [data-testid="threads-rail"][data-open="true"]'),
  },
  {
    name: "Switch model sheet",
    from: "an echo answer",
    link: () => echo.link,
    press: (page: Page) => page.getByTestId("echo-switch-model").first(),
    there: (page: Page) => page.getByTestId("switch-model-sheet"),
  },
] as const;

it.each(MORE)(
  "$name, from $from: opens at the next attempt, says so while its file stays away, and Try again opens it",
  async ({ name, from, link, press, there }) => {
    for (const away of [false, true]) {
      const { watched, page, network } = await open(from, link());
      try {
        let lost = 0;
        network.lose = () => lost++ === 0 || away;
        await press(page).click();
        if (away) {
          const said = page.getByText(`${name} did not load. Try again.`, { exact: true });
          await said.waitFor();
          expect(await said.evaluate((line) => line.getBoundingClientRect().top)).toBeGreaterThan(
            0,
          );
          network.lose = () => false;
          await page.getByTestId("chunk-retry").click();
        }
        await there(page).waitFor();
        expect(lost, "its code was asked for when it was opened").toBeGreaterThan(1);
        expect(await crashed(page), "the error screen").toBe(0);
        expect(await page.getByTestId("header").count(), "the header stays").toBe(1);
      } finally {
        await watched.context.close();
      }
    }
  },
  120_000,
);
