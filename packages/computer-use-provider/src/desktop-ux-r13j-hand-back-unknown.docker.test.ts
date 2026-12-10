import { randomBytes } from "node:crypto";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { describe, expect, it } from "vitest";

import { spawnCommandRunner, type CommandResult } from "./command-runner.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import type { ViewerControl } from "./viewer-bridge.js";
import { openVncViewer } from "./vnc-tunnel.js";

/**
 * A Hand back none of whose tries the page sees answered, in a real headless Chromium on a live desktop: each `agent` report reaches the
 * bridge, which takes it and gives the agent the desktop, but its answer is held past the page's 5 s timeout. No answer is unknown, not a
 * failure: the page stays view-only (a click on the canvas does not reach the desktop) and asks the bridge again before it turns the
 * person's input back on; the bridge has the agent in control, so the page shows the agent in control and says it is continuing.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-ux-r13j-hand-back-unknown.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, with the reason printed; OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns
 * a skip into a failure. OMEGA_COMPUTER_USE_IMAGE names another tag. No model is called.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists({ tag: IMAGE }) : false;
if (ENABLED && !IMAGE_PRESENT) {
  const message = `${IMAGE} is not built; run: docker build -t omega-computer-use:local docker/computer-use`;
  if (REQUIRED) throw new Error(message);
  console.warn(`skipping the unanswered hand-back Docker test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

const YOU_TEXT = "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.";
const CONTINUING_TEXT = "The agent is continuing.";
/** How long each hand-back answer is held: past the page's 5 s report timeout. */
const HELD_MS = 5_600;

/** `docker exec` in the desktop's container, as the viewer's host runs it. */
function execIn(container: string) {
  return async (argv: readonly string[], options: { readonly detach?: boolean; readonly allowFailure?: boolean; readonly input?: Uint8Array } = {}): Promise<CommandResult> => {
    const flags = [...(options.detach === true ? ["--detach"] : []), ...(options.input !== undefined ? ["--interactive"] : [])];
    const result = await spawnCommandRunner(["docker", "exec", ...flags, container, ...argv], { timeoutMs: 20_000, ...(options.input !== undefined ? { input: options.input } : {}) });
    if (result.code !== 0 && options.allowFailure !== true) throw new Error(`'${argv[0] ?? ""}' in the desktop exited with ${String(result.code)}: ${result.stderr}`);
    return result;
  };
}

/** Opens a viewer and its page until the desktop is connected with the agent in control; an aborted first load is retried with a new viewer. */
async function openConnected(browser: Browser, open: () => Promise<ComputerViewerEndpoint>): Promise<{ page: Page; endpoint: ComputerViewerEndpoint }> {
  for (let attempt = 1; ; attempt += 1) {
    const endpoint = await open();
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

/** What the page shows: who it says holds the desktop, whether a change is pending, the bar's sentence and the control note. */
function shown(): { control: string | undefined; pending: string | undefined; status: string; note: string } {
  const note = document.getElementById("control-note")!;
  return {
    control: document.body.dataset.control,
    pending: document.body.dataset.pending,
    status: document.getElementById("status-text")!.textContent ?? "",
    note: note.hidden ? "" : note.textContent ?? ""
  };
}

describe.skipIf(!LIVE)("a Hand back whose answers come after the page's timeout, on a live desktop", () => {
  it("keeps the page view-only, asks the bridge again, and shows the agent in control and continuing, never the person's input on", async () => {
    const desktop = new DockerDesktop({ image: IMAGE, name: `omega-cu-handback-late-${randomBytes(3).toString("hex")}` });
    await desktop.start();
    const calls: ViewerControl[] = [];
    try {
      const browser = await chromium.launch({ headless: true });
      try {
        const { page, endpoint } = await openConnected(browser, () => openVncViewer({ docker: "docker", container: desktop.name, exec: execIn(desktop.name), onControl: (who) => { calls.push(who); } }));
        try {
          await desktop.perform({ type: "move", x: 20, y: 20 });
          await page.click("#take-over");
          await page.waitForSelector("body[data-control=\"you\"]", { timeout: 10_000 });
          expect(calls).toEqual(["you"]);

          // Each of the hand-back's three tries reaches the bridge at once, but its answer is held past the page's timeout. Later reports
          // go through.
          let held = 0;
          const holdHandBack = async (route: Route) => {
            if (route.request().postData() !== "agent" || held >= 3) { await route.continue(); return; }
            held += 1;
            const response = await route.fetch();
            await new Promise((resolve) => setTimeout(resolve, HELD_MS));
            await route.fulfill({ response }).catch(() => undefined);
          };
          await page.route("**/control", holdHandBack);
          const canvas = (await page.$("#screen canvas"))!;
          const box = (await canvas.boundingBox())!;
          await page.click("#hand-back");
          const seen: ReturnType<typeof shown>[] = [];
          let clicked = false;
          for (let waited = 0; waited < 30_000; waited += 100) {
            const now = await page.evaluate(shown);
            seen.push(now);
            if (now.control === "agent" || (now.status === YOU_TEXT && now.pending === undefined)) break;
            // Once every try has gone out with no answer seen, a click on the canvas must not reach the desktop.
            if (!clicked && held === 3 && waited > 16_000) { await page.mouse.click(box.x + 400, box.y + 300); clicked = true; }
            await page.waitForTimeout(100);
          }
          const last = seen.at(-1)!;
          // The person's input is not back on at any point: the page went from Handing back… straight to the agent in control.
          expect(seen.filter((view) => view.status === YOU_TEXT && view.pending === undefined)).toEqual([]);
          expect(last).toMatchObject({ control: "agent", pending: undefined, note: CONTINUING_TEXT });
          expect(calls).toEqual(["you", "agent"]);
          expect(held).toBe(3);
          // A click now goes nowhere (view-only), and the agent's own input goes through: the agent has the desktop.
          await page.mouse.click(box.x + 400, box.y + 300);
          await page.waitForTimeout(500);
          expect(await desktop.cursorPosition()).toEqual({ x: 20, y: 20 });
          await desktop.perform({ type: "move", x: 30, y: 30 });
          expect(await desktop.cursorPosition()).toEqual({ x: 30, y: 30 });
        } finally {
          await page.close();
          await endpoint.close();
        }
      } finally {
        await browser.close();
      }
    } finally {
      await desktop.stop();
    }
  }, 180_000);
});
