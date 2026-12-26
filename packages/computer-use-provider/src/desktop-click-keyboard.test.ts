import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pickWindowCommand, startKeepingFocus } from "./desktop-state.js";
import { RfbClientInput } from "./rfb-client-input.js";
import { PersonControl, type PersonPress } from "./xdotool-input.js";

/**
 * A person takes over while an app starts and clicks into a window: that window has the keyboard before the click and the keys behind it
 * go on, so the first key reaches it. The window manager gives a clicked window the keyboard only once it has handled the click, and keys
 * sent right behind the click do not wait for that. The live desktop's part is desktop-ux-r13h-focus-press.docker.test.ts.
 */
const HANDSHAKE = Buffer.concat([
  Buffer.from("RFB 003.008\n", "latin1"),
  Buffer.from([2]),
  Buffer.alloc(16, 7),
  Buffer.from([1]),
]);
const key = () => Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
const pointer = (mask: number, x = 10) => Buffer.from([5, mask, 0, x, 0, 20]);

describe("RfbClientInput tells a click from the other presses", () => {
  it.each([
    ["the left button", pointer(1), 1],
    ["the middle button", pointer(2), 1],
    ["the right button", pointer(4), 1],
    ["a wheel step", pointer(8), 0],
    ["a key", key(), 0],
    ["a message it does not know", Buffer.from([99]), 0],
  ] as const)("counts %s as a press, and as %i click", (_name, bytes, clicks) => {
    const input = new RfbClientInput();
    input.read(HANDSHAKE);
    input.read(pointer(0));
    input.read(bytes);
    expect({ presses: input.presses, clicks: input.clicks }).toEqual({ presses: 1, clicks });
  });

  it("counts a button as a click only where the pointer already is: the desktop's pointer may be over another window", () => {
    const clicks = (...events: readonly (Buffer | "forget")[]): number => {
      const input = new RfbClientInput();
      input.read(HANDSHAKE);
      for (const event of events) {
        if (event === "forget") input.forgetPoint();
        else input.read(event);
      }
      expect(input.presses).toBe(1);
      return input.clicks;
    };
    expect(clicks(pointer(1))).toBe(0);
    expect(clicks(pointer(0, 30), pointer(1))).toBe(0);
    expect(clicks(pointer(0), "forget", pointer(1))).toBe(0);
    expect(clicks(pointer(0, 30), pointer(0), pointer(1))).toBe(1);
  });

  it("counts a move, and the release of a button, as neither", () => {
    const input = new RfbClientInput();
    input.read(Buffer.concat([HANDSHAKE, pointer(0), pointer(0)]));
    expect({ presses: input.presses, clicks: input.clicks }).toEqual({ presses: 0, clicks: 0 });
  });
});

describe("the focus guard at the person's first press", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The person's window is 1, the app's is 9; the person took over while the app started, and its window has mapped since. */
  async function takenOver(pick?: () => Promise<string | undefined>) {
    const desktop = { active: "1" };
    const restores: (string | undefined)[] = [];
    let picks = 0;
    const io = {
      active: async () => desktop.active,
      start: async () => undefined,
      restore: async (window: string | undefined) => {
        restores.push(window);
        desktop.active = window ?? "";
        return { code: 0 };
      },
      windows: async () => new Set(["1"]),
      ...(pick === undefined
        ? {}
        : {
            pick: () => {
              picks += 1;
              return pick();
            },
          }),
    };
    const control = new PersonControl();
    const stop = new AbortController();
    const guards: Promise<void>[] = [];
    const action = control.run(undefined, (signal) =>
      startKeepingFocus(io, signal, {
        stop: stop.signal,
        track: (running) => void guards.push(running),
      }),
    );
    action.catch(() => undefined);
    setTimeout(() => void control.onControl("you"), 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(guards).toHaveLength(1);
    /** The window that has the keyboard when the viewer lets the held press go on. */
    const press = async (what?: PersonPress): Promise<string> => {
      const landed = control.onPersonInput(what).then(() => desktop.active);
      await vi.advanceTimersByTimeAsync(1_100);
      return landed;
    };
    const end = async (): Promise<void> => {
      stop.abort();
      await Promise.all(guards);
      expect(vi.getTimerCount()).toBe(0);
    };
    return { desktop, restores, picks: () => picks, press, end };
  }

  it("gives the keyboard to the window the click lands in before the click goes on, and does not take it back", async () => {
    const run = await takenOver(async () => {
      run.desktop.active = "9";
      return "9";
    });
    expect(await run.press("click")).toBe("9");
    await vi.advanceTimersByTimeAsync(3_000);
    expect([run.desktop.active, run.restores, run.picks()]).toEqual(["9", [], 1]);
    await run.end();
  });

  it.each(["key", undefined] as const)(
    "gives the keyboard back to the person's window at a %s, and picks none",
    async (press) => {
      const run = await takenOver(async () => "9");
      run.desktop.active = "9"; // the app's window took it since the last look
      expect(await run.press(press)).toBe("1");
      expect(run.picks()).toBe(0);
      await run.end();
    },
  );

  it.each([
    ["lands in no window", async () => undefined],
    ["cannot be looked up", async () => Promise.reject(new Error("the desktop did not answer"))],
  ])("gives the keyboard back as at a key when the click %s", async (_name, pick) => {
    const run = await takenOver(pick);
    run.desktop.active = "9";
    expect(await run.press("click")).toBe("1");
    expect(run.picks()).toBe(1);
    await run.end();
  });

  it("holds the click for one second at most when the look-up hangs", async () => {
    const run = await takenOver(() => new Promise(() => undefined));
    expect(await run.press("click")).toBe("1");
    await vi.advanceTimersByTimeAsync(1_000);
    await run.end();
  });

  it("gives the keyboard back at a click, too, on a desktop that cannot say what is under the pointer", async () => {
    const run = await takenOver();
    run.desktop.active = "9";
    expect(await run.press("click")).toBe("1");
    await run.end();
  });
});

describe.skipIf(process.platform === "win32")(
  "the command that picks the window under the pointer",
  () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    /** Runs the command with an xdotool that answers from files: the window under the pointer, the ones that are managed, the active one. */
    function pick(options: { under: string; managed: string; active: string; obeysAfter: number }) {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-pick-"));
      dirs.push(dir);
      const xdotool = path.join(dir, "xdotool");
      writeFileSync(path.join(dir, "active"), options.active);
      writeFileSync(path.join(dir, "left"), String(options.obeysAfter));
      writeFileSync(
        xdotool,
        `#!/bin/sh
cd "${dir}"; echo "$*" >> log
case $1 in
getmouselocation) printf 'X=8\\nY=5\\nSCREEN=0\\nWINDOW=${options.under}\\n' ;;
get_desktop_for_window) case " ${options.managed} " in *" $2 "*) echo 0 ;; *) echo -1; exit 1 ;; esac ;;
windowactivate) echo "$2" > wanted ;;
getactivewindow) left=$(cat left); if [ -f wanted ]; then if [ "$left" -le 0 ]; then cat wanted > active; else echo $((left - 1)) > left; fi; fi; cat active ;;
esac
`,
      );
      chmodSync(xdotool, 0o755);
      const [shell, ...args] = pickWindowCommand(xdotool);
      let out = "";
      let code = 0;
      try {
        out = execFileSync(shell!, args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch (error) {
        code = (error as { status: number }).status;
        out = String((error as { stdout: string }).stdout).trim();
      }
      const log = readFileSync(path.join(dir, "log"), "utf8").trim().split("\n");
      return { out, code, activated: log.filter((line) => line.startsWith("windowactivate")) };
    }

    it("activates nothing when that window has the keyboard already", () => {
      expect(pick({ under: "9", managed: "1 9", active: "9", obeysAfter: 0 })).toEqual({
        out: "9",
        code: 0,
        activated: [],
      });
    });

    it.each([0, 5])(
      "activates it once and answers when it has the keyboard, after %i more looks",
      (obeysAfter) => {
        expect(pick({ under: "9", managed: "1 9", active: "1", obeysAfter })).toEqual({
          out: "9",
          code: 0,
          activated: ["windowactivate 9"],
        });
      },
    );

    it("leaves the keyboard alone over the wallpaper, the task bar or an open menu", () => {
      expect(pick({ under: "7", managed: "1 9", active: "1", obeysAfter: 0 })).toEqual({
        out: "",
        code: 3,
        activated: [],
      });
    });

    it("gives up on a window that does not take the keyboard", () => {
      expect(pick({ under: "9", managed: "1 9", active: "1", obeysAfter: 1_000 })).toEqual({
        out: "",
        code: 4,
        activated: ["windowactivate 9"],
      });
    });
  },
);
