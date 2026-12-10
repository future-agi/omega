import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";

/**
 * Round 13h on a live Docker desktop in headless Chromium: a Take over that comes while an app starts leaves a focus guard running, and the
 * guard ends at the person's first key or button press. The agent's terminal has the keyboard; the agent opens an app whose window maps
 * late; the person takes over while the start is in flight, clicks into the app's new window on the viewer's canvas and types into it over
 * more than 1.5 s. The keyboard stays with the window the person clicked, both while they type and after, and nothing they type reaches the
 * terminal. Each xterm runs `cat` in raw mode into its own file, so the file shows where every key went. The times print as `FOCUS-PRESS {json}`.
 *
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-ux-r13h-focus-press.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, with the reason printed; OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns
 * a skip into a failure. OMEGA_COMPUTER_USE_IMAGE names another tag. No model is called.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists({ tag: IMAGE }) : false;
if (ENABLED && !IMAGE_PRESENT) {
  const message = `${IMAGE} is not built; run: docker build -t omega-computer-use:local docker/computer-use`;
  if (REQUIRED) throw new Error(message);
  console.warn(`skipping the focus guard press Docker test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

const run = promisify(execFile);
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the person types into the app's window, one key at a time. */
const MARKER = "omegapress4729kq";
/** The pause after each key: the marker takes about 16 x 130 ms, more than 1.5 s, many of the guard's 100 ms looks. */
const KEY_PAUSE_MS = 130;
/** How late the app's window maps after its start: long enough that the Take over lands while the start is in flight. */
const APP_MAP_DELAY_S = "0.8";

/** An xterm with its own class (placed where its geometry says) that writes every key it gets, raw, to `file`. */
function recorder(title: string, geometry: string, file: string): string[] {
  return ["xterm", "-class", title, "-T", title, "-geometry", geometry, "-e", "sh", "-c", `stty raw; exec cat > ${file}`];
}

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
      await page.waitForFunction(() => { const canvas = document.querySelector<HTMLCanvasElement>("#screen canvas"); return canvas !== null && canvas.width === 1280; }, undefined, { timeout: 20_000 });
      return { page, endpoint };
    } catch (error) {
      await page.close();
      await endpoint.close();
      if (attempt >= 3 || !failures.some((text) => text.includes("ERR_NETWORK_CHANGED"))) throw error;
    }
  }
}

describe.skipIf(!LIVE)("the focus guard after a Take over during an app start, on a live Docker desktop in a browser", () => {
  it("leaves the keyboard with the app window the person clicks into and types in, and sends none of it to the terminal", async () => {
    const container = `${PREFIX}-focus-press-${randomBytes(3).toString("hex")}`;
    const desktop = new DockerDesktop({
      image: IMAGE,
      name: container,
      apps: {
        terminal: recorder("OmegaTerm", "60x12+20+60", "/tmp/term.txt"),
        // The app's window maps a moment after its start, as a slower app's would, so the person's Take over comes while it starts.
        app: ["sh", "-c", `sleep ${APP_MAP_DELAY_S}; exec "$@"`, "sh", ...recorder("OmegaApp", "60x12+640+420", "/tmp/app.txt")]
      }
    });
    const exec = async (...argv: string[]) => (await run("docker", ["exec", container, ...argv], { encoding: "utf8", timeout: 10_000 })).stdout.trim();
    const activeTitle = async () => { try { return await exec("xdotool", "getactivewindow", "getwindowname"); } catch { return undefined; } };
    const written = (file: string) => exec("sh", "-c", `cat ${file} 2>/dev/null || true`);
    let browser: Browser | undefined;
    let viewer: { page: Page; endpoint: ComputerViewerEndpoint } | undefined;
    try {
      await desktop.start();
      browser = await chromium.launch({ headless: true });

      // The agent's terminal has the keyboard before the start, with the pointer over it (focus follows the pointer).
      await desktop.perform({ type: "open_app", app: "terminal" });
      await desktop.waitForWindow("OmegaTerm", { timeoutMs: 10_000 });
      await desktop.perform({ type: "move", x: 200, y: 160 });
      await expect.poll(() => desktop.activeWindowTitle(), { timeout: 5_000 }).toBe("OmegaTerm");

      viewer = await openConnected(browser, desktop);
      const { page } = viewer;

      // The agent opens the app; the person selects Take over while it starts.
      const started = performance.now();
      const outcome = desktop.perform({ type: "open_app", app: "app" }).then(() => undefined, (error: unknown) => error);
      await delay(300);
      await page.click("#take-over");
      await page.waitForSelector("body[data-control=you]", { timeout: 10_000 });
      const confirmed = Math.round(performance.now() - started);
      const error = await outcome;
      const rejected = Math.round(performance.now() - started);
      expect(error).toBeInstanceOf(ComputerDesktopError);
      expect((error as ComputerDesktopError).reason).toBe("person_in_control");
      await desktop.waitForWindow("OmegaApp", { timeoutMs: 5_000 });
      const beforeClick = await activeTitle();

      // The person clicks into the app's new window on the canvas.
      const geometry = Object.fromEntries((await exec("xdotool", "search", "--name", "^OmegaApp$", "getwindowgeometry", "--shell"))
        .split("\n").map((line) => line.split("=")).filter((pair) => pair.length === 2).map(([key, value]) => [key, Number(value)]));
      const box = (await page.locator("#screen canvas").boundingBox())!;
      const scale = box.width / (await page.evaluate(() => document.querySelector<HTMLCanvasElement>("#screen canvas")!.width));
      await page.mouse.click(box.x + (geometry.X! + geometry.WIDTH! / 2) * scale, box.y + (geometry.Y! + geometry.HEIGHT! / 2) * scale);
      const clicked = Math.round(performance.now() - started);

      // They type the marker one key at a time over more than 1.5 s, and the active window is read twice while they type.
      const mid: (string | undefined)[] = [];
      for (const [index, key] of [...MARKER].entries()) {
        await page.keyboard.press(key);
        await delay(KEY_PAUSE_MS);
        if (index === 4 || index === 11) mid.push(await activeTitle());
      }
      await page.keyboard.press("Enter");
      const typed = Math.round(performance.now() - started);
      await delay(400);
      const after = await activeTitle();
      const term = await written("/tmp/term.txt");
      const app = await written("/tmp/app.txt");
      console.log(`FOCUS-PRESS ${JSON.stringify({ confirmed, rejected, clicked, typed, beforeClick, mid, after, term, app })}`);

      expect({ mid, after, termGotKeys: term.length > 0, appGotMarker: app.includes(MARKER) }).toEqual({
        mid: ["OmegaApp", "OmegaApp"],
        after: "OmegaApp",
        termGotKeys: false,
        appGotMarker: true
      });
    } finally {
      if (viewer !== undefined) {
        await viewer.page.close().catch(() => undefined);
        await viewer.endpoint.close().catch(() => undefined);
      }
      await browser?.close().catch(() => undefined);
      await desktop.stop();
    }
  }, 60_000);
});
