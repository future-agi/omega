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
 * A Hand back whose report does not reach the bridge, in a real headless Chromium on a live desktop: every `agent` report to `/control` is
 * aborted by the browser, so the page tries it three times, then shows the hint with the person still in control and the desktop's input on
 * again; once the reports go through again, the person's next Hand back reaches the bridge and its host is told `agent`.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/viewer-handback.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_COMPUTER_USE_IMAGE names another tag.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));

const HAND_BACK_FAILED = "Hand back did not reach the desktop. Select Hand back to try again.";

/** `docker exec` in the desktop's container, as the viewer's host runs it. */
function execIn(container: string) {
  return async (argv: readonly string[], options: { readonly detach?: boolean; readonly allowFailure?: boolean; readonly input?: Uint8Array } = {}): Promise<CommandResult> => {
    const flags = [...(options.detach === true ? ["--detach"] : []), ...(options.input !== undefined ? ["--interactive"] : [])];
    const result = await spawnCommandRunner(["docker", "exec", ...flags, container, ...argv], { timeoutMs: 20_000, ...(options.input !== undefined ? { input: options.input } : {}) });
    if (result.code !== 0 && options.allowFailure !== true) throw new Error(`'${argv[0] ?? ""}' in the desktop exited with ${String(result.code)}: ${result.stderr}`);
    return result;
  };
}

/**
 * Opens a viewer and its page until the desktop is connected with the agent in control. Chromium aborts the loads in flight when the host's
 * network interfaces change, and the address is spent by its first load, so an aborted load is retried with a new viewer.
 */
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

/** What the person sees: who the page says holds the desktop, the buttons and the hint. */
function shown(): { control: string | undefined; takeOver: boolean; handBack: boolean; hint: string | undefined } {
  const hint = document.getElementById("hint")!;
  return {
    control: document.body.dataset.control,
    takeOver: !document.getElementById("take-over")!.hidden,
    handBack: !document.getElementById("hand-back")!.hidden,
    hint: hint.hidden ? undefined : hint.textContent ?? ""
  };
}

describe.skipIf(!LIVE)("a Hand back whose report is aborted in the browser, on a live desktop", () => {
  it("is tried three times, then the page shows the hint with the person in control and input on, and a later Hand back reaches the bridge", async () => {
    const desktop = new DockerDesktop({ image: IMAGE, name: `omega-cu-handback-${randomBytes(3).toString("hex")}` });
    await desktop.start();
    const calls: ViewerControl[] = [];
    try {
      const browser = await chromium.launch({ headless: true });
      try {
        const { page, endpoint } = await openConnected(browser, () => openVncViewer({ docker: "docker", container: desktop.name, exec: execIn(desktop.name), onControl: (who) => { calls.push(who); } }));
        try {
          await desktop.perform({ type: "move", x: 20, y: 20 });
          expect(await desktop.cursorPosition()).toEqual({ x: 20, y: 20 });

          await page.click("#take-over");
          await page.waitForSelector("body[data-control=\"you\"]", { timeout: 10_000 });
          expect(calls).toEqual(["you"]);

          // Only the hand-back's reports are aborted; every other request goes through.
          let aborted = 0;
          const abortHandBack = async (route: Route) => {
            if (route.request().postData() === "agent") { aborted += 1; await route.abort(); } else await route.continue();
          };
          await page.route("**/control", abortHandBack);
          await page.click("#hand-back");
          await page.waitForFunction((text) => document.getElementById("hint")?.textContent === text && !document.getElementById("hint")!.hidden, HAND_BACK_FAILED, { timeout: 10_000 });
          expect(aborted).toBe(3);
          expect(await page.evaluate(shown)).toEqual({ control: "you", takeOver: false, handBack: true, hint: HAND_BACK_FAILED });
          expect(calls).toEqual(["you"]);

          // The person is still in control, as the bridge is: a click on the desktop reaches it, and the hint is still there well past the
          // 4 s of a passing one.
          const canvas = (await page.$("#screen canvas"))!;
          const box = (await canvas.boundingBox())!;
          await page.mouse.click(box.x + 400, box.y + 300);
          await page.waitForTimeout(5_000);
          expect(await desktop.cursorPosition()).toEqual({ x: 400, y: 300 });
          expect(await page.evaluate(shown)).toEqual({ control: "you", takeOver: false, handBack: true, hint: HAND_BACK_FAILED });
          expect(aborted).toBe(3);

          // The reports go through again: the person's Hand back reaches the bridge, which tells its host.
          await page.unroute("**/control", abortHandBack);
          await page.click("#hand-back");
          for (let waited = 0; waited < 5_000 && calls.length < 2; waited += 50) await page.waitForTimeout(50);
          expect(calls).toEqual(["you", "agent"]);
          // The page shows the agent in control once the bridge's answer confirms it.
          await page.waitForFunction(() => document.body.dataset.control === "agent", undefined, { timeout: 5_000 });
          expect(await page.evaluate(shown)).toEqual({ control: "agent", takeOver: true, handBack: false, hint: undefined });
          expect(aborted).toBe(3);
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
