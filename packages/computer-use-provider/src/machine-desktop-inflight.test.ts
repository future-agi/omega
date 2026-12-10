import { describe, expect, it } from "vitest";

import type { ComputerAction } from "./actions.js";
import { ComputerDesktopError } from "./desktop-error.js";
import * as machine from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";
import * as xdotoolInput from "./xdotool-input.js";

/**
 * Take over in the viewer stops the agent's input that is already running, not only input that starts later. A long `type` goes
 * out in chunks with the abort checked before each, so the typing stops part-way; a held key or a modifier chord is released
 * before the person is given the desktop; an action still waiting its turn behind a running one sends nothing. An abort caused
 * by Take over does not block the desktop's later input, and after Hand back the agent's next action runs.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
type InputAction = Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>;
interface Call { readonly command: string; readonly args: readonly string[] }

/** Who the viewer page says holds the desktop, and the agent's input admitted through it. */
interface PersonControlLike {
  onControl(who: "you" | "agent"): Promise<void> | undefined;
  readonly personInControl: boolean;
  run<T>(signal: AbortSignal | undefined, body: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

const MESSAGE = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";
const guard = (machine as unknown as {
  guardInputWhilePersonInControl: (desktop: SandboxComputerDesktop, control: PersonControlLike | (() => boolean)) => void;
}).guardInputWhilePersonInControl;
const PersonControl = (xdotoolInput as unknown as { PersonControl?: new (options?: { typeInPieces?: () => boolean }) => PersonControlLike }).PersonControl;
const TYPE_CHUNK_CHARS = (xdotoolInput as unknown as { TYPE_CHUNK_CHARS?: number }).TYPE_CHUNK_CHARS;

/** A marker the test pushes into the command record when the promise from `onControl("you")` resolves. */
const SETTLED = "#take-over-settled";

/**
 * A started desktop over an exec that answers like a desktop and records every command it is given, in order. `slow` says how long
 * a command takes before it answers; `onCall` sees each command as it is sent.
 */
async function started(options: { slow?: (call: Call) => number; onCall?: (call: Call) => void } = {}): Promise<{ desktop: SandboxComputerDesktop; calls: Call[] }> {
  const calls: Call[] = [];
  let booted = false;
  const exec: SandboxExec = async (command, args): Promise<ExecResult> => {
    const call = { command, args: [...args] };
    calls.push(call);
    if (booted) options.onCall?.(call);
    const ms = booted ? options.slow?.(call) ?? 0 : 0;
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
    if (command === "xdotool" && args[0] === "getmouselocation") return { exitCode: 0, stdout: new TextEncoder().encode("X=5\nY=6\nSCREEN=0\nWINDOW=1\n"), stderr: "" };
    if (command === "cat" || command === "sh") return { exitCode: 0, stdout: TEST_PNG, stderr: "" };
    return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
  };
  const desktop = new SandboxComputerDesktop({ exec });
  await desktop.start();
  booted = true;
  calls.length = 0;
  return { desktop, calls };
}

/** A new PersonControl, failing the test plainly while xdotool-input does not export one. */
function newControl(): PersonControlLike {
  expect(typeof PersonControl, "xdotool-input exports PersonControl").toBe("function");
  return new PersonControl!();
}

/** Takes over and pushes {@link SETTLED} into `calls` once the returned promise resolves; resolves with the same moment. */
function takeOver(control: PersonControlLike, calls: Call[]): Promise<void> {
  const settled = control.onControl("you");
  expect(settled, "onControl(\"you\") returns a promise while actions are running").toBeInstanceOf(Promise);
  return settled!.then(() => { calls.push({ command: SETTLED, args: [] }); });
}

const unconfirmed = (desktop: SandboxComputerDesktop) => (desktop as unknown as { unconfirmedInput: boolean }).unconfirmedInput;
const isType = (call: Call) => call.command === "xdotool" && call.args[0] === "type";
/** The text each typing command carries, whether it is a plain xdotool command or the input half of an input-and-capture. */
function typedText(call: Call): string | undefined {
  if (isType(call)) return call.args.at(-1);
  if (call.command === "sh" && call.args.includes("type")) return call.args.at(-1);
  return undefined;
}
const settledAt = (calls: readonly Call[]) => calls.findIndex((call) => call.command === SETTLED);
const codePoints = (text: string) => Array.from(text).length;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

async function refusal(step: Promise<unknown>): Promise<unknown> {
  return step.then(() => undefined, (caught: unknown) => caught);
}

function expectPersonInControl(error: unknown): void {
  expect(error).toBeInstanceOf(ComputerDesktopError);
  expect((error as ComputerDesktopError).reason).toBe("person_in_control");
  expect((error as ComputerDesktopError).message).toBe(MESSAGE);
}

/** Every keydown in `calls` has a keyup of the same key after it, and every press of a button a release. */
function expectNothingHeld(calls: readonly Call[]): void {
  calls.forEach((call, index) => {
    if (call.command !== "xdotool") return;
    if (call.args[0] === "keydown") {
      expect(calls.slice(index + 1).some((later) => later.command === "xdotool" && later.args[0] === "keyup" && later.args.at(-1) === call.args.at(-1))).toBe(true);
    }
    if (call.args[0] === "mousedown") {
      expect(calls.slice(index + 1).some((later) => later.command === "xdotool" && later.args[0] === "mouseup" && later.args.at(-1) === call.args.at(-1))).toBe(true);
    }
  });
}

/** After Hand back the agent's next action reaches the exec. */
async function expectNextActionRuns(run: { desktop: SandboxComputerDesktop; calls: Call[] }, control: PersonControlLike): Promise<void> {
  await control.onControl("agent");
  expect(control.personInControl).toBe(false);
  run.calls.length = 0;
  await expect(run.desktop.perform({ type: "key", keys: "Return" })).resolves.toBeUndefined();
  expect(run.calls.some((call) => call.command === "xdotool" && call.args[0] === "key" && call.args.includes("Return"))).toBe(true);
}

const LONG_TEXT = Array.from({ length: 200 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");

describe("Take over stops the agent's input that is already running", () => {
  it("stops a long type part-way, sends no chunk after the person has the desktop, and lets the next action run after Hand back", async () => {
    const control = newControl();
    let taken: Promise<void> | undefined;
    const run = await started({
      slow: (call) => (isType(call) ? 20 : 0),
      onCall: (call) => { if (isType(call) && taken === undefined) taken = takeOver(control, run.calls); }
    });
    guard(run.desktop, control);

    const error = await refusal(run.desktop.perform({ type: "type", text: LONG_TEXT }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("person_in_control");
    expect(taken).toBeDefined();
    await taken;
    expect(control.personInControl).toBe(true);

    const types = run.calls.filter(isType);
    expect(types.length).toBeGreaterThan(0);
    // A full run sends ceil(200 / 32) = 7 chunks; the Take over came during the first.
    expect(types.length).toBeLessThan(Math.ceil(LONG_TEXT.length / 32));
    expect(run.calls.slice(settledAt(run.calls)).some(isType)).toBe(false);
    const typed = types.map((call) => call.args.at(-1)).join("");
    expect(typed.length).toBeGreaterThan(0);
    expect(typed.length).toBeLessThan(LONG_TEXT.length);
    expect(LONG_TEXT.startsWith(typed)).toBe(true);
    // The refusal says how much was typed, so the caller can type the rest after Hand back.
    expect((error as ComputerDesktopError).typed).toBe(typed.length);
    expect((error as ComputerDesktopError).message).toBe(`The person has control of the desktop in the viewer. ${typed.length} of ${LONG_TEXT.length} characters were typed; wait for Hand back, then type the rest.`);
    expect(unconfirmed(run.desktop)).toBe(false);

    // While the person holds the desktop, a new action is refused before it sends anything.
    run.calls.length = 0;
    expectPersonInControl(await refusal(run.desktop.perform({ type: "key", keys: "Return" })));
    expect(run.calls).toEqual([]);

    await expectNextActionRuns(run, control);
    expect(unconfirmed(run.desktop)).toBe(false);
  }, 20_000);

  it("releases a held key before the person is given the desktop, well before the hold would have ended", async () => {
    const control = newControl();
    let pressed!: () => void;
    const down = new Promise<void>((resolve) => { pressed = resolve; });
    const run = await started({ onCall: (call) => { if (call.args[0] === "keydown") pressed(); } });
    guard(run.desktop, control);

    const began = performance.now();
    const holding = refusal(run.desktop.perform({ type: "hold_key", key: "Return", duration: 5 }));
    await down;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const taken = takeOver(control, run.calls);
    const error = await holding;
    await taken;
    expectPersonInControl(error);
    expect(performance.now() - began).toBeLessThan(2_000);

    const commands = run.calls.map((call) => [call.command, ...call.args].join(" "));
    const keydown = commands.indexOf("xdotool keydown -- Return");
    const keyup = commands.indexOf("xdotool keyup -- Return");
    expect(keydown).toBeGreaterThanOrEqual(0);
    expect(keyup).toBeGreaterThan(keydown);
    // The key is up before the page is told the person has the desktop.
    expect(keyup).toBeLessThan(settledAt(run.calls));
    expectNothingHeld(run.calls);
    expect(unconfirmed(run.desktop)).toBe(false);

    await expectNextActionRuns(run, control);
  }, 20_000);

  it("releases every modifier of a modified click that is running when the person takes over", async () => {
    // At the second modifier's keydown the click has not been sent: it is never sent and the action rejects. During the click itself the
    // click has landed: the action resolves, so a retry after Hand back does not click twice. Either way both modifiers are up first.
    const isClick = (call: Call) => call.command === "xdotool" && call.args.includes("click");
    const isDown = (call: Call) => call.command === "xdotool" && call.args[0] === "keydown";
    for (const at of ["second modifier", "click"] as const) {
      const control = newControl();
      let taken: Promise<void> | undefined;
      let downs = 0;
      const run = await started({
        slow: (call) => (isClick(call) || isDown(call) ? 200 : 0),
        onCall: (call) => {
          if (isDown(call)) downs += 1;
          if (taken === undefined && (at === "click" ? isClick(call) : isDown(call) && downs === 2)) taken = takeOver(control, run.calls);
        }
      });
      guard(run.desktop, control);

      const error = await refusal(run.desktop.perform({ type: "click", x: 10, y: 10, button: "left", clicks: 1, modifiers: ["ctrl", "shift"] } as InputAction));
      expect(taken).toBeDefined();
      await taken;
      if (at === "click") {
        expect(error).toBeUndefined();
        expect(run.calls.filter(isClick)).toHaveLength(1);
      } else {
        expectPersonInControl(error);
        expect(run.calls.filter(isClick)).toHaveLength(0);
      }

      const settled = settledAt(run.calls);
      const pressed = run.calls.filter(isDown);
      expect(pressed).toHaveLength(2);
      for (const pressedKey of pressed) {
        const up = run.calls.findIndex((call) => call.command === "xdotool" && call.args[0] === "keyup" && call.args.at(-1) === pressedKey.args.at(-1));
        expect(up).toBeGreaterThan(run.calls.indexOf(pressedKey));
        expect(up).toBeLessThan(settled);
      }
      expect(run.calls.slice(settled).some(isClick)).toBe(false);
      expectNothingHeld(run.calls);
      expect(unconfirmed(run.desktop)).toBe(false);

      await expectNextActionRuns(run, control);
    }
  }, 20_000);

  it("reports a release that fails during Take over as that failure, not as person_in_control", async () => {
    const control = newControl();
    let pressed = false;
    const exec: SandboxExec = async (command, args): Promise<ExecResult> => {
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
      if (command === "xdotool" && args[0] === "keydown") pressed = true;
      if (command === "xdotool" && args[0] === "keyup") throw new Error("the display went away");
      return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    guard(desktop, control);
    const holding = refusal(desktop.perform({ type: "hold_key", key: "Return", duration: 5 }));
    for (let tries = 0; !pressed && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pressed).toBe(true);
    // The person does not get a desktop with a key left down: the Take over itself reports the failed release.
    await expect(control.onControl("you")).rejects.toThrow(/not confirmed released/u);
    const error = await holding;
    expect(error).toBeInstanceOf(Error);
    expect((error as { reason?: unknown }).reason).not.toBe("person_in_control");
    expect((error as Error).message).toMatch(/release is unconfirmed/u);
  }, 20_000);

  it("refuses an action still waiting its turn behind a running one, and it sends nothing", async () => {
    const control = newControl();
    let pressed!: () => void;
    const down = new Promise<void>((resolve) => { pressed = resolve; });
    const run = await started({ onCall: (call) => { if (call.args[0] === "keydown") pressed(); } });
    guard(run.desktop, control);

    const holding = refusal(run.desktop.perform({ type: "hold_key", key: "Return", duration: 1 }));
    await down;
    // Admitted while the agent held the desktop, it waits in the desktop's input gate behind the held key.
    const queued = refusal(run.desktop.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const taken = takeOver(control, run.calls);

    expectPersonInControl(await holding);
    expectPersonInControl(await queued);
    await taken;
    // Let anything still scheduled run before looking: the queued click never reaches the exec.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(run.calls.some((call) => call.args.includes("click") || call.args.includes("640"))).toBe(false);
    expectNothingHeld(run.calls);
    expect(unconfirmed(run.desktop)).toBe(false);

    await expectNextActionRuns(run, control);
  }, 20_000);
});

/**
 * A started desktop the person can take over: guarded by a PersonControl, as a desktop with an open viewer is. Only then does a long
 * type go in chunks; with no viewer open nobody can take over, and the text stays one command.
 */
async function withViewer(options: Parameters<typeof started>[0] = {}): Promise<Awaited<ReturnType<typeof started>>> {
  const run = await started(options);
  guard(run.desktop, new PersonControl!());
  return run;
}

describe("a long type sent in chunks", () => {
  it("keeps a long text in one command on a desktop nobody can take over", async () => {
    const run = await started();
    await run.desktop.perform({ type: "type", text: LONG_TEXT });
    expect(run.calls).toEqual([{ command: "xdotool", args: ["type", "--delay", "12", "--", LONG_TEXT] }]);
    const unwatched = new PersonControl!({ typeInPieces: () => false });
    const other = await started();
    guard(other.desktop, unwatched);
    await other.desktop.perform({ type: "type", text: LONG_TEXT });
    expect(other.calls).toEqual([{ command: "xdotool", args: ["type", "--delay", "12", "--", LONG_TEXT] }]);
  });

  it("exports the chunk size of 32 characters", () => {
    expect(TYPE_CHUNK_CHARS).toBe(32);
  });

  it("returns from performAndCapture a frame captured after the last chunk was typed", async () => {
    const run = await withViewer();
    const frame = await run.desktop.performAndCapture({ type: "type", text: LONG_TEXT });
    expect(Array.from(frame)).toEqual(Array.from(TEST_PNG));

    const typing = run.calls.map((call, index) => ({ index, text: typedText(call) })).filter((entry) => entry.text !== undefined);
    expect(typing.length).toBeGreaterThan(1);
    for (const entry of typing) expect(codePoints(entry.text!)).toBeLessThanOrEqual(32);
    expect(typing.map((entry) => entry.text).join("")).toBe(LONG_TEXT);
    // The capture is either the screenshot after the input or the capture half of the last chunk's input-and-capture; it is never
    // taken before the last chunk.
    const capture = run.calls.findIndex((call) => call.command === "scrot" || call.command === "sh");
    const last = typing.at(-1)!;
    expect(capture).toBeGreaterThanOrEqual(last.index);
    expect(run.calls.slice(0, capture + 1).filter((call) => typedText(call) !== undefined).at(-1)).toEqual(run.calls[last.index]);
    expect(run.calls.slice(capture + 1).some((call) => typedText(call) !== undefined)).toBe(false);
  });

  it("sends a long text as xdotool type commands of at most 32 code points that join to the text, in order", async () => {
    const run = await withViewer();
    await run.desktop.perform({ type: "type", text: LONG_TEXT });
    const types = run.calls.filter(isType);
    expect(types).toHaveLength(Math.ceil(LONG_TEXT.length / 32));
    for (const call of types) {
      expect(call.args.slice(0, 4)).toEqual(["type", "--delay", "12", "--"]);
      expect(call.args).toHaveLength(5);
      expect(codePoints(call.args[4]!)).toBeGreaterThan(0);
      expect(codePoints(call.args[4]!)).toBeLessThanOrEqual(32);
    }
    expect(types.map((call) => call.args[4]).join("")).toBe(LONG_TEXT);
    expect(run.calls.filter((call) => !isType(call))).toEqual([]);
  });

  it("counts characters by code point and never splits an emoji in half", async () => {
    const run = await withViewer();
    // 31 letters then an emoji: a split by UTF-16 units at 32 would cut the emoji's surrogate pair.
    const text = `${"x".repeat(31)}\u{1F600}${"y".repeat(20)}\u{1F680}\u{1F600}${"z".repeat(40)}\u{1F44D}`;
    await run.desktop.perform({ type: "type", text });
    const chunks = run.calls.filter(isType).map((call) => call.args.at(-1)!);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) {
      expect(LONE_SURROGATE.test(chunk)).toBe(false);
      expect(codePoints(chunk)).toBeLessThanOrEqual(32);
    }
    // 32 code points fit one command: the first chunk ends with the emoji.
    expect(Array.from(chunks[0]!)).toHaveLength(32);
    expect(chunks[0]!.endsWith("\u{1F600}")).toBe(true);
  });

  it("keeps a text of at most 32 code points in one command and splits one of 33", async () => {
    const run = await withViewer();
    const fits = `${"a".repeat(31)}\u{1F600}`;
    await run.desktop.perform({ type: "type", text: fits });
    expect(run.calls).toEqual([{ command: "xdotool", args: ["type", "--delay", "12", "--", fits] }]);

    run.calls.length = 0;
    const over = "b".repeat(33);
    await run.desktop.perform({ type: "type", text: over });
    const chunks = run.calls.filter(isType).map((call) => call.args.at(-1)!);
    expect(chunks).toHaveLength(2);
    expect(chunks.join("")).toBe(over);
  });

  it("checks the abort signal before each chunk, so an aborted long type stops between chunks", async () => {
    const controller = new AbortController();
    const run = await withViewer({
      slow: (call) => (isType(call) ? 20 : 0),
      onCall: (call) => { if (isType(call)) controller.abort(new Error("stopped by the caller")); }
    });
    const error = await refusal(run.desktop.perform({ type: "type", text: LONG_TEXT }, { signal: controller.signal }));
    expect(error).toBeInstanceOf(Error);
    expect(run.calls.filter(isType)).toHaveLength(1);
    const typed = run.calls.filter(isType)[0]!.args.at(-1)!;
    expect(typed.length).toBeLessThan(LONG_TEXT.length);
    expect(LONG_TEXT.startsWith(typed)).toBe(true);
    expect(unconfirmed(run.desktop)).toBe(false);
  });
});
