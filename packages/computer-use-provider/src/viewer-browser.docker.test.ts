import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { connect } from "node:net";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * A person takes over in a browser: `openViewer()` returns a `url`; a real headless Chromium opens it, the desktop's canvas appears with pixels,
 * and the security properties of the viewer hold against the live desktop.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/viewer-browser.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_COMPUTER_USE_IMAGE names another tag. The round 13i cases
 * (Hand back pending and failing, Taking over…, the narrow fit) save their screenshots to the ignored `.omega/w1i-screens/`.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));

/** Where the live test saves its screenshots: the ignored `.omega/` tree. */
function artifactPath(name: string): string {
  const directory = join(process.cwd(), "../../.omega/test-artifacts/viewer");
  mkdirSync(directory, { recursive: true });
  return join(directory, name);
}

/** Every command line on this host and in the container, as one string. */
function hostCommandLines(): string {
  return readdirSync("/proc").filter((entry) => /^\d+$/u.test(entry)).map((pid) => {
    try { return readFileSync(`/proc/${pid}/cmdline`, "latin1").replaceAll("\0", " "); } catch { return ""; }
  }).join("\n");
}

function containerCommandLines(container: string): string {
  return execFileSync("docker", ["exec", container, "sh", "-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f 2>/dev/null; echo; done"], { encoding: "utf8" });
}

function containerOf(nonce: string): string {
  const [id] = execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).split(/\s+/u).filter((entry) => entry.length > 0);
  if (id === undefined) throw new Error("no machine container");
  return id;
}

function containerOf2(nonce: string): string[] {
  return execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).split(/\s+/u).filter((entry) => entry.length > 0);
}

function portIsOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect({ host: "127.0.0.1", port });
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}

/**
 * The page background, and the width, padding and colour of the card with id `id`; evaluated in the page. `behind` is every distinct
 * non-transparent background of the elements stacked at a point beside the card, so a lighter layer under the card shows up there.
 */
function cardLook(id: string): { page: string; width: number; padding: string; background: string; behind: string[] } {
  const card = document.getElementById(id)!;
  const style = getComputedStyle(card);
  const box = card.getBoundingClientRect();
  // Every element under the point, found by its box and not by hit-testing: the dimmed screen layer has pointer-events off.
  const x = Math.max(2, box.left / 2);
  const y = box.top + box.height / 2;
  const stack = [...document.querySelectorAll("*")].filter((element) => {
    if (element === card || card.contains(element)) return false;
    const area = element.getBoundingClientRect();
    return area.width > 0 && area.height > 0 && area.left <= x && x < area.right && area.top <= y && y < area.bottom && getComputedStyle(element).visibility === "visible";
  });
  const behind = [...new Set(stack.map((element) => getComputedStyle(element).backgroundColor).filter((colour) => colour !== "rgba(0, 0, 0, 0)"))];
  return { page: getComputedStyle(document.body).backgroundColor, width: Math.round(card.getBoundingClientRect().width), padding: style.padding, background: style.backgroundColor, behind };
}

describe.skipIf(!LIVE)("the browser viewer on a live desktop", () => {
  it("opens in headless Chromium with the desktop's pixels, keeps the token and password out of every argv, and closes cleanly", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    const browser = await chromium.launch({ headless: true });
    try {
      const container = containerOf(made.nonce);
      // Chromium aborts the loads in flight when the host's network interfaces change, and this suite starts and removes containers all the time. The address is
      // spent by its first load, so an aborted load is retried with a new viewer; any other failure is the test's.
      let attempt = 0;
      let connectingLook: { page: string; width: number; padding: string; background: string; behind: string[] } | undefined;
      let connected: { endpoint: Awaited<ReturnType<NonNullable<typeof made.desktop.openViewer>>>; page: Page; requested: string[]; problems: string[] } | undefined;
      while (connected === undefined) {
        attempt += 1;
        const endpoint = await made.desktop.openViewer!();
        const url = endpoint.url!;
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\/[A-Za-z0-9_-]+$/u);
        expect(url).not.toContain(endpoint.password);
        const port = Number(new URL(url).port);
        // The bridge listens on loopback only, and no other address.
        const listening = execFileSync("ss", ["-H", "-ltnp", `sport = :${port}`], { encoding: "utf8" });
        expect(listening.trim().split("\n")).toHaveLength(1);
        expect(listening).toContain(`127.0.0.1:${port}`);
        expect(listening).not.toMatch(/(\*|0\.0\.0\.0|\[::\]):\d+/u);

        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const requested: string[] = [];
        const problems: string[] = [];
        const failures: string[] = [];
        page.on("request", (entry) => requested.push(entry.url()));
        page.on("requestfailed", (entry) => failures.push(entry.failure()?.errorText ?? ""));
        page.on("pageerror", (error) => problems.push(error.message));
        page.on("console", (message) => { if (message.type() === "error") problems.push(message.text()); });
        try {
          await page.goto(url, { waitUntil: "commit" });
          // Before the connection the page shows a centred card over a dimmed screen area; it is gone once the desktop connects.
          await page.waitForSelector("body[data-state=connecting] #status", { state: "visible", timeout: 5_000 });
          const connecting = await page.evaluate(() => {
            const box = document.getElementById("status")!.getBoundingClientRect();
            return {
              text: document.getElementById("status")!.textContent,
              dx: Math.abs(box.left + box.width / 2 - window.innerWidth / 2) / window.innerWidth,
              dy: Math.abs(box.top + box.height / 2 - window.innerHeight / 2) / window.innerHeight,
              dimmed: Number(getComputedStyle(document.getElementById("screen")!).opacity) < 1,
              radius: getComputedStyle(document.getElementById("status")!).borderTopLeftRadius,
              spinner: document.getElementById("spinner") !== null && document.querySelector("#status #spinner") !== null
            };
          });
          expect(connecting.spinner).toBe(true);
          connectingLook = await page.evaluate(cardLook, "status");
          expect(connecting.text).toBe("Connecting to the desktop…");
          expect(connecting.dx).toBeLessThan(0.1);
          expect(connecting.dy).toBeLessThan(0.1);
          expect(connecting.dimmed).toBe(true);
          expect(connecting.radius).toBe("8px");
          await page.screenshot({ path: artifactPath("viewer-connecting.png") });
          await page.waitForSelector("body[data-state=connected]", { timeout: 20_000 });
          const afterConnect = await page.evaluate(() => {
            const box = document.getElementById("status")!.getBoundingClientRect();
            return { top: box.top, screenOpacity: Number(getComputedStyle(document.getElementById("screen")!).opacity), text: document.getElementById("status")!.textContent };
          });
          expect(afterConnect.top).toBeLessThan(40);
          expect(afterConnect.screenOpacity).toBe(1);
          expect(afterConnect.text).not.toContain("Connecting");
          connected = { endpoint, page, requested, problems };
        } catch (error) {
          if (attempt >= 3 || !failures.some((text) => text.includes("ERR_NETWORK_CHANGED"))) {
            const shown = await page.evaluate(() => ({ state: document.body.dataset.state, status: document.getElementById("status")?.textContent })).catch(() => "no page");
            throw new Error(`the viewer did not connect: ${JSON.stringify(shown)}; failures ${JSON.stringify(failures)}; problems ${JSON.stringify(problems)}`, { cause: error });
          }
          await page.close();
          await endpoint.close();
        }
      }
      const { endpoint, page, requested, problems } = connected;
      const url = endpoint.url!;
      const token = url.split("/v/")[1]!;
      const port = Number(new URL(url).port);

      // The first picture arrives a moment after the connection; poll until the canvas holds pixels.
      const measure = () => page.evaluate(() => {
        const element = document.querySelector<HTMLCanvasElement>("#screen canvas");
        if (element === null) return { found: false, width: 0, height: 0, lit: 0 };
        const data = element.getContext("2d")!.getImageData(0, 0, element.width, element.height).data;
        let lit = 0;
        for (let index = 0; index < data.length; index += 4) if (data[index]! + data[index + 1]! + data[index + 2]! > 0) lit += 1;
        return { found: true, width: element.width, height: element.height, lit };
      });
      let canvas = await measure();
      for (let attempt = 0; attempt < 40 && canvas.lit <= 1000; attempt += 1) {
        await page.waitForTimeout(250);
        canvas = await measure();
      }
      expect(canvas.found).toBe(true);
      expect(canvas.width).toBeGreaterThan(0);
      expect(canvas.lit).toBeGreaterThan(1000);
      // 1:1: at a 1440x900 window and a 1280x800 desktop, the canvas's CSS size is the framebuffer's size, below the status bar.
      const fit = () => page.evaluate(() => {
        const element = document.querySelector<HTMLCanvasElement>("#screen canvas")!;
        const box = element.getBoundingClientRect();
        const scroller = element.parentElement!;
        return {
          css: [box.width, box.height], framebuffer: [element.width, element.height],
          belowBar: box.top >= document.getElementById("status")!.getBoundingClientRect().bottom,
          scrolls: scroller.scrollWidth > scroller.clientWidth || scroller.scrollHeight > scroller.clientHeight
        };
      });
      expect(await fit()).toEqual({ css: [1280, 800], framebuffer: [1280, 800], belowBar: true, scrolls: false });
      // A text region at 1:1: the wallpaper's hint line and the task bar label.
      const picture = (await page.locator("#screen canvas").boundingBox())!;
      await page.screenshot({ path: artifactPath("viewer-1to1.png"), clip: { x: picture.x, y: picture.y + 720, width: 1040, height: 80 } });
      // A smaller window keeps 1:1 and scrolls.
      await page.setViewportSize({ width: 1024, height: 640 });
      await page.waitForTimeout(300);
      expect(await fit()).toEqual({ css: [1280, 800], framebuffer: [1280, 800], belowBar: true, scrolls: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      // The agent holds the desktop until the person selects Take over; Hand back returns it. Escape is the desktop's key, not the viewer's.
      // The bar's sentence is #status-text; #control-note beside it says what the agent is doing around take-over.
      const control = () => page.evaluate(() => {
        const note = document.getElementById("control-note");
        return {
          control: document.body.dataset.control,
          status: document.getElementById("status-text")!.textContent,
          note: { text: note?.textContent ?? "", shown: note !== null && !note.hidden },
          takeOver: !document.getElementById("take-over")!.hidden,
          handBack: !document.getElementById("hand-back")!.hidden
        };
      });
      const xdo = (...args: string[]) => execFileSync("docker", ["exec", "--env", "DISPLAY=:99", container, "xdotool", ...args], { encoding: "utf8" }).trim();
      const pointer = () => /x:(\d+) y:(\d+)/u.exec(xdo("getmouselocation"))!.slice(1).map(Number);
      /** Clicks the canvas at desktop pixel (x, y). */
      const clickDesktop = async (x: number, y: number) => {
        const box = (await page.locator("#screen canvas").boundingBox())!;
        const scale = box.width / canvas.width;
        await page.mouse.click(box.x + x * scale, box.y + y * scale);
      };
      // A terminal that writes the first byte it reads, in hex, to a file: the proof of which key reached the desktop.
      execFileSync("docker", ["exec", "-d", "--env", "DISPLAY=:99", container, "xterm", "-title", "omega-esc-probe", "-geometry", "40x8+300+300", "-e", "sh", "-c", "stty raw -echo; dd bs=1 count=1 2>/dev/null | od -An -tx1 > /tmp/omega-esc-probe"]);
      for (let tries = 0; tries < 40; tries += 1) {
        try { if (xdo("search", "--onlyvisible", "--name", "omega-esc-probe").length > 0) break; } catch { /* not mapped yet */ }
        await page.waitForTimeout(250);
      }
      expect(await control()).toEqual({ control: "agent", status: "The agent is in control. Select Take over to use the desktop.", note: { text: "", shown: false }, takeOver: true, handBack: false });
      // Take over's accessible name is its visible label: no aria-label.
      expect(await page.evaluate(() => document.getElementById("take-over")!.getAttribute("aria-label"))).toBeNull();
      expect(await page.getByRole("button", { name: "Take over", exact: true }).count()).toBe(1);
      await page.screenshot({ path: artifactPath("viewer-control-agent.png") });
      // A click while the agent is in control sends no input and shows a hint that points at the button.
      xdo("mousemove", "--sync", "20", "20");
      await clickDesktop(640, 400);
      await page.waitForTimeout(500);
      expect(pointer()).toEqual([20, 20]);
      expect(await control()).toMatchObject({ control: "agent" });
      expect(await page.evaluate(() => { const hint = document.getElementById("hint")!; return { shown: !hint.hidden, text: hint.textContent }; }))
        .toEqual({ shown: true, text: "Select Take over (top right) to use the desktop yourself." });
      await page.screenshot({ path: artifactPath("viewer-control-hint.png") });
      // Take over is a keyboard-reachable button.
      await page.focus("#take-over");
      await page.keyboard.press("Enter");
      await page.waitForSelector('body[data-control="you"]');
      expect(await control()).toEqual({ control: "you", status: "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.", note: { text: "The agent is paused while you have control; its actions wait for Hand back.", shown: true }, takeOver: false, handBack: true });
      // Hand back's accessible name is its visible label: no aria-label; the chord stays in aria-keyshortcuts and the title.
      expect(await page.evaluate(() => {
        const button = document.getElementById("hand-back")!;
        return { label: button.getAttribute("aria-label"), text: button.textContent, keys: button.getAttribute("aria-keyshortcuts"), title: button.getAttribute("title") };
      })).toEqual({ label: null, text: "Hand back", keys: "Control+Alt+Shift+H", title: "Hand back (Ctrl+Alt+Shift+H)" });
      expect(await page.getByRole("button", { name: "Hand back", exact: true }).count()).toBe(1);
      // Input reaches the desktop: the click moves the desktop's pointer and focuses the probe terminal.
      await clickDesktop(400, 360);
      await page.waitForTimeout(300);
      expect(pointer()).toEqual([400, 360]);
      // Escape is delivered to the desktop and does not hand back.
      await page.keyboard.press("Escape");
      let probe = "";
      for (let tries = 0; tries < 40 && probe === ""; tries += 1) {
        await page.waitForTimeout(250);
        probe = execFileSync("docker", ["exec", container, "sh", "-c", "cat /tmp/omega-esc-probe 2>/dev/null || true"], { encoding: "utf8" }).trim();
      }
      expect(probe).toBe("1b");
      expect(await control()).toMatchObject({ control: "you", handBack: true });
      await page.screenshot({ path: artifactPath("viewer-control-you.png") });
      // Ctrl+Alt+Shift+H hands back from the keyboard and, once the bridge has taken it, puts the focus on Take over; Enter takes over again.
      await page.keyboard.press("Control+Alt+Shift+KeyH");
      await page.waitForSelector('body[data-control="agent"]', { timeout: 10_000 });
      expect(await control()).toMatchObject({ control: "agent", takeOver: true, handBack: false });
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("take-over");
      await page.keyboard.press("Enter");
      await page.waitForSelector('body[data-control="you"]');
      expect(await control()).toMatchObject({ control: "you", handBack: true });
      // Hand back: input stops. The page shows the agent in control once the bridge has taken it.
      await page.click("#hand-back");
      await page.waitForSelector('body[data-control="agent"]', { timeout: 10_000 });
      expect(await control()).toEqual({ control: "agent", status: "The agent is in control. Select Take over to use the desktop.", note: { text: "The agent is continuing.", shown: true }, takeOver: true, handBack: false });
      await clickDesktop(700, 500);
      await page.waitForTimeout(300);
      expect(pointer()).toEqual([400, 360]);
      // A mouse button held through the hand-back chord is let go on the desktop. The probe is a terminal with xterm's mouse reporting on,
      // which writes each press and each release it gets from the X server, 6 bytes each, to a file: a release proves the button is up.
      execFileSync("docker", ["exec", "-d", "--env", "DISPLAY=:99", container, "xterm", "-title", "omega-button-probe", "-geometry", "40x10+640+280", "-e", "sh", "-c",
        "printf '\\033[?1000h'; stty raw -echo; dd bs=1 count=12 of=/tmp/omega-button-probe 2>/dev/null; sleep 60"]);
      let probeWindow = "";
      for (let tries = 0; tries < 40 && probeWindow === ""; tries += 1) {
        try { probeWindow = xdo("search", "--onlyvisible", "--name", "omega-button-probe").split("\n")[0] ?? ""; } catch { /* not mapped yet */ }
        if (probeWindow === "") await page.waitForTimeout(250);
      }
      expect(probeWindow).not.toBe("");
      await page.waitForTimeout(500);
      const geometry = xdo("getwindowgeometry", probeWindow);
      const [probeX, probeY] = /Position: (\d+),(\d+)/u.exec(geometry)!.slice(1).map(Number);
      const [probeW, probeH] = /Geometry: (\d+)x(\d+)/u.exec(geometry)!.slice(1).map(Number);
      const probeBytes = () => execFileSync("docker", ["exec", container, "sh", "-c", "od -An -tx1 -v /tmp/omega-button-probe 2>/dev/null || true"], { encoding: "utf8" }).trim().split(/\s+/u).filter((entry) => entry.length > 0);
      await page.click("#take-over");
      // The page switches once the bridge has taken its report.
      await page.waitForSelector('body[data-control="you"]');
      expect(await control()).toMatchObject({ control: "you" });
      const held = (await page.locator("#screen canvas").boundingBox())!;
      const heldScale = held.width / canvas.width;
      await page.mouse.move(held.x + (probeX! + probeW! / 2) * heldScale, held.y + (probeY! + probeH! / 2) * heldScale);
      await page.mouse.down();
      let bytes: string[] = [];
      for (let tries = 0; tries < 40 && bytes.length < 6; tries += 1) { await page.waitForTimeout(100); bytes = probeBytes(); }
      // The press reached the desktop: ESC [ M, then button 1 (0x20), then the cell.
      expect(bytes.slice(0, 4)).toEqual(["1b", "5b", "4d", "20"]);
      expect(bytes).toHaveLength(6);
      await page.screenshot({ path: artifactPath("viewer-button-held-at-chord.png") });
      await page.keyboard.press("Control+Alt+Shift+KeyH");
      await page.waitForSelector('body[data-control="agent"]', { timeout: 10_000 });
      expect(await control()).toMatchObject({ control: "agent", takeOver: true, handBack: false });
      for (let tries = 0; tries < 40 && bytes.length < 12; tries += 1) { await page.waitForTimeout(100); bytes = probeBytes(); }
      // The release reached the desktop at hand-back, with the button still down in the browser: ESC [ M, then 0x23 (release, no modifier).
      expect(bytes.slice(6, 10)).toEqual(["1b", "5b", "4d", "23"]);
      expect(bytes.slice(10)).toEqual(bytes.slice(4, 6));
      await page.screenshot({ path: artifactPath("viewer-after-chord.png") });
      // The person lets go later: the view-only viewer sends nothing, and the agent's own pointer moves without dragging anything.
      await page.mouse.up();
      xdo("mousemove", "--sync", "400", "360");
      expect(pointer()).toEqual([400, 360]);
      expect(await control()).toMatchObject({ control: "agent" });
      expect(problems).toEqual([]);
      // The token left the address bar, nothing was loaded from outside the loopback origin, and the page does not hold the password.
      expect(new URL(page.url()).pathname).toBe("/");
      expect(page.url()).not.toContain(token);
      expect(requested.every((entry) => entry.startsWith(`http://127.0.0.1:${port}/`) || entry.startsWith(`ws://127.0.0.1:${port}/`))).toBe(true);
      expect(await page.content()).not.toContain(endpoint.password);

      // No process on the host or in the desktop has the token or the password in its argv.
      for (const lines of [hostCommandLines(), containerCommandLines(container)]) {
        expect(lines).not.toContain(endpoint.password);
        expect(lines).not.toContain(token);
      }

      // The address is spent, and a page from another origin cannot open the bridge's WebSocket.
      const second = await browser.newPage();
      const finished: string[] = [];
      second.on("requestfinished", (entry) => finished.push(new URL(entry.url()).pathname));
      const reply = await second.goto(url);
      expect(reply?.status()).toBe(404);
      await second.waitForLoadState("networkidle");
      expect(await second.locator("body").innerText()).toContain("This viewer link was already used or has expired, so reloading it will not reconnect. Ask your code or the agent for a new viewer link.");
      // The used page wears the closed state's card and footer.
      const usedPageLook = await second.evaluate(cardLook, "gone");
      const usedLook = await second.evaluate(() => {
        const card = getComputedStyle(document.getElementById("gone")!);
        return { background: card.backgroundColor, border: card.borderTopColor, radius: card.borderTopLeftRadius, size: card.fontSize, footer: document.getElementById("notice")?.textContent ?? "" };
      });
      expect(usedLook.footer).toContain("Viewer: noVNC 1.6.0 (MPL-2.0) with pako (MIT). Licenses");
      await second.screenshot({ path: artifactPath("viewer-used.png") });
      expect(finished.every((entry) => entry.startsWith("/v/") || entry === "/viewer.css")).toBe(true);
      const stranger = createServer((_request, response) => { response.setHeader("content-type", "text/html"); response.end("<!doctype html><title>x</title>"); });
      await new Promise<void>((resolve) => stranger.listen(0, "127.0.0.1", () => resolve()));
      try {
        const strangerPort = (stranger.address() as { port: number }).port;
        const third = await browser.newPage();
        await third.goto(`http://127.0.0.1:${strangerPort}/`);
        const outcome = await third.evaluate((target) => new Promise<string>((resolve) => {
          const socket = new WebSocket(target, ["omega.guess"]);
          socket.onopen = () => resolve("open");
          socket.onerror = () => resolve("refused");
        }), `ws://127.0.0.1:${port}/ws`);
        expect(outcome).toBe("refused");
      } finally {
        await new Promise<void>((resolve) => stranger.close(() => resolve()));
      }

      await endpoint.close();
      await page.waitForSelector("body[data-state=closed]", { timeout: 10_000 });
      // The closed state is plain to see: the canvas is dimmed and the sentence sits at the centre of the window.
      const closedView = await page.evaluate(() => {
        const box = document.getElementById("status")!.getBoundingClientRect();
        return {
          opacity: Number(getComputedStyle(document.getElementById("screen")!).opacity),
          text: document.getElementById("status")!.textContent,
          dx: Math.abs(box.left + box.width / 2 - window.innerWidth / 2) / window.innerWidth,
          dy: Math.abs(box.top + box.height / 2 - window.innerHeight / 2) / window.innerHeight
        };
      });
      expect(closedView.opacity).toBeLessThan(1);
      expect(closedView.text).toBe("This viewer has closed or lost its connection to the desktop. Ask your code or the agent for a new viewer link.");
      expect(closedView.dx).toBeLessThan(0.1);
      expect(closedView.dy).toBeLessThan(0.1);
      const closedLook = await page.evaluate(() => {
        const card = getComputedStyle(document.getElementById("status")!);
        return { background: card.backgroundColor, border: card.borderTopColor, radius: card.borderTopLeftRadius, size: card.fontSize, footer: document.getElementById("notice")?.textContent ?? "" };
      });
      expect(usedLook).toEqual(closedLook);
      // One look for all three pages: the same page background, and a card of the same width, padding and colour.
      const closedPageLook = await page.evaluate(cardLook, "status");
      expect(connectingLook).toBeDefined();
      for (const other of [usedPageLook, closedPageLook]) {
        expect(connectingLook).toEqual({ page: other.page, width: other.width, padding: other.padding, background: other.background, behind: other.behind });
      }
      // The background around each card computes to exactly #1e1e1e: no lighter layer behind the connecting card.
      expect(connectingLook!.page).toBe("rgb(30, 30, 30)");
      for (const look of [connectingLook!, usedPageLook, closedPageLook]) expect(look.behind).toEqual(["rgb(30, 30, 30)"]);
      await page.screenshot({ path: artifactPath("viewer-closed.png") });
      expect(await portIsOpen(port)).toBe(false);
      expect(await portIsOpen(endpoint.port)).toBe(false);
      expect(containerCommandLines(container)).not.toContain("x11vnc -display");
    } finally {
      await browser.close();
      await made.close();
    }
  }, 180_000);

  it("closes the browser viewer with the desktop, and keeps one viewer at a time", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    const first = await made.desktop.openViewer!();
    const port = Number(new URL(first.url!).port);
    expect(await portIsOpen(port)).toBe(true);
    await expect(made.desktop.openViewer!()).rejects.toMatchObject({ reason: "viewer_already_open" });
    await made.close();
    expect(await portIsOpen(port)).toBe(false);
    expect(await portIsOpen(first.port)).toBe(false);
    expect(containerOf2(made.nonce)).toEqual([]);
  }, 120_000);

  it("refuses the address after close() and lets a later viewer open with a new address", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    try {
      const first = await made.desktop.openViewer!();
      await first.close();
      await expect(fetch(first.url!)).rejects.toThrow();
      const second = await made.desktop.openViewer!();
      expect(second.url).not.toBe(first.url);
      const reply = await fetch(second.url!);
      expect(reply.status).toBe(200);
      await second.close();
    } finally {
      await made.close();
    }
  }, 120_000);
});

/** The refusal the agent gets while the person is in control in the viewer. */
const PERSON_IN_CONTROL = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";

/**
 * Opens `url` in a new page and waits until the desktop is connected with the agent in control. Chromium aborts the loads in flight when the
 * host's network interfaces change, and the address is spent by its first load, so an aborted load is retried with a new viewer.
 */
async function openConnected(browser: Browser, open: () => Promise<{ readonly url?: string; close(): Promise<void> }>): Promise<{ page: Page; endpoint: { readonly url?: string; close(): Promise<void> } }> {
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

/** A started `DockerDesktop` with its browser viewer connected in headless Chromium; everything is closed and removed after `body`. */
async function withDockerViewer(body: (desktop: DockerDesktop, page: Page) => Promise<void>): Promise<void> {
  const desktop = new DockerDesktop({ image: IMAGE, name: `omega-cu-viewer-control-${randomBytes(3).toString("hex")}` });
  await desktop.start();
  try {
    const browser = await chromium.launch({ headless: true });
    try {
      const { page, endpoint } = await openConnected(browser, () => desktop.openViewer());
      try {
        await body(desktop, page);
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
}

type Outcome = { readonly settled: "resolved" } | { readonly settled: "rejected"; readonly error: unknown } | { readonly settled: "pending" };
/** How `promise` stands after at most `ms`: resolved, rejected (with the error) or still pending. */
function within(promise: Promise<unknown>, ms: number): Promise<Outcome> {
  return Promise.race([
    promise.then((): Outcome => ({ settled: "resolved" }), (error: unknown): Outcome => ({ settled: "rejected", error })),
    new Promise<Outcome>((resolve) => setTimeout(() => resolve({ settled: "pending" }), ms))
  ]);
}

describe.skipIf(!LIVE)("the browser viewer on a live Docker desktop", () => {
  it("refuses the agent's input while the person is in control, keeps the screenshots and the cursor position, and takes input again after Hand back", async () => {
    await withDockerViewer(async (desktop, page) => {
      // The agent holds the desktop: its input lands.
      await desktop.perform({ type: "move", x: 20, y: 20 });
      expect(await desktop.cursorPosition()).toEqual({ x: 20, y: 20 });

      await page.click("#take-over");
      await page.waitForSelector("body[data-control=\"you\"]", { timeout: 10_000 });

      // The person is in control: the agent's click is refused before any input runs, and the pointer stays put.
      const refused = desktop.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 1 });
      await expect(refused).rejects.toBeInstanceOf(ComputerDesktopError);
      await expect(refused).rejects.toMatchObject({ reason: "person_in_control", message: PERSON_IN_CONTROL });
      await expect(desktop.perform({ type: "type", text: "should not appear" })).rejects.toMatchObject({ reason: "person_in_control" });
      expect(await desktop.cursorPosition()).toEqual({ x: 20, y: 20 });
      // The agent still sees the screen.
      const png = await desktop.screenshot();
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const zoomed = await desktop.zoom([0, 0, 200, 100]);
      expect([...zoomed.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      await page.click("#hand-back");
      await page.waitForSelector("body[data-control=\"agent\"]", { timeout: 10_000 });

      // The page went view-only before it reported the hand-back, and shows the agent in control once the bridge took it; the agent's click lands.
      let landed = false;
      for (let tries = 0; tries < 50 && !landed; tries += 1) {
        try {
          await desktop.perform({ type: "click", x: 900, y: 300, button: "left", clicks: 1 });
          landed = true;
        } catch (error) {
          if (!(error instanceof ComputerDesktopError) || (error.reason as string) !== "person_in_control") throw error;
          await page.waitForTimeout(100);
        }
      }
      expect(landed).toBe(true);
      expect(await desktop.cursorPosition()).toEqual({ x: 900, y: 300 });
    });
  }, 180_000);

  it("aborts a key the agent holds when the person takes over, with person_in_control, and takes input again after Hand back", async () => {
    await withDockerViewer(async (desktop, page) => {
      // A ten-second hold, well under way when the person presses Take over.
      const held = desktop.perform({ type: "hold_key", key: "Shift_L", duration: 10 });
      void held.catch(() => undefined);
      await page.waitForTimeout(1_000);

      const tookAt = Date.now();
      await page.click("#take-over");
      await page.waitForSelector("body[data-control=\"you\"]", { timeout: 10_000 });
      const outcome = await within(held, 3_000);
      expect(outcome.settled).toBe("rejected");
      const error = (outcome as { readonly error?: unknown }).error;
      expect(error).toBeInstanceOf(ComputerDesktopError);
      expect(error).toMatchObject({ reason: "person_in_control", message: PERSON_IN_CONTROL });
      // Promptly: nowhere near the rest of the ten seconds.
      expect(Date.now() - tookAt).toBeLessThan(5_000);

      // The abort did not block the desktop: after Hand back the agent's input runs.
      await page.click("#hand-back");
      await page.waitForSelector("body[data-control=\"agent\"]", { timeout: 10_000 });
      let landed = false;
      for (let tries = 0; tries < 50 && !landed; tries += 1) {
        try {
          await desktop.perform({ type: "move", x: 321, y: 123 });
          landed = true;
        } catch (caught) {
          if (!(caught instanceof ComputerDesktopError) || (caught.reason as string) !== "person_in_control") throw caught;
          await page.waitForTimeout(100);
        }
      }
      expect(landed).toBe(true);
      expect(await desktop.cursorPosition()).toEqual({ x: 321, y: 123 });
    });
  }, 180_000);

  it("says the agent is paused while the person is in control and continuing after Hand back, outlines the canvas without moving it, and styles a failed Take over as an error with a way out on the second failure", async () => {
    await withDockerViewer(async (_desktop, page) => {
      const PAUSED = "The agent is paused while you have control; its actions wait for Hand back.";
      const CONTINUING = "The agent is continuing.";
      const TAKE_OVER_FAILED = "Take over did not reach the desktop. Select Take over to try again.";
      const FALLBACK = "If it keeps failing, close this tab and open the desktop viewer again from your app.";
      const note = () => page.evaluate(() => {
        const element = document.getElementById("control-note");
        return { text: element?.textContent ?? "", shown: element !== null && !element.hidden };
      });
      // The canvas's place and size, its framebuffer, and its computed outline.
      const frame = () => page.evaluate(() => {
        const element = document.querySelector<HTMLCanvasElement>("#screen canvas")!;
        const box = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          box: { x: box.x, y: box.y, width: box.width, height: box.height }, framebuffer: [element.width, element.height],
          outline: { style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, offset: style.outlineOffset }
        };
      });
      // Round 13i: a failure and its way-out line share one error box, the hints column; the lines inside it have no box of their own.
      const hints = () => page.evaluate(() => {
        const hint = document.getElementById("hint")!;
        const fallback = document.getElementById("hint-fallback");
        const look = getComputedStyle(hint);
        const box = getComputedStyle(document.getElementById("hints")!);
        return {
          hint: { shown: !hint.hidden, text: hint.textContent, error: hint.classList.contains("hint-error") },
          fallback: { shown: fallback !== null && !fallback.hidden, text: fallback?.textContent ?? "" },
          look: { color: look.color, background: look.backgroundColor, borderWidth: look.borderTopWidth, before: getComputedStyle(hint, "::before").content },
          box: { background: box.backgroundColor, border: box.borderTopColor, borderWidth: box.borderTopWidth, color: box.color }
        };
      });
      await page.waitForFunction(() => { const element = document.querySelector<HTMLCanvasElement>("#screen canvas"); return element !== null && element.width === 1280 && element.height === 800; }, undefined, { timeout: 20_000 });
      await page.waitForTimeout(300);

      // The agent is in control: no note, and no outline on the canvas.
      expect(await note()).toEqual({ text: "", shown: false });
      const before = await frame();
      expect(before.box.width).toBe(1280);
      expect(before.box.height).toBe(800);
      // No outline is drawn: this Chromium reports outline-width's specified value (medium, 3px) with outline-style none, so the style is the check.
      expect(before.outline.style).toBe("none");

      // A click on the desktop while the agent is in control: the plain hint, not the error style.
      const box = (await page.locator("#screen canvas").boundingBox())!;
      await page.mouse.click(box.x + 640, box.y + 400);
      expect(await hints()).toMatchObject({ hint: { shown: true, text: "Select Take over (top right) to use the desktop yourself.", error: false }, fallback: { shown: false } });

      // Take over: the note says the agent is paused, and the canvas wears a 3px green outline (the bar's #22c55e) at the same place and size, still 1:1.
      await page.click("#take-over");
      await page.waitForSelector('body[data-control="you"]', { timeout: 10_000 });
      expect(await note()).toEqual({ text: PAUSED, shown: true });
      const taken = await frame();
      expect(taken.outline).toEqual({ style: "solid", width: "3px", color: "rgb(34, 197, 94)", offset: "-3px" });
      expect(taken.box).toEqual(before.box);
      expect(taken.box).toMatchObject({ width: 1280, height: 800 });
      expect(taken.framebuffer).toEqual([1280, 800]);
      await page.screenshot({ path: artifactPath("viewer-r13f-paused-frame.png") });

      // Hand back: the note says the agent is continuing, then goes within about four seconds; the outline is gone and the canvas has not moved.
      await page.click("#hand-back");
      await page.waitForSelector('body[data-control="agent"]', { timeout: 10_000 });
      const handedAt = Date.now();
      expect(await note()).toEqual({ text: CONTINUING, shown: true });
      const handed = await frame();
      expect(handed.outline.style).toBe("none");
      expect(handed.box).toEqual(before.box);
      await page.screenshot({ path: artifactPath("viewer-r13f-continuing.png") });
      await page.waitForFunction(() => { const element = document.getElementById("control-note")!; return element.hidden && element.textContent === ""; }, undefined, { timeout: 4_000 });
      expect(Date.now() - handedAt).toBeLessThan(4_500);
      expect(await note()).toEqual({ text: "", shown: false });

      // Take over fails: the bridge never hears it. The hint is an error (amber, a warning sign), with no way-out line yet.
      await page.route("**/control", (route) => route.abort());
      await page.click("#take-over");
      await page.waitForFunction((text) => { const hint = document.getElementById("hint")!; return !hint.hidden && hint.textContent === text; }, TAKE_OVER_FAILED, { timeout: 10_000 });
      const failed = await hints();
      expect(failed.hint).toEqual({ shown: true, text: TAKE_OVER_FAILED, error: true });
      expect(failed.fallback).toEqual({ shown: false, text: "" });
      expect(failed.box).toEqual({ background: "rgb(61, 34, 0)", border: "rgb(245, 158, 11)", borderWidth: "1px", color: "rgb(253, 230, 138)" });
      expect(failed.look).toMatchObject({ color: "rgb(253, 230, 138)", background: "rgba(0, 0, 0, 0)", borderWidth: "0px" });
      expect(failed.look.before).toContain("\u26A0");
      expect(await page.evaluate(() => document.body.dataset.control)).toBe("agent");
      expect(await note()).toEqual({ text: "", shown: false });
      await page.screenshot({ path: artifactPath("viewer-r13f-failed-hint.png") });

      // A second failure in a row adds the way out.
      await page.click("#take-over");
      await page.waitForFunction(() => { const fallback = document.getElementById("hint-fallback"); return fallback !== null && !fallback.hidden; }, undefined, { timeout: 10_000 });
      const again = await hints();
      expect(again.hint).toEqual({ shown: true, text: TAKE_OVER_FAILED, error: true });
      expect(again.fallback).toEqual({ shown: true, text: FALLBACK });
      // Round 13i: the way-out line sits in the failure's own box, with no box of its own.
      expect(await page.evaluate(errorBox)).toMatchObject({
        box: { background: "rgb(61, 34, 0)", border: "rgb(245, 158, 11)", borderWidth: "1px" },
        hint: { shown: true, inside: true }, fallback: { shown: true, inside: true, background: "rgba(0, 0, 0, 0)", borderWidth: "0px", color: "rgb(253, 230, 138)" }
      });
      expect(await page.evaluate(() => document.body.dataset.control)).toBe("agent");
      await page.screenshot({ path: artifactPath("viewer-r13f-fallback.png") });

      // The bridge is reachable again: Take over works, and the error hint and the way-out line are gone.
      await page.unroute("**/control");
      await page.click("#take-over");
      await page.waitForSelector('body[data-control="you"]', { timeout: 10_000 });
      expect(await note()).toEqual({ text: PAUSED, shown: true });
      expect(await hints()).toMatchObject({ hint: { shown: false, error: false }, fallback: { shown: false } });
      expect((await frame()).outline).toMatchObject({ style: "solid", width: "3px", color: "rgb(34, 197, 94)" });
    });
  }, 180_000);
});

/** Where the round 13i live cases save their screenshots: the ignored `.omega/w1i-screens/`. */
function screenPath(name: string): string {
  const directory = join(process.cwd(), "../../.omega/w1i-screens");
  mkdirSync(directory, { recursive: true });
  return join(directory, name);
}

/**
 * The error box below the bar, evaluated in the page: the hints column's own look, and for the hint and the way-out line whether each is
 * shown, whether it sits inside the column's box, and its own background, border width and colour.
 */
function errorBox(): {
  box: { background: string; border: string; borderWidth: string; color: string };
  hint: { shown: boolean; inside: boolean; background: string; borderWidth: string; color: string };
  fallback: { shown: boolean; inside: boolean; background: string; borderWidth: string; color: string };
  belowBar: boolean;
  gapBelowBar: number;
} {
  const column = document.getElementById("hints")!.getBoundingClientRect();
  const bar = document.getElementById("status")!.getBoundingClientRect();
  const line = (id: string) => {
    const element = document.getElementById(id)!;
    const area = element.getBoundingClientRect();
    const look = getComputedStyle(element);
    return {
      shown: !element.hidden,
      inside: area.width > 0 && area.left >= column.left - 0.5 && area.right <= column.right + 0.5 && area.top >= column.top - 0.5 && area.bottom <= column.bottom + 0.5,
      background: look.backgroundColor, borderWidth: look.borderTopWidth, color: look.color
    };
  };
  const box = getComputedStyle(document.getElementById("hints")!);
  return {
    box: { background: box.backgroundColor, border: box.borderTopColor, borderWidth: box.borderTopWidth, color: box.color },
    hint: line("hint"), fallback: line("hint-fallback"),
    belowBar: column.top >= bar.bottom - 0.5, gapBelowBar: column.top - bar.bottom
  };
}

/** What the page shows around a change of control, evaluated in the page. */
function controlView(): {
  control: string | null; pending: string | null; status: string;
  handBack: { shown: boolean; disabled: boolean; text: string; cursor: string; background: string };
  takeOver: { shown: boolean; disabled: boolean; text: string };
  hint: { shown: boolean; text: string; error: boolean };
  fallback: { shown: boolean; text: string };
  note: { shown: boolean; text: string };
  bar: string; frame: string; focused: string;
} {
  const handBack = document.getElementById("hand-back") as HTMLButtonElement;
  const takeOver = document.getElementById("take-over") as HTMLButtonElement;
  const hint = document.getElementById("hint")!;
  const fallback = document.getElementById("hint-fallback")!;
  const note = document.getElementById("control-note")!;
  const canvas = document.querySelector("#screen canvas");
  const frame = canvas === null ? undefined : getComputedStyle(canvas);
  return {
    control: document.body.dataset.control ?? null,
    pending: document.body.dataset.pending ?? null,
    status: document.getElementById("status-text")!.textContent ?? "",
    handBack: { shown: !handBack.hidden, disabled: handBack.disabled, text: handBack.textContent ?? "", cursor: getComputedStyle(handBack).cursor, background: getComputedStyle(handBack).backgroundColor },
    takeOver: { shown: !takeOver.hidden, disabled: takeOver.disabled, text: takeOver.textContent ?? "" },
    hint: { shown: !hint.hidden, text: hint.textContent ?? "", error: hint.classList.contains("hint-error") },
    fallback: { shown: !fallback.hidden, text: fallback.textContent ?? "" },
    note: { shown: !note.hidden, text: note.textContent ?? "" },
    bar: getComputedStyle(document.getElementById("status")!).borderLeftColor,
    frame: frame === undefined || frame.outlineStyle === "none" ? "none" : `${frame.outlineStyle} ${frame.outlineWidth} ${frame.outlineColor}`,
    focused: document.activeElement?.id ?? ""
  };
}

/** The canvas's box against the window and the bar, its framebuffer, and whether the screen area scrolls; evaluated in the page. */
function canvasFit(): { left: number; top: number; right: number; bottom: number; width: number; height: number; framebuffer: number[]; window: number[]; barBottom: number; scrolls: boolean } {
  const canvas = document.querySelector<HTMLCanvasElement>("#screen canvas")!;
  const box = canvas.getBoundingClientRect();
  const scroller = canvas.parentElement!;
  return {
    left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height,
    framebuffer: [canvas.width, canvas.height], window: [innerWidth, innerHeight],
    barBottom: document.getElementById("status")!.getBoundingClientRect().bottom,
    scrolls: scroller.scrollWidth > scroller.clientWidth || scroller.scrollHeight > scroller.clientHeight
  };
}

/** Polls the desktop's pointer until it is at (x, y) or 3 s have passed; returns where it is. */
async function pointerAt(desktop: DockerDesktop, page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  let at = await desktop.cursorPosition();
  for (let tries = 0; tries < 30 && (at.x !== x || at.y !== y); tries += 1) {
    await page.waitForTimeout(100);
    at = await desktop.cursorPosition();
  }
  return at;
}

describe.skipIf(!LIVE)("round 13i: Hand back pending and failing, Taking over…, and the narrow fit on a live Docker desktop", () => {
  const YOU = "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.";
  const AGENT = "The agent is in control. Select Take over to use the desktop.";
  const PAUSED = "The agent is paused while you have control; its actions wait for Hand back.";
  const CONTINUING = "The agent is continuing.";
  const HANDING_BACK = "Handing back…";
  const HANDING_BACK_STATUS = "Handing back… the agent will continue.";
  const HAND_BACK_FAILED = "Hand back did not reach the desktop. Select Hand back to try again.";
  const FALLBACK = "If it keeps failing, close this tab and open the desktop viewer again from your app.";
  const GREEN = "rgb(34, 197, 94)";
  const BLUE = "rgb(59, 130, 246)";
  const FRAME = `solid 3px ${GREEN}`;
  /** The disabled look of Take over and Hand back: #9ca3af. */
  const GREY = "rgb(156, 163, 175)";

  const desktopReady = (page: Page) => page.waitForFunction(() => { const canvas = document.querySelector<HTMLCanvasElement>("#screen canvas"); return canvas !== null && canvas.width === 1280 && canvas.height === 800; }, undefined, { timeout: 20_000 });
  /** Clicks the canvas at desktop pixel (x, y), through whatever scale the canvas is drawn at. */
  const clickDesktop = async (page: Page, x: number, y: number) => {
    const box = (await page.locator("#screen canvas").boundingBox())!;
    await page.mouse.click(box.x + (x * box.width) / 1280, box.y + (y * box.height) / 800);
  };

  it("keeps the person in control with the green bar and frame while Hand back is pending and after every try fails, offers Hand back again with the focus, adds the way-out line in the same box on the second failure, and hands back once the bridge takes it", async () => {
    await withDockerViewer(async (desktop, page) => {
      await desktopReady(page);
      await page.click("#take-over");
      await page.waitForSelector('body[data-control="you"]', { timeout: 10_000 });
      // Every sentence the bar shows from here on: the agent sentence must not show while the bridge still has the person in control.
      await page.evaluate(() => {
        const seen: string[] = [];
        (window as unknown as { omegaSeen: string[] }).omegaSeen = seen;
        const text = document.getElementById("status-text")!;
        new MutationObserver(() => seen.push(text.textContent ?? "")).observe(text, { childList: true, characterData: true, subtree: true });
      });
      const seen = () => page.evaluate(() => [...(window as unknown as { omegaSeen: string[] }).omegaSeen]);
      // The person's input reaches the desktop.
      await clickDesktop(page, 300, 200);
      expect(await pointerAt(desktop, page, 300, 200)).toEqual({ x: 300, y: 200 });

      // The bridge never hears a hand-back: each try is held for 2 s at the route and then aborted. Every other request goes through.
      let failing = true;
      let agentTries = 0;
      await page.route("**/control", async (route: Route) => {
        if (failing && route.request().postData() === "agent") {
          agentTries += 1;
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await route.abort();
          return;
        }
        await route.continue();
      });

      // Selecting Hand back: the person stays in control (green bar, green frame), the bar and the disabled Hand back say Handing back…
      await page.click("#hand-back");
      await page.waitForFunction(() => document.body.dataset.pending === "hand-back", undefined, { timeout: 5_000 });
      const pending = await page.evaluate(controlView);
      expect(pending).toMatchObject({
        control: "you", pending: "hand-back", status: HANDING_BACK_STATUS,
        handBack: { shown: true, disabled: true, text: HANDING_BACK, cursor: "progress", background: GREY },
        takeOver: { shown: false }, hint: { shown: false }, fallback: { shown: false }, bar: GREEN, frame: FRAME
      });
      await page.screenshot({ path: screenPath("handing-back.png") });
      // While it is pending the viewer is view-only: a click on the desktop does not reach it.
      await clickDesktop(page, 700, 500);
      await page.waitForTimeout(300);
      expect(await desktop.cursorPosition()).toEqual({ x: 300, y: 200 });
      // The chord while the hand-back is pending sends nothing more.
      await page.keyboard.press("Control+Alt+Shift+KeyH");
      expect(await page.evaluate(() => document.body.dataset.pending)).toBe("hand-back");

      // Every try failed: the person is in control as before, with input on, the failure in the error box and the focus on Hand back.
      await page.waitForFunction((text) => { const hint = document.getElementById("hint")!; return !hint.hidden && hint.textContent === text; }, HAND_BACK_FAILED, { timeout: 20_000 });
      expect(agentTries).toBe(3);
      expect(await page.evaluate(controlView)).toEqual({
        control: "you", pending: null, status: YOU,
        handBack: { shown: true, disabled: false, text: "Hand back", cursor: "pointer", background: GREEN },
        takeOver: { shown: false, disabled: false, text: "Take over" },
        hint: { shown: true, text: HAND_BACK_FAILED, error: true }, fallback: { shown: false, text: "" },
        note: { shown: true, text: PAUSED }, bar: GREEN, frame: FRAME, focused: "hand-back"
      });
      const first = await page.evaluate(errorBox);
      expect(first).toMatchObject({
        box: { background: "rgb(61, 34, 0)", border: "rgb(245, 158, 11)", borderWidth: "1px", color: "rgb(253, 230, 138)" },
        hint: { shown: true, inside: true, background: "rgba(0, 0, 0, 0)", borderWidth: "0px", color: "rgb(253, 230, 138)" },
        fallback: { shown: false }, belowBar: true
      });
      expect(first.gapBelowBar).toBeLessThan(12);
      await page.screenshot({ path: screenPath("handback-failed.png") });
      await clickDesktop(page, 500, 300);
      expect(await pointerAt(desktop, page, 500, 300)).toEqual({ x: 500, y: 300 });

      // A second Hand back that fails after every try: the way-out line joins the failure in the same box.
      await page.click("#hand-back");
      await page.waitForFunction(() => document.body.dataset.pending === "hand-back", undefined, { timeout: 5_000 });
      expect(await page.evaluate(controlView)).toMatchObject({ control: "you", status: HANDING_BACK_STATUS, hint: { shown: false }, fallback: { shown: false }, bar: GREEN, frame: FRAME });
      await page.waitForFunction(() => { const fallback = document.getElementById("hint-fallback")!; return !fallback.hidden; }, undefined, { timeout: 20_000 });
      expect(agentTries).toBe(6);
      const second = await page.evaluate(controlView);
      expect(second).toMatchObject({
        control: "you", pending: null, status: YOU,
        handBack: { shown: true, disabled: false, text: "Hand back" }, takeOver: { shown: false },
        hint: { shown: true, text: HAND_BACK_FAILED, error: true }, fallback: { shown: true, text: FALLBACK },
        note: { shown: true, text: PAUSED }, bar: GREEN, frame: FRAME, focused: "hand-back"
      });
      expect(await page.evaluate(errorBox)).toMatchObject({
        box: { background: "rgb(61, 34, 0)", border: "rgb(245, 158, 11)", borderWidth: "1px" },
        hint: { shown: true, inside: true, background: "rgba(0, 0, 0, 0)", borderWidth: "0px" },
        fallback: { shown: true, inside: true, background: "rgba(0, 0, 0, 0)", borderWidth: "0px", color: "rgb(253, 230, 138)" },
        belowBar: true
      });
      await page.screenshot({ path: screenPath("merged-error-box.png") });
      expect(await seen()).not.toContain(AGENT);
      expect(await seen()).toContain(HANDING_BACK_STATUS);

      // The bridge is reachable again: Hand back goes through, the agent is in control and continuing, and the focus is on Take over.
      failing = false;
      await page.unroute("**/control");
      await page.click("#hand-back");
      await page.waitForSelector('body[data-control="agent"]', { timeout: 10_000 });
      expect(await page.evaluate(controlView)).toEqual({
        control: "agent", pending: null, status: AGENT,
        handBack: { shown: false, disabled: false, text: "Hand back", cursor: "pointer", background: GREEN },
        takeOver: { shown: true, disabled: false, text: "Take over" },
        hint: { shown: false, text: "", error: false }, fallback: { shown: false, text: "" },
        note: { shown: true, text: CONTINUING }, bar: BLUE, frame: "none", focused: "take-over"
      });
      let landed = false;
      for (let tries = 0; tries < 50 && !landed; tries += 1) {
        try {
          await desktop.perform({ type: "move", x: 222, y: 111 });
          landed = true;
        } catch (error) {
          if (!(error instanceof ComputerDesktopError) || (error.reason as string) !== "person_in_control") throw error;
          await page.waitForTimeout(100);
        }
      }
      expect(landed).toBe(true);
      expect(await desktop.cursorPosition()).toEqual({ x: 222, y: 111 });
    });
  }, 180_000);

  it("says Taking over… the agent will pause in the bar while Take over is pending, with the busy look on the disabled button", async () => {
    await withDockerViewer(async (_desktop, page) => {
      await desktopReady(page);
      let held: Route | undefined;
      await page.route("**/control", async (route: Route) => {
        if (held === undefined && route.request().postData() === "you") { held = route; return; }
        await route.continue();
      });
      await page.click("#take-over");
      await page.waitForFunction(() => document.body.dataset.pending === "take-over", undefined, { timeout: 5_000 });
      const pending = await page.evaluate(() => {
        const button = document.getElementById("take-over") as HTMLButtonElement;
        const look = getComputedStyle(button);
        return {
          control: document.body.dataset.control, pending: document.body.dataset.pending, status: document.getElementById("status-text")!.textContent,
          button: { text: button.textContent, disabled: button.disabled, shown: !button.hidden, cursor: look.cursor, background: look.backgroundColor, border: look.borderTopColor, color: look.color }
        };
      });
      expect(pending).toEqual({
        control: "agent", pending: "take-over", status: "Taking over… the agent will pause.",
        button: { text: "Taking over…", disabled: true, shown: true, cursor: "progress", background: GREY, border: GREY, color: "rgb(17, 17, 17)" }
      });
      await page.screenshot({ path: screenPath("taking-over.png") });
      // Let the held answer through first: unroute() would settle a route it still holds.
      await held!.continue();
      await page.unroute("**/control");
      await page.waitForSelector('body[data-control="you"]', { timeout: 10_000 });
      expect(await page.evaluate(controlView)).toMatchObject({
        control: "you", pending: null, status: YOU, takeOver: { shown: false, disabled: false, text: "Take over" },
        handBack: { shown: true, disabled: false, text: "Hand back" }, note: { shown: true, text: PAUSED }, bar: GREEN, frame: FRAME
      });
    });
  }, 180_000);

  it("scales the whole desktop down to fit at 390 px wide, its aspect kept and a click landing where it is made, and draws it 1:1 at 1400 px", async () => {
    await withDockerViewer(async (desktop, page) => {
      await desktopReady(page);
      await page.click("#take-over");
      await page.waitForSelector('body[data-control="you"]', { timeout: 10_000 });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => { const box = document.querySelector("#screen canvas")!.getBoundingClientRect(); return box.width > 0 && box.right <= innerWidth + 0.5; }, undefined, { timeout: 10_000 });
      await page.waitForTimeout(300);
      const narrow = await page.evaluate(canvasFit);
      expect(narrow.window).toEqual([390, 844]);
      expect(narrow.framebuffer).toEqual([1280, 800]);
      // The whole desktop is in the window, below the bar, scaled down with its 1280:800 aspect kept.
      expect(narrow.left).toBeGreaterThanOrEqual(0);
      expect(narrow.right).toBeLessThanOrEqual(390 + 0.5);
      expect(narrow.top).toBeGreaterThanOrEqual(narrow.barBottom - 0.5);
      expect(narrow.bottom).toBeLessThanOrEqual(844 + 0.5);
      expect(narrow.width).toBeLessThan(1280);
      expect(narrow.width).toBeGreaterThan(390 * 0.9);
      expect(Math.abs(narrow.width / narrow.height / (1280 / 800) - 1)).toBeLessThan(0.01);
      expect(narrow.scrolls).toBe(false);
      await page.screenshot({ path: screenPath("narrow-390.png") });
      // noVNC maps the pointer through its scale: a click lands on the desktop where it was made, within a desktop pixel or two of rounding.
      await clickDesktop(page, 320, 600);
      await page.waitForTimeout(300);
      const at = await desktop.cursorPosition();
      const slack = Math.ceil(1280 / narrow.width) + 1;
      expect(Math.abs(at.x - 320)).toBeLessThanOrEqual(slack);
      expect(Math.abs(at.y - 600)).toBeLessThanOrEqual(slack);

      // At 960 px and wider the desktop is drawn 1:1 again, and a click lands on the exact pixel.
      await page.setViewportSize({ width: 1400, height: 1000 });
      await page.waitForFunction(() => document.querySelector("#screen canvas")!.getBoundingClientRect().width === 1280, undefined, { timeout: 10_000 });
      await page.waitForTimeout(300);
      const wide = await page.evaluate(canvasFit);
      expect([wide.width, wide.height]).toEqual([1280, 800]);
      expect(wide.framebuffer).toEqual([1280, 800]);
      expect(wide.top).toBeGreaterThanOrEqual(wide.barBottom - 0.5);
      await clickDesktop(page, 900, 300);
      expect(await pointerAt(desktop, page, 900, 300)).toEqual({ x: 900, y: 300 });
    });
  }, 180_000);
});
