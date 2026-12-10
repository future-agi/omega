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
 * Round 13h on a live Docker desktop in headless Chromium: the focus guard a Take over during an app start leaves, with no press from the
 * person. The agent's terminal has the keyboard; the agent opens an app whose window maps late, after the start settled; the person takes
 * over while the start is in flight and presses nothing. When the app's window maps, the window manager gives it the keyboard, and the
 * guard gives the keyboard back to the terminal, the window active before the start. A loop in the container reads the active window
 * every few milliseconds, so the test sees the app's window take the keyboard and lose it again. The times print as `FOCUS-GUARD {json}`.
 *
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-ux-r13h-focus-guard.docker.test.ts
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
  console.warn(`skipping the focus guard Docker test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

const run = promisify(execFile);
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How late the app's window maps after its start: after the start settled (at most 2 s), during the guard's initial fast polling. */
const APP_MAP_DELAY_S = "2.6";
/** The shell loop that writes the active window's name, with the time in ms, to /tmp/active.txt every few ms for about 6 s. */
const SAMPLER = "end=$(( $(date +%s%3N) + 6000 )); while [ $(date +%s%3N) -lt $end ]; do echo \"$(date +%s%3N) $(xdotool getactivewindow getwindowname 2>/dev/null)\"; sleep 0.005; done > /tmp/active.txt";

/** An xterm with its own class, placed where its geometry says. */
function terminal(title: string, geometry: string): string[] {
  return ["xterm", "-class", title, "-T", title, "-geometry", geometry, "-e", "sh", "-c", "exec sleep 600"];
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

describe.skipIf(!LIVE)("the focus guard after a Take over during an app start, with no press, on a live Docker desktop in a browser", () => {
  it("gives the keyboard back to the window active before the start when the app's window maps late and takes it", async () => {
    const container = `${PREFIX}-focus-guard-${randomBytes(3).toString("hex")}`;
    const desktop = new DockerDesktop({
      image: IMAGE,
      name: container,
      apps: {
        terminal: terminal("OmegaTerm", "60x12+20+60"),
        // The app's window maps after the start settled, as a slow app's would.
        app: ["sh", "-c", `sleep ${APP_MAP_DELAY_S}; exec "$@"`, "sh", ...terminal("OmegaApp", "60x12+640+420")]
      }
    });
    const exec = async (...argv: string[]) => (await run("docker", ["exec", container, ...argv], { encoding: "utf8", timeout: 10_000 })).stdout.trim();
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

      // The active window is read every few ms from now on; the agent opens the app; the person selects Take over while it starts.
      await run("docker", ["exec", "--detach", container, "sh", "-c", SAMPLER]);
      const started = Date.now();
      const outcome = desktop.perform({ type: "open_app", app: "app" }).then(() => undefined, (error: unknown) => error);
      await delay(300);
      await page.click("#take-over");
      await page.waitForSelector("body[data-control=you]", { timeout: 10_000 });
      const confirmed = Date.now() - started;
      const error = await outcome;
      const rejected = Date.now() - started;
      expect(error).toBeInstanceOf(ComputerDesktopError);
      expect((error as ComputerDesktopError).reason).toBe("person_in_control");
      await desktop.waitForWindow("OmegaApp", { timeoutMs: 5_000 });
      const mapped = Date.now() - started;
      await delay(1_000);
      const after = await desktop.activeWindowTitle();
      await delay(6_500 - (Date.now() - started));

      // The samples: when the app's window had the keyboard, and who has it after.
      const samples = (await exec("cat", "/tmp/active.txt")).split("\n").map((line) => {
        const [time, ...name] = line.split(" ");
        return { at: Number(time) - started, name: name.join(" ") };
      }).filter((sample) => Number.isFinite(sample.at));
      const appHad = samples.filter((sample) => sample.name === "OmegaApp");
      const firstApp = appHad[0]?.at;
      const backAt = firstApp === undefined ? undefined : samples.find((sample) => sample.at > firstApp && sample.name === "OmegaTerm")?.at;
      const last = samples.at(-1)?.name;
      console.log(`FOCUS-GUARD ${JSON.stringify({ confirmed, rejected, mapped, firstApp, backAt, appSamples: appHad.length, samples: samples.length, after, last })}`);

      expect(firstApp).toBeDefined();
      expect(firstApp!).toBeGreaterThan(rejected - 200);
      expect(backAt).toBeDefined();
      expect(backAt! - firstApp!).toBeLessThan(1_000);
      expect(samples.filter((sample) => sample.at > backAt!).map((sample) => sample.name).filter((name) => name !== "OmegaTerm")).toEqual([]);
      expect({ after, last }).toEqual({ after: "OmegaTerm", last: "OmegaTerm" });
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
