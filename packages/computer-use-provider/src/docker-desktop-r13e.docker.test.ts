import { randomBytes } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";

/**
 * `open_app` while a viewer is open, in a real container with a real headless Chromium on the viewer page. With nobody taking over the
 * start stays in flight until the app's window has the keyboard; a Take over from the page while an app starts leaves the keyboard with
 * the window that had it, and the start rejects with `person_in_control`. The times print as `OPEN-APP {json}` lines.
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, with the reason printed;
 * OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns a skip into a failure. No model is called.
 */
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists() : false;
if (ENABLED && !IMAGE_PRESENT) {
  const message = "omega-computer-use:local is not built; run: docker build -t omega-computer-use:local docker/computer-use";
  if (REQUIRED) throw new Error(message);
  console.warn(`skipping the open_app Take over Docker test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Opens the desktop's viewer and its page until it is connected with the agent in control; an aborted first load is retried with a new viewer. */
async function openConnected(browser: Browser, desktop: DockerDesktop): Promise<{ page: Page; endpoint: ComputerViewerEndpoint }> {
  for (let attempt = 1; ; attempt += 1) {
    const endpoint = await desktop.openViewer();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const failures: string[] = [];
    page.on("requestfailed", (entry) => failures.push(entry.failure()?.errorText ?? ""));
    try {
      await page.goto(endpoint.url!, { waitUntil: "commit" });
      await page.waitForSelector("body[data-state=connected][data-control=agent]", { timeout: 20_000 });
      return { page, endpoint };
    } catch (error) {
      await page.close();
      await endpoint.close();
      if (attempt >= 3 || !failures.some((text) => text.includes("ERR_NETWORK_CHANGED"))) throw error;
    }
  }
}

describe.skipIf(!LIVE)("open_app while a viewer is open, in a real container", () => {
  let desktop: DockerDesktop;
  let browser: Browser;
  beforeAll(async () => {
    desktop = new DockerDesktop({
      name: `${PREFIX}-open-${randomBytes(3).toString("hex")}`,
      // Own classes, so the window manager places each where its geometry says, apart from the others.
      apps: {
        first: ["xterm", "-class", "OmegaFirst", "-T", "First", "-geometry", "40x10+20+40"],
        second: ["xterm", "-class", "OmegaSecond", "-T", "Second", "-geometry", "40x10+700+40"],
        third: ["xterm", "-class", "OmegaThird", "-T", "Third", "-geometry", "40x10+700+400"]
      }
    });
    await desktop.start();
    browser = await chromium.launch({ headless: true });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await desktop?.stop();
  }, 60_000);

  it("keeps the keyboard with the window that had it when the person takes over while an app starts", async () => {
    await desktop.perform({ type: "open_app", app: "first" });
    await desktop.waitForWindow("First", { timeoutMs: 10_000 });
    await expect.poll(() => desktop.activeWindowTitle(), { timeout: 5_000 }).toBe("First");

    const { page, endpoint } = await openConnected(browser, desktop);
    try {
      // Nobody takes over: the start returns once the app's window has the keyboard.
      let started = performance.now();
      await desktop.perform({ type: "open_app", app: "second" });
      const settled = Math.round(performance.now() - started);
      expect(await desktop.activeWindowTitle()).toBe("Second");
      // Focus follows the pointer: back into the first window.
      await desktop.perform({ type: "click", x: 100, y: 100, button: "left", clicks: 1 });
      await expect.poll(() => desktop.activeWindowTitle(), { timeout: 5_000 }).toBe("First");

      // The person takes over while the next app starts.
      started = performance.now();
      const opening = desktop.perform({ type: "open_app", app: "third" });
      const outcome = opening.then(() => undefined, (error: unknown) => error);
      await delay(200);
      await page.click("#take-over");
      await page.waitForSelector("body[data-control=you]", { timeout: 10_000 });
      const error = await outcome;
      const rejected = Math.round(performance.now() - started);
      // Whether the app started before Take over or not, the keyboard stays with the window that had it.
      await delay(1_500);
      const titles = await desktop.windowTitles();
      const active = await desktop.activeWindowTitle();
      console.log(`OPEN-APP ${JSON.stringify({ settled, rejected, thirdStarted: titles.includes("Third"), active })}`);
      expect(active).toBe("First");
      expect(error).toBeInstanceOf(ComputerDesktopError);
      expect((error as ComputerDesktopError).reason).toBe("person_in_control");
      expect(settled).toBeLessThan(2_500);
    } finally {
      await page.close();
      await endpoint.close();
    }
  }, 120_000);
});
