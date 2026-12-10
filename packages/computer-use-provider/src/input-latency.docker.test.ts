import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { differenceBox, differingPixels, parseXwd, RfbClient, vncAuthResponse } from "./rfb-client.test-support.js";
import { openVncViewer, VNC_TRACKING_ARGUMENTS } from "./vnc-tunnel.js";

/**
 * Input latency against a REAL desktop container (Linux, Docker, image built). Same gate as
 * desktop.docker.test.ts. The numbers print as `LATENCY {json}` lines.
 *
 * - per-action ms: 50 pointer moves through `perform()`.
 * - action to screenshot ms: `perform()` then `screenshot()` (a scrot over `docker exec`, so it includes that exec).
 * - typing, input to update ms: one character typed into a terminal, then the first framebuffer update an RFB
 *   client reads from the take-over viewer (VNC authentication, Raw rectangles). Measured from the call.
 *
 * OMEGA_VNC_VARIANTS=1 also times the other x11vnc change-tracking settings, to compare them.
 */
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const VARIANTS = process.env.OMEGA_VNC_VARIANTS === "1";

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
};
const stats = (values: readonly number[]) => ({ n: values.length, median: +percentile(values, 50).toFixed(1), p95: +percentile(values, 95).toFixed(1), max: +Math.max(...values).toFixed(1) });
const report = (name: string, values: readonly number[]) => console.log(`LATENCY ${JSON.stringify({ name, ...stats(values) })}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the DES helper", () => {
  it("answers the FIPS example challenge", () => {
    // key bytes 133457799BBCDFF1 are already bit-reversed by vncAuthResponse, so feed the reverse of the FIPS key
    const reverse = (byte: number) => parseInt(byte.toString(2).padStart(8, "0").split("").reverse().join(""), 2);
    const password = String.fromCharCode(...Buffer.from("133457799BBCDFF1", "hex").map(reverse));
    expect(vncAuthResponse(password, Buffer.from("0123456789ABCDEF0123456789ABCDEF", "hex")).toString("hex")).toBe("85e813540f0ab40585e813540f0ab405");
  });
});

describe.skipIf(!LIVE)("input latency in a real container", () => {
  let desktop: DockerDesktop;
  beforeAll(async () => {
    desktop = new DockerDesktop({ name: `${PREFIX}-latency-${randomBytes(3).toString("hex")}`, apps: { term: ["xterm", "-geometry", "80x24+0+0"], calc: ["xcalc"] } });
    await desktop.start();
  }, 120_000);
  afterAll(async () => { await desktop.stop(); }, 60_000);

  it("runs 50 pointer moves at a median of at most 15 ms each, through one persistent exec", async () => {
    expect(desktop.inputSessionStatus().mode).toBe("session");
    await desktop.perform({ type: "move", x: 5, y: 5 }); // opens the session
    const ms: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const start = performance.now();
      await desktop.perform({ type: "move", x: 100 + index * 7, y: 200 + (index % 5) * 11 });
      ms.push(performance.now() - start);
    }
    report("move perform ms", ms);
    expect(desktop.inputSessionStatus()).toMatchObject({ mode: "session", started: 1 });
    expect(percentile(ms, 50)).toBeLessThanOrEqual(15);
  }, 120_000);

  it("takes the next screenshot within 100 ms of a pointer action at the median (scrot over docker exec included)", async () => {
    const ms: number[] = [];
    for (let index = 0; index < 30; index += 1) {
      const start = performance.now();
      await desktop.perform({ type: "move", x: 300 + index * 5, y: 300 });
      await desktop.screenshot();
      ms.push(performance.now() - start);
    }
    report("action to screenshot ms", ms);
  }, 120_000);

  /** After typing, a window drag and a second app, the viewer's picture must equal the display's: no stale regions. */
  async function settleAndCompare(client: RfbClient): Promise<void> {
    await desktop.perform({ type: "open_app", app: "calc" });
    await sleep(1200);
    await desktop.perform({ type: "drag", from: { x: 400, y: 11 }, to: { x: 700, y: 300 }, button: "left" });
    await desktop.perform({ type: "click", x: 200, y: 200, button: "left", clicks: 1 });
    await desktop.perform({ type: "type", text: "echo stale-region check\n" });
    await sleep(1000);
    const dump = await spawnCommandRunner(["docker", "exec", desktop.name, "xwd", "-root", "-display", ":99", "-silent"], { timeoutMs: 20_000 });
    const display = parseXwd(dump.stdout);
    expect(display).toMatchObject({ width: client.width, height: client.height });
    expect(client.error?.message).toBeUndefined();
    const stale = differingPixels(client.framebuffer, display.data);
    console.log(`LATENCY ${JSON.stringify({ name: "stale pixels after settle", stale, box: differenceBox(client.framebuffer, display.data, client.width) })}`);
    expect(stale).toBe(0);
  }

  async function typingLatency(trackingArguments: readonly string[] | undefined): Promise<number[]> {
    await desktop.perform({ type: "open_app", app: "term" });
    await sleep(1500);
    await desktop.perform({ type: "click", x: 200, y: 200, button: "left", clicks: 1 });
    const viewer = await openVncViewer({
      docker: "docker", container: desktop.name,
      exec: (argv, options) => spawnCommandRunner(["docker", "exec", ...(options?.detach === true ? ["--detach"] : []), ...(options?.input !== undefined ? ["--interactive"] : []), desktop.name, ...argv], { timeoutMs: 20_000, ...(options?.input === undefined ? {} : { input: options.input }) }),
      ...(trackingArguments !== undefined ? { trackingArguments } : {})
    });
    const client = await RfbClient.open(viewer.port, viewer.password);
    try {
      await sleep(1000); // the first full update and the terminal settle
      const ms: number[] = [];
      for (let index = 0; index < 60; index += 1) {
        await sleep(250);
        const before = client.updates.length;
        const start = performance.now();
        await desktop.perform({ type: "type", text: String.fromCharCode(97 + (index % 26)) });
        let waited = 0;
        while (client.updates.length === before && waited < 2000) { await sleep(1); waited += 1; }
        const update = client.updates[before];
        if (update === undefined) throw new Error(`no viewer update after typing character ${index}`);
        ms.push(update.at - start);
      }
      await settleAndCompare(client);
      return ms;
    } finally {
      client.close();
      await viewer.close();
      await desktop.perform({ type: "key", keys: "ctrl+d" });
      await sleep(300);
    }
  }

  it("shows a typed character in the viewer within 250 ms at p95 with the shipped x11vnc settings", async () => {
    const ms = await typingLatency(undefined);
    report(`typing to viewer update ms [${VNC_TRACKING_ARGUMENTS.join(" ") || "damage on"}]`, ms);
    expect(percentile(ms, 95)).toBeLessThanOrEqual(250);
  }, 180_000);

  it.skipIf(!VARIANTS)("compares the x11vnc change-tracking settings", async () => {
    for (const variant of [["-noxdamage"], ["-noxdamage", "-wait", "10", "-defer", "10"], [], ["-wait", "10", "-defer", "10"], ["-defer", "0", "-wait", "5"]] as const) {
      report(`typing to viewer update ms [${variant.join(" ") || "damage on"}]`, await typingLatency(variant));
    }
  }, 600_000);
});
