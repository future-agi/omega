import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";

import { createComputerUseAgent } from "./agent.js";
import { spawnCommandRunner } from "./command-runner.js";
import { pngSize } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { describeComputerAction } from "./session-record.js";

/**
 * The real desktop: a container of `docker/computer-use`, driven by a scripted model through the
 * runtime, with the result read back from the desktop itself (a file the editor saved, a file the
 * terminal wrote, the window titles), not from what the tools claimed.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop.docker.test.ts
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
  console.warn(`skipping the computer-use Docker tests: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

const call = (name: string, args: Record<string, unknown>, id: string) => ({ toolCalls: [{ id, name, arguments: args }] });
const containerName = (service: string) => `${PREFIX}-${service}-${randomBytes(3).toString("hex")}`;

describe.skipIf(!LIVE)("the computer-use desktop in a real container", () => {
  it("starts with no network, no capabilities, a read-only root and a non-root user", async () => {
    const desktop = new DockerDesktop({ name: containerName("posture") });
    try {
      await desktop.start();
      const inspect = await spawnCommandRunner(
        ["docker", "inspect", "--format", "{{.HostConfig.NetworkMode}} {{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{json .NetworkSettings.Ports}}", desktop.name],
        { timeoutMs: 20_000 }
      );
      expect(new TextDecoder().decode(inspect.stdout).trim()).toBe("none 1000:1000 true [ALL] {}");
      const png = await desktop.screenshot();
      expect(pngSize(png)).toEqual({ width: 1280, height: 800 });
    } finally {
      await desktop.stop();
    }
  });

  it("a scripted model opens the editor, types, clicks Save, and the file holds the text", async () => {
    const model = scriptedModel({
      id: "scripted-vision",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        call("computer_screenshot", {}, "c1"),
        call("computer_open_app", { app: "editor" }, "c2"),
        call("computer_wait", { ms: 1500 }, "c3"),
        call("computer_click", { x: 300, y: 300 }, "c4"),
        call("computer_type", { text: "Hello from Omega" }, "c5"),
        call("computer_click", { x: 57, y: 32 }, "c6"),
        "Saved the note."
      ]
    });
    const agent = createComputerUseAgent({
      model: model.id,
      desktop: { name: containerName("editor"), apps: { editor: ["xedit", "/home/omega/note.txt"] } }
    });
    try {
      const result = await agent.run("Write 'Hello from Omega' in the editor and save it.", { providers: [model], maxTurns: 10 });
      expect(result.toolResults.every((r) => r.ok)).toBe(true);
      const desktop = agent.controller.desktop;
      expect(await desktop.readFile("/home/omega/note.txt")).toBe("Hello from Omega");
      expect(await desktop.windowTitles()).toContain("xedit");
      const events = agent.record.events();
      expect(events.filter((event) => event.kind === "action").map((event) => `#${event.seq} ${describeComputerAction(event.action!)}`)).toEqual([
        "#3 open_app editor",
        "#5 wait 1500ms",
        "#7 click 300,300",
        "#9 type \"Hello from Omega\"",
        "#11 click 57,32"
      ]);
      const shots = events.filter((event) => event.kind === "screenshot");
      expect(shots).toHaveLength(6);
      for (const shot of shots) expect(shot.screenshot).toMatchObject({ width: 1280, height: 800, mimeType: "image/png" });
      const first = await agent.record.screenshot(shots[0]!.screenshot!.id);
      const last = await agent.record.screenshot(shots.at(-1)!.screenshot!.id);
      expect(first).not.toEqual(last);
    } finally {
      await agent.close();
    }
  }, 90_000);

  it("types a command into the terminal and presses Return; the shell writes the file", async () => {
    const desktop = new DockerDesktop({ name: containerName("terminal") });
    const model = scriptedModel({
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        call("computer_open_app", { app: "terminal" }, "c1"),
        call("computer_wait", { ms: 1500 }, "c2"),
        call("computer_click", { x: 200, y: 200 }, "c3"),
        call("computer_type", { text: "echo $((6*7)) > /home/omega/answer.txt" }, "c4"),
        call("computer_key", { keys: "Return" }, "c5"),
        call("computer_wait", { ms: 500 }, "c6"),
        "Done."
      ]
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 200 });
    try {
      const result = await agent.run("Compute 6*7 in the terminal into answer.txt.", { providers: [model], maxTurns: 10 });
      expect(result.toolResults.every((r) => r.ok)).toBe(true);
      expect((await desktop.readFile("/home/omega/answer.txt")).trim()).toBe("42");
      expect(await desktop.activeWindowTitle()).toBe("Terminal");
    } finally {
      await agent.close();
    }
  }, 90_000);

  it("uploads and downloads a binary file inside the file root, and refuses a link planted there", async () => {
    const desktop = new DockerDesktop({ name: containerName("files") });
    try {
      await desktop.start();
      const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
      expect(await desktop.uploadFile?.("in/all.bin", bytes)).toEqual({ path: "in/all.bin", size: 256 });
      expect((await desktop.downloadFile?.("in/all.bin"))?.data).toEqual(bytes);
      await desktop.writeFile("/tmp/outside.txt", "made-up-outside");
      await spawnCommandRunner(["docker", "exec", desktop.name, "ln", "-s", "/tmp/outside.txt", "/home/omega/Downloads/link"], { timeoutMs: 20_000 });
      await expect(desktop.downloadFile?.("link")).rejects.toMatchObject({ reason: "link" });
      await expect(desktop.uploadFile?.("link", bytes)).rejects.toMatchObject({ reason: "link" });
      expect(await desktop.readFile("/tmp/outside.txt")).toBe("made-up-outside");
    } finally {
      await desktop.stop();
    }
  });

  it("a take-over opens a password-protected VNC viewer on loopback and blinds the agent until hand-back", async () => {
    const agent = createComputerUseAgent({ model: "scripted", desktop: { name: containerName("takeover") } });
    try {
      await agent.start();
      const { viewer } = await agent.takeOver("sign in");
      expect(viewer).toMatchObject({ protocol: "vnc", host: "127.0.0.1" });
      expect(viewer!.password).toMatch(/^[A-Za-z0-9]{8}$/);
      const banner = await new Promise<string>((resolve, reject) => {
        const socket = connect(viewer!.port, viewer!.host);
        socket.once("data", (data) => { resolve(data.toString("latin1")); socket.destroy(); });
        socket.once("error", reject);
        setTimeout(() => reject(new Error("no RFB banner within 10 s")), 10_000);
      });
      expect(banner).toMatch(/^RFB 003\.00\d\n$/);
      await expect(agent.controller.perform({ type: "screenshot" })).rejects.toThrow("a person has control of the desktop");
      await agent.handBack();
      const after = await agent.controller.perform({ type: "screenshot" });
      expect(pngSize(after.png!)).toEqual({ width: 1280, height: 800 });
      expect(agent.record.events().map((event) => event.kind)).toEqual(["session.started", "takeover.started", "action.refused", "takeover.ended", "screenshot"]);
    } finally {
      await agent.close();
    }
  }, 60_000);
});
