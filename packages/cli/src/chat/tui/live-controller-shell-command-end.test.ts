/** A `!` command that failed, was refused or was stopped must not look done: not in the status line, not in the list. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collector,
  createPressureController,
  runSettleCleanups,
  startPressureController,
} from "./settle-fixture.test-helper.js";
import { advanceTray, EMPTY_TRAY, trayEntriesFromProcesses, trayView } from "./background-tray.js";

afterEach(runSettleCleanups);

type Session = Awaited<ReturnType<typeof startPressureController>>;

/** Runs one line the way the screen follows it: the rows while it runs, then the rows once it has ended. */
async function endOf(session: Session, command: string, meanwhile?: () => void) {
  const { controller, c } = session;
  const frames = c.status.length;
  controller.runShell!(command);
  const running = trayEntriesFromProcesses(controller.listProcesses!(), Date.now());
  expect(running.map((row) => row.status)).toContain("running");
  let tray = advanceTray(EMPTY_TRAY, running, Date.now());
  meanwhile?.();
  await vi.waitFor(
    () => expect(c.status.slice(frames).some((frame) => frame.busy === false)).toBe(true),
    { timeout: 15_000 },
  );
  const ended = await controller.listProcessesAsync!();
  tray = advanceTray(tray, trayEntriesFromProcesses(ended, Date.now()), Date.now());
  // Only the list of the screen keeps it for a moment, and `k` on that row stops nothing.
  expect(controller.listProcesses!().filter((row) => row.kind === "shell")).toEqual([]);
  await expect(controller.killProcess!(ended.at(-1)!.id)).resolves.toEqual({
    ok: false,
    note: "that ! command has already finished — nothing to stop.",
  });
  const shown = trayView(tray, Date.now(), 100).rows.map(
    (row) => `${row.glyph} ${row.text} · ${row.time.replace(/ after .*/u, "")}`,
  );
  const settled = c.status.slice(frames).find((frame) => frame.busy === false);
  return { shown, commandEnd: settled?.commandEnd, label: settled?.statusLabel };
}

describe.skipIf(process.platform === "win32")("how a ! command ended", () => {
  it("is on the frame that settles it and on its row, never as done unless it is", async () => {
    const session = await startPressureController(false);

    expect(await endOf(session, "true")).toMatchObject({
      commandEnd: "ok",
      shown: ["✓ true · done"],
    });
    expect(await endOf(session, "true; exit 7")).toMatchObject({
      commandEnd: "exit 7",
      shown: ["✗ true; exit 7 — exit 7 · failed"],
    });
    expect(await endOf(session, "touch .git/config")).toMatchObject({
      commandEnd: "did not run",
      shown: ["✗ touch .git/config · did not run"],
    });
  }, 60_000);

  it("says that a line you stopped was stopped", async () => {
    const session = await startPressureController(false);
    const end = await endOf(session, "sleep 20", () => session.controller.interrupt());
    expect(end).toMatchObject({ label: "interrupted", shown: ["✗ sleep 20 · stopped"] });
  }, 60_000);

  it.each(["/test", "/lint", "/run"])(
    "is on the frame that settles %s",
    async (name) => {
      // Full access, so that no host asks first: `/test` and `/lint` ask where the sandbox does not isolate the shell.
      const { controller } = await createPressureController({
        autoFold: false,
        args: ["--dangerously-allow-all-tools"],
      });
      const c = collector();
      await controller.start(c.handlers);
      const settled = async (line: string) => {
        const frames = c.status.length;
        await controller.dispatchSlash!(line);
        return c.status.slice(frames).find((frame) => frame.busy === false);
      };

      expect((await settled(`${name} true`))?.commandEnd).toBe("ok");
      expect((await settled(`${name} true; exit 3`))?.commandEnd).toBe("exit 3");
      expect((await settled(`${name} touch .git/config`))?.commandEnd).toBe("did not run");
      // A command that runs no shell line has no end of one.
      expect(await settled("/help")).not.toHaveProperty("commandEnd");
    },
    60_000,
  );
});
