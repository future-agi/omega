import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { vncAuthenticate } from "./vnc-des-test-helper.js";

/**
 * A person can watch and take over a machine desktop: `openViewer()` on the desktop of `createMachineDesktop` gives a loopback VNC endpoint
 * onto the machine container's screen. The test connects a raw TCP client, reads the RFB greeting, closes the endpoint and shows the port
 * is closed and no x11vnc is left in the machine. While the person is in control in the browser viewer, the agent's input is refused.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/machine-desktop-viewer.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_COMPUTER_USE_IMAGE names another tag.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));

function containersOf(nonce: string): string[] {
  return execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).split(/\s+/u).filter((id) => id.length > 0);
}

function x11vncProcesses(container: string): number {
  const listing = execFileSync("docker", ["exec", container, "sh", "-c", "cat /proc/[0-9]*/comm 2>/dev/null | grep -c '^x11vnc$' || true"], { encoding: "utf8" });
  return Number(listing.trim());
}

/** Every process's command line in the container, as one string, and the private password directories it holds. */
function commandLines(container: string): string {
  return execFileSync("docker", ["exec", container, "sh", "-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f 2>/dev/null; echo; done"], { encoding: "utf8" });
}

function passwordFiles(container: string): string {
  return execFileSync("docker", ["exec", container, "sh", "-c", "ls -d /tmp/omega-vnc.* 2>/dev/null; true"], { encoding: "utf8" }).trim();
}

function greeting(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("data", (chunk: Buffer) => { socket.destroy(); resolve(chunk.toString("latin1")); });
    socket.once("error", reject);
  });
}

function portIsOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect({ host: "127.0.0.1", port });
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}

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

/**
 * How many bytes the terminal's `cat` has written to `path` in the machine, read through `docker exec` so the reading is no input and
 * does not go through the desktop at all. A file that is not there yet reads as -1.
 */
function typedBytes(container: string, path: string): number {
  return Number(execFileSync("docker", ["exec", container, "sh", "-c", `stat -c %s ${path} 2>/dev/null || echo -1`], { encoding: "utf8" }).trim());
}

function typedText(container: string, path: string): string {
  return execFileSync("docker", ["exec", container, "cat", path], { encoding: "utf8" });
}

/** Polls `read` until `done` holds of what it returns, or fails after `ms`. */
async function until<T>(read: () => T, done: (value: T) => boolean, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what}: still ${String(value)} after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!LIVE)("the machine desktop's viewer", () => {
  it("serves the RFB greeting on a loopback port, closes with its endpoint and leaves no x11vnc or container", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    try {
      const [container] = containersOf(made.nonce);
      expect(container).toBeDefined();
      expect(x11vncProcesses(container!)).toBe(0);
      const endpoint = await made.desktop.openViewer!();
      expect(endpoint.host).toBe("127.0.0.1");
      expect(x11vncProcesses(container!)).toBe(1);
      expect(await greeting(endpoint.port)).toMatch(/^RFB 003\.00\d\n$/u);
      await endpoint.close();
      expect(await portIsOpen(endpoint.port)).toBe(false);
      expect(x11vncProcesses(container!)).toBe(0);
    } finally {
      await made.close();
    }
    expect(containersOf(made.nonce)).toEqual([]);
  }, 120_000);

  it("closes an endpoint that is still open when the machine desktop closes", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    const endpoint = await made.desktop.openViewer!();
    expect(await portIsOpen(endpoint.port)).toBe(true);
    await made.close();
    expect(await portIsOpen(endpoint.port)).toBe(false);
    expect(containersOf(made.nonce)).toEqual([]);
  }, 120_000);

  it("keeps the password out of every command line in the machine, authenticates with it, and leaves no file behind", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    try {
      const [container] = containersOf(made.nonce);
      const endpoint = await made.desktop.openViewer!();
      expect(commandLines(container!)).not.toContain(endpoint.password);
      expect(commandLines(container!)).toContain("-passwdfile");
      expect((await vncAuthenticate(endpoint.port, endpoint.password)).ok).toBe(true);
      expect((await vncAuthenticate(endpoint.port, "wrongpw1")).ok).toBe(false);
      await endpoint.close();
      expect(await portIsOpen(endpoint.port)).toBe(false);
      expect(x11vncProcesses(container!)).toBe(0);
      expect(passwordFiles(container!)).toBe("");
    } finally {
      await made.close();
    }
  }, 120_000);

  it("refuses the agent's input while the person is in control in the browser viewer, keeps the screenshots, and takes input again after Hand back", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    try {
      const browser = await chromium.launch({ headless: true });
      try {
        const { page, endpoint } = await openConnected(browser, () => made.desktop.openViewer!());
        try {
          // The agent holds the desktop: its input lands.
          await made.desktop.perform({ type: "move", x: 20, y: 20 });
          expect(await made.desktop.cursorPosition()).toEqual({ x: 20, y: 20 });

          await page.click("#take-over");
          await page.waitForSelector("body[data-control=\"you\"]", { timeout: 10_000 });

          // The person is in control: the agent's click and its click-and-capture are refused before any input runs, and the pointer stays put.
          const refused = made.desktop.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 1 });
          await expect(refused).rejects.toBeInstanceOf(ComputerDesktopError);
          await expect(refused).rejects.toMatchObject({ reason: "person_in_control", message: PERSON_IN_CONTROL });
          await expect(made.desktop.performAndCapture({ type: "click", x: 700, y: 450, button: "left", clicks: 1 })).rejects.toMatchObject({ reason: "person_in_control", message: PERSON_IN_CONTROL });
          expect(await made.desktop.cursorPosition()).toEqual({ x: 20, y: 20 });
          // The agent still sees the screen.
          const png = await made.desktop.screenshot();
          expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

          await page.click("#hand-back");
          await page.waitForSelector("body[data-control=\"agent\"]", { timeout: 10_000 });

          // The page goes view-only at once and reports the hand-back after; the agent's click lands as soon as the report has arrived.
          let landed = false;
          for (let tries = 0; tries < 50 && !landed; tries += 1) {
            try {
              await made.desktop.perform({ type: "click", x: 900, y: 300, button: "left", clicks: 1 });
              landed = true;
            } catch (error) {
              if (!(error instanceof ComputerDesktopError) || (error.reason as string) !== "person_in_control") throw error;
              await page.waitForTimeout(100);
            }
          }
          expect(landed).toBe(true);
          expect(await made.desktop.cursorPosition()).toEqual({ x: 900, y: 300 });
          await made.desktop.perform({ type: "move", x: 123, y: 234 });
          expect(await made.desktop.cursorPosition()).toEqual({ x: 123, y: 234 });
        } finally {
          await page.close();
          await endpoint.close();
        }
      } finally {
        await browser.close();
      }
    } finally {
      await made.close();
    }
    expect(containersOf(made.nonce)).toEqual([]);
  }, 180_000);

  it("stops the agent's long typing part-way when the person takes over in the browser viewer, and leaves no key held", async () => {
    const made = await createMachineDesktop({ image: IMAGE });
    try {
      const [container] = containersOf(made.nonce);
      expect(container).toBeDefined();
      const file = "/tmp/omega-typed";
      const browser = await chromium.launch({ headless: true });
      try {
        const { page, endpoint } = await openConnected(browser, () => made.desktop.openViewer!());
        try {
          // What the agent types is watched from inside the machine, not from the picture: the terminal runs `cat` into a file with the
          // tty out of line mode (`stty -icanon`), so each typed character reaches the file the moment the terminal gets its key, with no
          // Return needed; `-echo` keeps the screen still. The file's size is then exactly how many characters have landed so far.
          await made.desktop.perform({ type: "open_app", app: "terminal" });
          await made.desktop.waitForWindow("Terminal", { timeoutMs: 20_000 });
          await pause(1_000);
          await made.desktop.perform({ type: "type", text: `stty -icanon -echo; cat > ${file}` });
          await made.desktop.perform({ type: "key", keys: "Return" });
          await until(() => typedBytes(container!, file), (size) => size === 0, 10_000, "the terminal's cat did not start");

          // About 1500 lowercase letters: twenty seconds or more of typing at xdotool's 12 ms a key, and no Shift anywhere in it.
          const full = Array.from({ length: 1_500 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
          const typing = made.desktop.perform({ type: "type", text: full }).then(() => undefined, (error: unknown) => error);
          await until(() => typedBytes(container!, file), (size) => size >= 40, 20_000, "the typing did not reach the terminal");

          // The person takes over part-way through the typing.
          await page.click("#take-over");
          await page.waitForSelector("body[data-control=\"you\"]", { timeout: 20_000 });

          // The typing that was running is stopped and the agent is told why.
          const error = await typing;
          expect(error).toBeInstanceOf(ComputerDesktopError);
          expect(error).toMatchObject({ reason: "person_in_control" });

          // No more characters land: two readings a second apart are equal (a key left down would autorepeat into the file), short of the
          // full text, and what landed is the start of it.
          await pause(1_000);
          const stopped = typedBytes(container!, file);
          await pause(1_000);
          expect(typedBytes(container!, file)).toBe(stopped);
          expect(stopped).toBeGreaterThan(0);
          expect(stopped).toBeLessThan(full.length);
          expect(full.startsWith(typedText(container!, file))).toBe(true);
          // The refusal says how much was typed (whole pieces, so at least what landed), so the caller can type the rest after Hand back.
          const typed = (error as ComputerDesktopError).typed!;
          expect(typed).toBeGreaterThanOrEqual(stopped);
          expect(typed).toBeLessThan(full.length);
          expect((error as ComputerDesktopError).message).toBe(`The person has control of the desktop in the viewer. ${typed} of ${full.length} characters were typed; wait for Hand back, then type the rest.`);

          await page.click("#hand-back");
          await page.waitForSelector("body[data-control=\"agent\"]", { timeout: 10_000 });

          // After Hand back the agent types again, and its letters land lowercase and once each: no Shift or letter key was left held.
          let landed = false;
          for (let tries = 0; tries < 50 && !landed; tries += 1) {
            try {
              await made.desktop.perform({ type: "type", text: "zz" });
              landed = true;
            } catch (caught) {
              if (!(caught instanceof ComputerDesktopError) || (caught.reason as string) !== "person_in_control") throw caught;
              await page.waitForTimeout(100);
            }
          }
          expect(landed).toBe(true);
          await until(() => typedBytes(container!, file), (size) => size >= stopped + 2, 10_000, "the typing after Hand back did not land");
          await pause(1_000);
          expect(typedBytes(container!, file)).toBe(stopped + 2);
          expect(typedText(container!, file)).toBe(`${full.slice(0, stopped)}zz`);
        } finally {
          await page.close();
          await endpoint.close();
        }
      } finally {
        await browser.close();
      }
    } finally {
      await made.close();
    }
    expect(containersOf(made.nonce)).toEqual([]);
  }, 240_000);
});
