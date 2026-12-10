import { getEventListeners, setMaxListeners } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComputerAction } from "./actions.js";
import { ComputerDesktopError, PERSON_IN_CONTROL_MESSAGE } from "./desktop-error.js";
import { InputGate, PersonControl, performXdotoolInput, TYPE_CHUNK_CHARS, waitForInput } from "./xdotool-input.js";

/**
 * Desktop UX round 13e, the input side of Take over: the promise Take over returns rejects when the person would get a desktop
 * with a key or button that is not confirmed released; a long `type` stopped part-way says how much of it was typed; and the
 * signal each admitted action runs under is reused, not made anew per action.
 *
 * A desktop here is the pair the real ones use, a {@link PersonControl} in front of an {@link InputGate}, around
 * `performXdotoolInput` with a fake xdotool `run`.
 */
const screen = { width: 1280, height: 800 } as const;

type Run = (args: readonly string[], timeoutMs?: number) => Promise<unknown>;

function desktop(run: Run, options: { readonly typeInPieces?: () => boolean; readonly withReleases?: boolean } = {}) {
  const gate = new InputGate();
  const control = new PersonControl({
    ...(options.typeInPieces === undefined ? {} : { typeInPieces: options.typeInPieces }),
    ...(options.withReleases === true ? { releases: gate.releases } : {})
  } as ConstructorParameters<typeof PersonControl>[0]);
  const perform = (action: ComputerAction, signal?: AbortSignal) =>
    control.run(signal, admitted => gate.run(scoped => performXdotoolInput(action, screen, run, gate.releases, scoped), admitted));
  return { gate, control, perform };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => { vi.restoreAllMocks(); });

describe("Take over does not hand over a desktop with a key that is not confirmed released", () => {
  it("rejects when an aborted action's release failed twice", async () => {
    const run: Run = async args => { if (args[0] === "keyup") throw new Error("the display went away"); };
    const { control, perform } = desktop(run);
    const held = perform({ type: "hold_key", key: "shift", duration: 5 });
    await tick();
    const handedOver = control.onControl("you");
    await expect(held).rejects.toThrow("desktop input release is unconfirmed");
    await expect(handedOver).rejects.toThrow();
  });

  it("rejects when a release is still pending from earlier input, after one more try", async () => {
    let ups = 0;
    const run: Run = async args => { if (args[0] === "keyup") { ups += 1; throw new Error("the display went away"); } };
    const { control, perform } = desktop(run, { withReleases: true });
    await expect(perform({ type: "hold_key", key: "ctrl", duration: 0.001 })).rejects.toThrow("desktop input release is unconfirmed");
    expect(ups).toBe(2);
    await expect(control.onControl("you")).rejects.toThrow();
    expect(ups).toBe(3);
  });

  it("resolves when the one more try confirms the pending release", async () => {
    let ups = 0;
    const run: Run = async args => { if (args[0] === "keyup" && (ups += 1) <= 2) throw new Error("the display went away"); };
    const { control, perform } = desktop(run, { withReleases: true });
    await expect(perform({ type: "hold_key", key: "ctrl", duration: 0.001 })).rejects.toThrow("desktop input release is unconfirmed");
    await expect(control.onControl("you")).resolves.toBeUndefined();
    expect(ups).toBe(3);
  });

  it("resolves once every admitted action settled with its keys and buttons released", async () => {
    const sent: string[] = [];
    const run: Run = async args => { sent.push(args.join(" ")); };
    const { control, perform } = desktop(run, { withReleases: true });
    const held = perform({ type: "hold_key", key: "shift", duration: 5 });
    const waiting = perform({ type: "left_mouse_down", x: 10, y: 10 });
    await tick();
    await expect(control.onControl("you")).resolves.toBeUndefined();
    await expect(held).rejects.toMatchObject({ reason: "person_in_control" });
    await expect(waiting).rejects.toMatchObject({ reason: "person_in_control" });
    expect(sent).toEqual(["keydown -- shift", "keyup -- shift"]);
  });

  it("a repeated Take over report rejects the same way while the release stays unconfirmed", async () => {
    const run: Run = async args => { if (args[0] === "keyup") throw new Error("the display went away"); };
    const { control, perform } = desktop(run, { withReleases: true });
    const held = perform({ type: "hold_key", key: "shift", duration: 5 });
    await tick();
    await expect(control.onControl("you")).rejects.toThrow();
    await expect(held).rejects.toThrow("desktop input release is unconfirmed");
    await expect(control.onControl("you")).rejects.toThrow();
  });

  it("after a failed Take over, Hand back admits input again and the gate keeps refusing it while the release is pending", async () => {
    let display = false;
    const sent: string[] = [];
    const run: Run = async args => {
      if (args[0] === "keyup" && !display) throw new Error("the display went away");
      sent.push(args.join(" "));
    };
    const { control, perform } = desktop(run, { withReleases: true });
    const held = perform({ type: "hold_key", key: "shift", duration: 5 });
    await tick();
    await expect(control.onControl("you")).rejects.toThrow();
    await expect(held).rejects.toThrow();
    expect(control.onControl("agent")).toBeUndefined();
    expect(control.personInControl).toBe(false);
    await expect(perform({ type: "key", keys: "Return" })).rejects.toThrow("further input is blocked");
    display = true;
    await perform({ type: "key", keys: "Return" });
    expect(sent).toEqual(["keydown -- shift", "keyup -- shift", "key --clearmodifiers --delay 40 -- Return"]);
    await expect(control.onControl("you")).resolves.toBeUndefined();
  });
});

describe("a long type stopped part-way by Take over says how much was typed", () => {
  it("puts the code points already typed on the person_in_control error and in its message", async () => {
    const pieces: string[] = [];
    let control!: PersonControl;
    const run: Run = async args => {
      if (args[0] !== "type") return;
      pieces.push(args.at(-1)!);
      if (pieces.length === 2) void control.onControl("you");
    };
    const made = desktop(run);
    control = made.control;
    const error = await made.perform({ type: "type", text: "a".repeat(100) }).then(() => undefined, (caught: unknown) => caught);
    expect(pieces).toEqual(["a".repeat(TYPE_CHUNK_CHARS), "a".repeat(TYPE_CHUNK_CHARS)]);
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect(error).toMatchObject({ reason: "person_in_control", typed: 64 });
    expect((error as Error).message).toBe("The person has control of the desktop in the viewer. 64 of 100 characters were typed; wait for Hand back, then type the rest.");
  });

  it("counts code points, so a caller resumes with Array.from(text).slice(typed)", async () => {
    const text = "\u{1F600}".repeat(40) + "end";
    let control!: PersonControl;
    const typed: string[] = [];
    const run: Run = async args => {
      if (args[0] !== "type") return;
      typed.push(args.at(-1)!);
      void control.onControl("you");
    };
    const made = desktop(run);
    control = made.control;
    const error = await made.perform({ type: "type", text }).then(() => undefined, (caught: unknown) => caught) as ComputerDesktopError;
    expect(error.typed).toBe(TYPE_CHUNK_CHARS);
    expect(error.message).toContain(`${TYPE_CHUNK_CHARS} of 43 characters were typed`);
    expect(typed.join("") + Array.from(text).slice(error.typed).join("")).toBe(text);
  });

  it("keeps the plain refusal, with no count, for a type refused before any piece and for other input", async () => {
    const { control, perform } = desktop(async () => undefined);
    void control.onControl("you");
    for (const action of [{ type: "type", text: "a".repeat(100) }, { type: "key", keys: "Return" }] as const) {
      const error = await perform(action).then(() => undefined, (caught: unknown) => caught) as ComputerDesktopError;
      expect(error.reason).toBe("person_in_control");
      expect(error.message).toBe(PERSON_IN_CONTROL_MESSAGE);
      expect(Object.hasOwn(error, "typed")).toBe(false);
    }
  });

  it("carries typed only when given", () => {
    expect(new ComputerDesktopError("person_in_control", "m", { typed: 3 } as never).typed).toBe(3);
    expect(Object.hasOwn(new ComputerDesktopError("person_in_control", "m"), "typed")).toBe(false);
  });
});

describe("the signal an admitted action runs under is reused, not made per action", () => {
  const ACTIONS = 16_000;

  async function through(signalFor: (index: number) => AbortSignal | undefined): Promise<number> {
    const control = new PersonControl({ typeInPieces: () => true });
    const gate = new InputGate();
    const start = performance.now();
    for (let index = 0; index < ACTIONS; index += 1) await control.run(signalFor(index), admitted => gate.run(async () => undefined, admitted));
    return performance.now() - start;
  }

  it("makes a handful of combined signals for 16k actions under one caller signal or none", async () => {
    const any = vi.spyOn(AbortSignal, "any");
    const shared = new AbortController().signal;
    await through(() => undefined);
    await through(() => shared);
    expect(any.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("runs 16k no-op actions through PersonControl and InputGate within a generous bound", async () => {
    const shared = new AbortController().signal;
    await through(() => shared); // warm up
    const ms = Math.min(await through(() => shared), await through(() => undefined));
    console.log(`R13E-SIGNALS ${JSON.stringify({ actions: ACTIONS, ms: Math.round(ms) })}`);
    expect(ms).toBeLessThan(1500);
  }, 60_000);

  it("keeps each action's own caller signal: aborting one stops that action only", async () => {
    const { perform } = desktop(async () => undefined);
    const mine = new AbortController();
    const other = new AbortController();
    const stopped = perform({ type: "hold_key", key: "a", duration: 5 }, mine.signal);
    const goesOn = perform({ type: "key", keys: "b" }, other.signal).catch(() => "refused");
    await tick();
    mine.abort(new Error("the caller stopped"));
    await expect(stopped).rejects.toThrow("the caller stopped");
    expect(await goesOn).not.toBe("refused");
    expect(other.signal.aborted).toBe(false);
  });

  it("still decides per action whether a long type goes in pieces, under one shared caller signal", async () => {
    let viewer = true;
    const typed: string[] = [];
    const { perform } = desktop(async args => { if (args[0] === "type") typed.push(args.at(-1)!); }, { typeInPieces: () => viewer });
    const shared = new AbortController().signal;
    const text = "b".repeat(TYPE_CHUNK_CHARS + 1);
    await perform({ type: "type", text }, shared);
    viewer = false;
    await perform({ type: "type", text }, shared);
    viewer = true;
    await perform({ type: "type", text });
    viewer = false;
    await perform({ type: "type", text });
    expect(typed.map(piece => piece.length)).toEqual([TYPE_CHUNK_CHARS, 1, TYPE_CHUNK_CHARS + 1, TYPE_CHUNK_CHARS, 1, TYPE_CHUNK_CHARS + 1]);
  });

  it("aborts input admitted after a Hand back at the next Take over, under the same caller signal", async () => {
    const { control, perform } = desktop(async () => undefined);
    const shared = new AbortController().signal;
    void control.onControl("you");
    control.onControl("agent");
    const held = perform({ type: "hold_key", key: "a", duration: 5 }, shared);
    await tick();
    await control.onControl("you");
    await expect(held).rejects.toMatchObject({ reason: "person_in_control" });
    control.onControl("agent");
    await expect(perform({ type: "key", keys: "a" }, shared)).resolves.toBeUndefined();
  });
});

describe("a reused signal takes as many waiters as there is queued input, with no listener-leak warning", () => {
  const QUEUED = 20;

  /**
   * The process warnings named MaxListenersExceededWarning emitted while `body` runs (Node emits them on a later tick).
   * Node up to 22.11 gives every AbortSignal a limit of 10 abort listeners and warns past it; later Node gives an AbortSignal no
   * limit. So that the warning shows on any Node, a combined signal made while `body` runs starts with that limit of 10.
   */
  async function leakWarnings(body: () => Promise<void>): Promise<string[]> {
    const any = AbortSignal.any.bind(AbortSignal);
    vi.spyOn(AbortSignal, "any").mockImplementation(signals => {
      const combined = any(signals);
      setMaxListeners(10, combined);
      return combined;
    });
    const warnings: string[] = [];
    const listen = (warning: Error) => { if (warning.name === "MaxListenersExceededWarning") warnings.push(warning.message); };
    process.on("warning", listen);
    try {
      await body();
      await tick();
      await tick();
    } finally {
      process.off("warning", listen);
    }
    return warnings;
  }

  for (const caller of ["no caller signal", "one shared caller signal"] as const) {
    it(`queues ${QUEUED} actions through PersonControl and InputGate under ${caller} with no warning, and removes every waiter once they settle`, async () => {
      const control = new PersonControl();
      const gate = new InputGate();
      const shared = caller === "no caller signal" ? undefined : new AbortController().signal;
      let release!: () => void;
      const first = new Promise<void>(resolve => { release = resolve; });
      const admitted = new Set<AbortSignal>();
      let runs: Promise<void>[] = [];
      const warnings = await leakWarnings(async () => {
        runs = Array.from({ length: QUEUED }, (_, index) => control.run(shared, signal => {
          admitted.add(signal);
          return gate.run(async () => { if (index === 0) await first; }, signal);
        }));
        await tick();
      });
      expect(warnings).toEqual([]);
      // One signal for every action, with a waiter for each action queued behind the first.
      expect(admitted.size).toBe(1);
      const [signal] = admitted;
      expect(getEventListeners(signal!, "abort")).toHaveLength(QUEUED - 1);
      release();
      await Promise.all(runs);
      expect(getEventListeners(signal!, "abort")).toHaveLength(0);
    });
  }

  it(`lets ${QUEUED} waits run at once under the signal one InputGate scope gets, with no warning`, async () => {
    const gate = new InputGate();
    const caller = new AbortController().signal;
    let scoped: AbortSignal | undefined;
    const warnings = await leakWarnings(() => gate.run(async signal => {
      scoped = signal;
      await Promise.all(Array.from({ length: QUEUED }, () => waitForInput(1, signal)));
    }, caller));
    expect(warnings).toEqual([]);
    expect(getEventListeners(scoped!, "abort")).toHaveLength(0);
  });
});
