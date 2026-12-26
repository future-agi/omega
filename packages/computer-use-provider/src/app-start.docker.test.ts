import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DockerDesktop } from "./docker-desktop.js";
import type { ComputerDesktop } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";

/**
 * Apps that are missing, slow, broken, without a window and already running, opened on a real desktop through both desktops.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/app-start.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image. OMEGA_COMPUTER_USE_IMAGE=<tag> picks another image.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE =
  process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" &&
  (await computerUseImageExists({ tag: IMAGE }));

const sh = (script: string): readonly string[] => ["sh", "-c", script];
const APPS = {
  calculator: ["xcalc"],
  missing: ["no-such-program"],
  slow: sh("sleep 5; exec xterm -T Slow"),
  crash: sh("exit 3"),
  latecrash: sh("sleep 1; kill -SEGV $$"),
  nowindow: ["sleep", "300"],
  launcher: sh("xclock & exit 0"),
  // The first copy stays; a later one asks it for another window and ends.
  single: sh(
    "if [ -e /tmp/single ]; then : > /tmp/single-ask; exit 0; fi; : > /tmp/single; xterm -T First & while :; do if [ -e /tmp/single-ask ]; then rm /tmp/single-ask; xterm -T Second & fi; sleep 0.1; done",
  ),
  // The same, with no new window for the second copy.
  quiet: sh("[ -e /tmp/quiet ] && exit 0; : > /tmp/quiet; exec xterm -T Quiet"),
};
type App = keyof typeof APPS;

/** A started desktop with `APPS` and how to end it; `limit` is its deadline for one command. */
async function make(
  kind: "docker" | "machine",
  limit?: number,
): Promise<[ComputerDesktop, () => Promise<unknown>]> {
  if (kind === "docker") {
    const made = new DockerDesktop({
      image: IMAGE,
      apps: APPS,
      ...(limit === undefined ? {} : { commandTimeoutMs: limit }),
    });
    await made.start();
    return [made, () => made.stop()];
  }
  const made = await createMachineDesktop({
    image: IMAGE,
    createDesktop: (exec) =>
      new SandboxComputerDesktop({
        exec,
        apps: APPS,
        ...(limit === undefined ? {} : { timeoutMs: limit }),
      }),
  });
  return [made.desktop, made.close];
}

describe.skipIf(!LIVE).each(["docker", "machine"] as const)(
  "opening apps on a real %s desktop",
  (kind) => {
    let desktop: ComputerDesktop;
    let close: () => Promise<unknown>;
    beforeAll(async () => {
      [desktop, close] = await make(kind);
    }, 60_000);
    afterAll(async () => {
      await close?.();
    }, 60_000);

    const open = async (app: App) => {
      let note: string | undefined;
      const error = await desktop
        .perform(
          { type: "open_app", app },
          {
            onNote: (said) => {
              note = said;
            },
          },
        )
        .then(
          () => undefined,
          (cause: unknown) => cause,
        );
      return { note, error };
    };

    it("lists the apps whose program the image has", () => {
      expect(desktop.openableApps).toEqual(Object.keys(APPS).filter((app) => app !== "missing"));
    });

    it("has the window on the screen when it says an app opened", async () => {
      for (const [app, title] of [
        ["calculator", "Calculator"],
        ["launcher", "xclock"],
        ["single", "First"],
        ["single", "Second"],
      ] as const) {
        expect(await open(app)).toEqual({ note: undefined, error: undefined });
        expect(await desktop.windowTitles()).toContain(title);
      }
    });

    it("fails for a program that is missing or ends with an error", async () => {
      expect((await open("missing")).error).toMatchObject({
        reason: "app_not_installed",
        message: expect.stringContaining(
          "'no-such-program' is not installed in this desktop. Apps that can be opened here: calculator, slow",
        ) as unknown,
      });
      expect((await open("crash")).error).toMatchObject({
        reason: "app_start_failed",
        message: expect.stringContaining("exit status 3") as unknown,
      });
      expect((await open("latecrash")).error).toMatchObject({
        reason: "app_start_failed",
        message: expect.stringContaining("exit status 139") as unknown,
      });
    });

    it("says that a slow app, one without a window and one that handed over started, with no window yet", async () => {
      expect((await open("nowindow")).note).toMatch(/started, no window yet/);
      expect(await open("quiet")).toEqual({ note: undefined, error: undefined });
      expect((await open("quiet")).note).toMatch(
        /started, no window yet: it ended by itself without an error/,
      );
      expect((await open("slow")).note).toMatch(/started, no window yet/);
      // The slow app's window comes while the next one fails: that window is not taken for its own.
      expect((await open("latecrash")).error).toMatchObject({ reason: "app_start_failed" });
      await desktop.waitForWindow!("Slow", { timeoutMs: 15_000 });
    }, 60_000);

    it.each([
      ["shorter than the start and its look", 300],
      ["as long as a timer holds", 2_147_483_647],
    ])(
      "opens apps, and keeps the desktop, with a command limit %s",
      async (_name, limit) => {
        const [quick, end] = await make(kind, limit);
        try {
          const notes: string[] = [];
          for (const app of ["nowindow", "calculator"])
            await quick.perform({ type: "open_app", app }, { onNote: (note) => notes.push(note) });
          expect(notes[0]).toMatch(/^'nowindow' started, no window yet/);
          expect(quick.isRunning()).toBe(true);
        } finally {
          await end();
        }
      },
      60_000,
    );
  },
);
