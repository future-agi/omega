import { setMaxListeners } from "node:events";

import { parseComputerAction, type ComputerAction, type ComputerPoint, type ComputerScreen } from "./actions.js";
import { ComputerDesktopError, PERSON_IN_CONTROL_MESSAGE, personInControlTypedMessage } from "./desktop-error.js";
import { ownOption } from "./own-options.js";
import type { ViewerControl } from "./viewer-bridge.js";
import { XDOTOOL_BUTTON, XDOTOOL_TYPE_DELAY_MS, xdotoolCommand } from "./xdotool.js";

/** The executor supplies the fixed program name (xdotool); arguments never go through a shell. */
type Run = (args: readonly string[], timeoutMs?: number) => Promise<unknown>;

export function waitForInput(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** A key or button release that failed twice: the key or button may still be down. */
export class InputReleaseUnconfirmedError extends Error {
  override name = "InputReleaseUnconfirmedError";
}

/**
 * Take over refused because the desktop's input is unknown: an input command of the agent's ended without confirmed termination, so a key or
 * button may be down, and the desktop refuses input for good. Unlike a release that is not confirmed, trying again does not help, so it carries
 * `cannotHandOver: true`, the marker the viewer bridge reads (without importing this class) to answer the page with 409 instead of 503.
 */
export class DesktopInputUnknownError extends InputReleaseUnconfirmedError {
  override name = "DesktopInputUnknownError";
  /** The desktop can't be handed to the person at all: the viewer bridge's `onControl` option documents the marker. */
  readonly cannotHandOver = true;
}

/** A lost reply to an up is safe to retry. If the display stays unavailable, retain the release
 * obligation: no subsequent input may assume a clean keyboard. Never replay a press. */
export class InputReleases {
  private readonly pending = new Set<() => Promise<void>>();

  /** Whether a release that failed twice is still not confirmed: a key or button may be down. */
  get unconfirmed(): boolean { return this.pending.size > 0; }

  async release(run: Run, args: string[]): Promise<void> {
    const up = async () => { await run(args); this.pending.delete(up); };
    try { await up(); } catch {
      this.pending.add(up);
      await up().catch(() => { throw new InputReleaseUnconfirmedError("desktop input release is unconfirmed"); });
    }
  }

  async flush(): Promise<void> {
    if (!this.pending.size) return;
    await Promise.allSettled([...this.pending].map(up => up()));
    if (this.pending.size) throw new InputReleaseUnconfirmedError("desktop input release is unconfirmed; further input is blocked");
  }

  /** Only for a confirmed removed Docker desktop. */
  removed(): void { this.pending.clear(); }
}

/**
 * Whether a rejected xdotool input command still leaves the keyboard and pointer state known. A rejection
 * (the command's termination is unconfirmed) may come after the command pressed a key or button, so
 * only a pure pointer move (`mousemove X Y`, with or without `--sync`), which presses nothing, and the releases that {@link InputReleases} tracks
 * qualify. Every other command (key, type, click, scroll, a chained drag, a keydown or mousedown) may
 * have left input held or half-applied.
 */
export function rejectionLeavesInputKnown(args: readonly string[]): boolean {
  if (args[0] === "mousemove") {
    const point = args.slice(args[1] === "--sync" ? 2 : 1);
    return point.length === 2 && point.every(axis => /^\d+$/.test(axis));
  }
  if (args.length === 3 && args[0] === "keyup" && args[1] === "--") return true;
  return args.length === 2 && args[0] === "mouseup";
}

/** Whether `args` is a key or button release (`keyup -- <key>`, `mouseup <button>`): the cleanup a Stop still sends before it removes the container. */
export function isInputRelease(args: readonly string[]): boolean {
  return (args.length === 3 && args[0] === "keyup" && args[1] === "--") || (args.length === 2 && args[0] === "mouseup");
}

/**
 * Whether an xdotool input command that terminated with a nonzero exit still leaves the keyboard and
 * pointer state known. Its termination is confirmed, so a release sent after it lands after it: a
 * keydown or mousedown and a chained drag qualify, since their release (or the drag's guard mouseup)
 * always follows, as do a pure move and the releases themselves. A key, type, click or scroll may have
 * pressed something before it failed, and nothing releases it, so it leaves input unknown.
 */
export function exitLeavesInputKnown(args: readonly string[]): boolean {
  if (rejectionLeavesInputKnown(args)) return true;
  if (args.length === 3 && args[0] === "keydown" && args[1] === "--") return true;
  if (args.length === 2 && args[0] === "mousedown") return true;
  // The drag chain: mousemove .. mousedown <button> .. mouseup <button>, guarded by a tracked mouseup.
  return args[0] === "mousemove" && args.includes("mousedown") && args.at(-2) === "mouseup";
}

/** One input scope at a time per desktop, press through confirmed release, so no other input or
 * viewer handoff runs under another call's held key or button. Later scopes wait their turn.
 * A scope runs under its caller's signal combined with the gate's lifetime; the combined signal is made once per caller signal
 * and lifetime, and reused by every later scope under the same caller signal. */
export class InputGate {
  readonly releases = new InputReleases();
  private tail: Promise<void> = Promise.resolve();
  private lifetime: AbortController | undefined = new AbortController();
  private combined = new WeakMap<AbortSignal, AbortSignal>();

  async run<T>(body: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.lifetime === undefined) throw new Error("the desktop is stopping; no input is admitted");
    let done!: () => void;
    const mine = new Promise<void>(resolve => { done = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => mine);
    try {
      await settledOrAborted(previous, signal);
      const lifetime = this.lifetime;
      if (lifetime === undefined) throw new Error("the desktop is stopping; no input is admitted");
      await this.releases.flush();
      signal?.throwIfAborted();
      return await body(signal === undefined ? lifetime.signal : this.scopeSignal(signal, lifetime));
    } finally {
      done();
    }
  }

  /** Refuses new scopes, aborts the active one and resolves once every admitted scope has settled. */
  async close(): Promise<void> {
    const lifetime = this.lifetime;
    this.lifetime = undefined;
    lifetime?.abort(new Error("the desktop is stopping"));
    await this.tail;
  }

  open(): void {
    if (this.lifetime !== undefined) return;
    this.lifetime = new AbortController();
    this.combined = new WeakMap();
  }

  /** `signal` combined with `lifetime`, made once per caller signal in this lifetime; it carries the caller signal's mark for pieces. */
  private scopeSignal(signal: AbortSignal, lifetime: AbortController): AbortSignal {
    let combined = this.combined.get(signal);
    if (combined === undefined) {
      combined = unlimited(AbortSignal.any([signal, lifetime.signal]));
      this.combined.set(signal, combined);
    }
    return inPiecesToo(signal, combined);
  }
}

/**
 * `signal`, with no limit on its abort listeners. A combined signal is reused by every action or scope admitted under it, and each
 * one queued behind another waits on it with a listener of its own until its turn (removed then), so a busy desktop rightly holds
 * more than Node's default of 10; Node up to 22.11 would warn "Possible EventTarget memory leak detected" past 10.
 */
function unlimited(signal: AbortSignal): AbortSignal {
  setMaxListeners(0, signal);
  return signal;
}

function settledOrAborted(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (signal === undefined) return previous;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void previous.then(() => { signal.removeEventListener("abort", abort); resolve(); });
  });
}

/**
 * Carries out `action` with xdotool commands through `run`, releasing what it pressed through `releases`.
 *
 * `mousemove --sync X Y` waits for the pointer to move, so to the point the pointer is already at it waits out xdotool's own
 * sync timeout (about 15 s). Given `locate` (the desktop's read of the pointer), the action's own leading move asks it once,
 * right before the move is sent, and when the pointer is already at the target the move goes without `--sync`: the pointer
 * is there before any press all the same. To another point, or when `locate` is absent or fails, the move keeps `--sync`.
 * A step of a chain that repeats the point the chain just reached (a drag) goes without `--sync` too.
 */
export async function performXdotoolInput(
  input: ComputerAction, screen: ComputerScreen, run: Run, releases: InputReleases, signal?: AbortSignal, locate?: () => Promise<ComputerPoint>
): Promise<void> {
  signal?.throwIfAborted();
  // Both concrete desktops are public and can be called directly from untyped JS. Use only
  // the validated snapshot below, including the coordinates and keys used by cleanup.
  const action = parseComputerAction(input, screen);
  const caller = run;
  // The action's own leading move, checked against the pointer once, when it is sent; releases go through the caller's run unchanged.
  let target = pointerTarget(action);
  run = async (args, timeoutMs) => {
    let argv = args;
    if (target !== undefined && args[0] === "mousemove" && args[1] === "--sync" && args[2] === String(target.x) && args[3] === String(target.y)) {
      const to = target;
      target = undefined;
      if (locate !== undefined && await pointerIsAt(to, locate)) argv = ["mousemove", ...args.slice(2)];
      signal?.throwIfAborted();
    }
    return caller(argv[0] === "mousemove" ? syncOnlyToNewPoints(argv) : argv, timeoutMs);
  };

  async function withKeys(keys: readonly string[], body: () => Promise<void>, i = 0): Promise<void> {
    signal?.throwIfAborted();
    if (i >= keys.length) return body();
    const key = keys[i]!;
    // A rejected down may already have taken effect. Nesting the guards ensures even a
    // rejected up cannot prevent release of an earlier key. Never cancel cleanup commands.
    try {
      await run(["keydown", "--", key]);
      await withKeys(keys, body, i + 1);
    } finally {
      await releases.release(caller, ["keyup", "--", key]);
    }
  }

  async function single(commandAction: ComputerAction): Promise<void> {
    const argv = xdotoolCommand(commandAction);
    if (argv === undefined) throw new Error(`no single xdotool command for '${commandAction.type}'`);
    const timeoutMs = commandAction.type === "type" ? Math.max(20_000, commandAction.text.length * XDOTOOL_TYPE_DELAY_MS + 5_000) : 20_000;
    await run(argv.slice(1), timeoutMs);
  }

  // A long text goes in short pieces, each a whole xdotool type that presses and releases every key it sends, so an abort
  // (a Take over) stops the typing between two pieces with no key down and no command cut off. A Take over after the first
  // piece rejects with how many characters (code points) were typed, so a caller can type the rest after Hand back.
  async function typed(text: string): Promise<void> {
    const total = Array.from(text).length;
    let done = 0;
    for (const piece of typeChunks(text)) {
      if (signal?.aborted === true && done > 0 && TAKE_OVER_REASONS.has(signal.reason as object)) throw personInControlError({ typed: done, total });
      signal?.throwIfAborted();
      await single({ type: "type", text: piece });
      done += Array.from(piece).length;
    }
  }

  switch (action.type) {
    case "hold_key":
      await withKeys([action.key], () => waitForInput(action.duration * 1000, signal));
      break;
    case "left_mouse_down":
    case "left_mouse_up": {
      // Standalone up is itself the requested action. For down, arm the release just
      // before dispatch: a failed move didn't press anything, but a failed down may have.
      let release = action.type === "left_mouse_up";
      try {
        if (Object.hasOwn(action, "x")) await run(["mousemove", "--sync", String(action.x), String(action.y)]);
        if (action.type === "left_mouse_down") {
          signal?.throwIfAborted();
          release = true;
          await run(["mousedown", "1"]);
        }
      } finally {
        if (release) await releases.release(caller, ["mouseup", "1"]);
      }
      break;
    }
    case "drag":
      // One chained command presses and releases; a failure in between may leave the button down.
      try { await single(action); } catch (error) {
        await releases.release(caller, ["mouseup", XDOTOOL_BUTTON[action.button]]);
        throw error;
      }
      break;
    case "click":
    case "scroll": {
      const { modifiers, ...pointerAction } = action;
      await withKeys(Object.hasOwn(action, "modifiers") ? modifiers ?? [] : [], () => single(pointerAction));
      break;
    }
    case "type":
      if (typesInPieces(signal)) await typed(action.text);
      else await single(action);
      break;
    default:
      await single(action);
  }
  // An action whose every command already ran is not undone by a Take over that came during its last one: it resolves, so a retry
  // after Hand back does not repeat it. Any other abort still rejects.
  if (signal?.aborted === true && !TAKE_OVER_REASONS.has(signal.reason as object)) signal.throwIfAborted();
}

/** The point the leading `mousemove --sync` of a pointer action moves to, if `action` has one. */
function pointerTarget(action: ComputerAction): ComputerPoint | undefined {
  switch (action.type) {
    case "move":
    case "click":
    case "scroll":
      return { x: action.x, y: action.y };
    case "left_mouse_down":
    case "left_mouse_up":
      return Object.hasOwn(action, "x") && action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
    case "drag":
      return action.from;
    default:
      return undefined;
  }
}

/** Whether the pointer is at `point`; a pointer that cannot be read counts as elsewhere. */
async function pointerIsAt(point: ComputerPoint, locate: () => Promise<ComputerPoint>): Promise<boolean> {
  try {
    const at = await locate();
    return at.x === point.x && at.y === point.y;
  } catch {
    return false;
  }
}

/** A pointer command chain (it starts with `mousemove`) whose `mousemove --sync` steps to the point the chain just reached go without `--sync`. */
function syncOnlyToNewPoints(args: readonly string[]): readonly string[] {
  const out: string[] = [];
  let at: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "mousemove") { out.push(args[i]!); continue; }
    const sync = args[i + 1] === "--sync";
    const x = args[i + (sync ? 2 : 1)]!;
    const y = args[i + (sync ? 3 : 2)]!;
    out.push("mousemove", ...(sync && `${x} ${y}` !== at ? ["--sync"] : []), x, y);
    at = `${x} ${y}`;
    i += sync ? 3 : 2;
  }
  return out;
}

/** The point the last `mousemove` of an xdotool command chain leaves the pointer at, or `undefined` when the chain does not move it. */
export function pointerAfter(args: readonly string[]): ComputerPoint | undefined {
  const at = args.lastIndexOf("mousemove");
  if (at < 0) return undefined;
  const from = at + (args[at + 1] === "--sync" ? 2 : 1);
  const point = args.slice(from, from + 2);
  if (point.length !== 2 || !point.every(axis => /^\d+$/.test(axis))) return undefined;
  return { x: Number(point[0]), y: Number(point[1]) };
}

/** The signals of input a person can stop by Take over (a viewer is open): a long `type` under one goes in pieces. */
const PIECES = new WeakSet<AbortSignal>();

/** Whether a `type` under `signal` goes in pieces: the input was admitted by a {@link PersonControl} while a viewer could take it over. */
export function typesInPieces(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && PIECES.has(signal);
}

/** `combined` carries the mark of `signal`, which it was made from. */
function inPiecesToo(signal: AbortSignal, combined: AbortSignal): AbortSignal {
  if (PIECES.has(signal)) PIECES.add(combined);
  return combined;
}

/** The most characters (code points) one xdotool `type` command sends while a person can take over; a longer text is typed in pieces of this size. */
export const TYPE_CHUNK_CHARS = 32;

/** `text` in pieces of at most {@link TYPE_CHUNK_CHARS} code points, in order; a surrogate pair is never split. */
export function typeChunks(text: string): string[] {
  const points = Array.from(text);
  const pieces: string[] = [];
  for (let start = 0; start < points.length; start += TYPE_CHUNK_CHARS) pieces.push(points.slice(start, start + TYPE_CHUNK_CHARS).join(""));
  return pieces;
}

/** Whether `action` (a parsed one) is carried out by one xdotool command under `signal`, so its capture can share that command: not a type that goes in more than one piece. */
export function oneInputCommand(action: ComputerAction, signal: AbortSignal | undefined): boolean {
  if (xdotoolCommand(action) === undefined) return false;
  return action.type !== "type" || !typesInPieces(signal) || Array.from(action.text).length <= TYPE_CHUNK_CHARS;
}

/** The reasons a {@link PersonControl} aborted input with at Take over. */
const TAKE_OVER_REASONS = new WeakSet<object>();
/** For each Take over reason, the signal its Hand back aborts. */
const HAND_BACKS = new WeakMap<object, AbortSignal>();
/** For each Take over reason, the signal the person's first press after that Take over aborts (or its Hand back, whichever comes first). */
const PRESSES = new WeakMap<object, AbortSignal>();

/** What the person's first press after a Take over is: a `click` of the left, middle or right button, or a `key` (a wheel step counts as one). */
export type PersonPress = "click" | "key";
/** What a focus guard does at that press, before it ends ({@link checkFocusAtPersonInput}). */
export type FocusCheck = (press: PersonPress) => Promise<void>;

/** For each Take over reason, the focus guards' requests for one more look, which the person's first press after that Take over waits for. */
const FOCUS_CHECKS = new WeakMap<object, Set<FocusCheck>>();
/** The longest the person's first press after a Take over waits for the focus guards' looks ({@link PersonControl.onPersonInput}). */
const FOCUS_CHECK_MS = 1_000;

/**
 * Registers `check` with the Take over `reason` stands for (an input signal's abort reason): the person's first press after it
 * ({@link PersonControl.onPersonInput}) waits for `check`, told what the press is, before it ends the focus guards. Returns what unregisters it; with no Take over
 * behind `reason`, nothing is registered.
 */
export function checkFocusAtPersonInput(reason: unknown, check: FocusCheck): () => void {
  const checks = reason !== null && typeof reason === "object" ? FOCUS_CHECKS.get(reason) : undefined;
  if (checks === undefined) return () => undefined;
  checks.add(check);
  return () => { checks.delete(check); };
}

/** Resolves once `promise` settles or after `ms`, whichever comes first; it leaves no timer. */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => { clearTimeout(timer); resolve(); };
    promise.then(done, done);
  });
}

/** The signal aborted at the Hand back that ends the Take over `reason` (an input signal's abort reason) stands for, if it is one. */
export function handBackSignal(reason: unknown): AbortSignal | undefined {
  return reason !== null && typeof reason === "object" ? HAND_BACKS.get(reason) : undefined;
}

/**
 * The signal aborted at the person's first key or pointer-button press after the Take over `reason` stands for (an input signal's abort
 * reason), as the viewer relays it ({@link PersonControl.onPersonInput}), or at the Hand back that ends it; `undefined` when it is no Take over.
 */
export function personPressSignal(reason: unknown): AbortSignal | undefined {
  return reason !== null && typeof reason === "object" ? PRESSES.get(reason) : undefined;
}

/**
 * The refusal of the agent's input while the person has the desktop in the viewer, and the reason an action in flight at Take over is aborted with.
 * Given `progress`, the refusal of a `type` Take over stopped part-way: it carries the characters typed and says so in its message.
 */
export function personInControlError(progress?: { readonly typed: number; readonly total: number }): ComputerDesktopError {
  if (progress === undefined) return new ComputerDesktopError("person_in_control", PERSON_IN_CONTROL_MESSAGE);
  return new ComputerDesktopError("person_in_control", personInControlTypedMessage(progress.typed, progress.total), { typed: progress.typed });
}

/**
 * Who holds a desktop that has a viewer, and the agent's input under it. `run` refuses input while the person is in control.
 * Take over (`onControl("you")`) aborts every input `run` admitted, the running one and any still waiting in the desktop's input gate;
 * each rejects with `person_in_control` once the keys and buttons it pressed are released (one whose every command already ran resolves;
 * a `type` stopped part-way carries how many characters were typed). The promise Take over returns resolves when all of them have settled
 * with what they pressed released, so the person gets the desktop with nothing held. It rejects when that is not confirmed: a stopped
 * action's release failed twice, or, given the desktop's `releases`, a release is still pending after one more try once the stopped
 * input settled, or, given `inputUnknown` (the desktop's own block on input), it is true once the stopped input settled: an input command
 * ended without confirmed termination, so a key or button may be down (that refusal is a {@link DesktopInputUnknownError}, which the viewer
 * bridge answers with 409: the desktop can't be handed over at all). A repeated Take over report answers the same way, for the input
 * the last Take over stopped. The abort stops an action
 * between its commands and cancels no command, so it does not leave the desktop's input blocked. Hand back (`onControl("agent")`) admits
 * input again, also after a Take over that rejected; the desktop's input gate still refuses input while a release is pending.
 * While `typeInPieces()` is true (a viewer is open, so the person can take over), a `type` it admits goes in pieces of at most
 * {@link TYPE_CHUNK_CHARS} characters; otherwise it stays one command.
 *
 * An admitted action runs under its caller's signal combined with the take-over signal. The combined signal is made once per caller
 * signal (and per choice of pieces) between a Hand back and the next Take over, and reused by every action admitted under it.
 */
export class PersonControl {
  private who: ViewerControl = "agent";
  private session = new AbortController();
  private confirmedTakeOver = false;
  private reportGeneration = 0;
  private readonly waiters = new Set<(control?: ViewerControl) => void>();
  private takeOver = new AbortController();
  /** Aborted at the Hand back that ends the person's control the last Take over began. */
  private handBack = new AbortController();
  /** Aborted at the person's first press after the last Take over, or at its Hand back. */
  private press = new AbortController();
  /** The reason the last Take over aborted input with: the key of its focus guards' checks. */
  private takeOverReason: object | undefined;
  /** What the person's first press after the last Take over waits for: the focus guards' looks, then the press signal's abort. */
  private pressed: Promise<void> | undefined;
  /** The signals input is admitted under until the next Take over, by caller signal (the take-over signal stands for none): plain, in pieces. */
  private signals = new WeakMap<AbortSignal, [AbortSignal | undefined, AbortSignal | undefined]>();
  /** What each admitted action that has not settled settles with: nothing, or its error. */
  private readonly admitted = new Set<Promise<unknown>>();
  /** What the input the last Take over stopped settled with. */
  private stopped: readonly Promise<unknown>[] = [];
  private readonly typeInPieces: () => boolean;
  private readonly releases: InputReleases | undefined;
  private readonly inputUnknown: () => boolean;

  constructor(options: { readonly typeInPieces?: () => boolean; readonly releases?: InputReleases; readonly inputUnknown?: () => boolean } = {}) {
    this.typeInPieces = options.typeInPieces ?? (() => true);
    this.releases = options.releases;
    this.inputUnknown = options.inputUnknown ?? (() => false);
  }

  get personInControl(): boolean { return this.who === "you"; }

  close(): void {
    this.session.abort();
    for (const notify of this.waiters) notify();
  }

  open(): void {
    if (!this.session.signal.aborted) return;
    this.session = new AbortController();
    this.onControl("agent");
    this.admitted.clear();
    this.stopped = [];
  }

  waitForControl(control: ViewerControl, options?: { readonly signal?: AbortSignal }): Promise<void> {
    const signal = options === undefined ? undefined : ownOption(options, "signal");
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      this.session.signal.throwIfAborted();
      if (this.who === control && (control === "agent" || this.confirmedTakeOver)) { resolve(); return; }
      const cleanup = () => {
        this.waiters.delete(notify);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => { cleanup(); reject(signal?.reason); };
      const notify = (who?: ViewerControl) => {
        if (who !== undefined && who !== control) return;
        cleanup();
        if (who === undefined) reject(AbortSignal.abort().reason);
        else resolve();
      };
      this.waiters.add(notify);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  onControl(who: ViewerControl): Promise<void> | undefined {
    const result = this.reportControl(who);
    // Consumers that await the report see its failure; a fire-and-forget report is not an unhandled rejection.
    result?.catch(() => undefined);
    return result;
  }

  private reportControl(who: ViewerControl): Promise<void> | undefined {
    if (this.session.signal.aborted) return who === "you" ? Promise.reject(this.session.signal.reason) : undefined;
    if (who !== "you" && who !== "agent") return undefined;
    if (who === this.who) return who === "you" ? this.handedOver() : undefined;
    this.who = who;
    if (who === "agent") {
      this.reportGeneration++;
      this.confirmedTakeOver = false;
      this.takeOver = new AbortController();
      this.signals = new WeakMap();
      for (const notify of this.waiters) notify(who);
      this.handBack.abort();
      this.press.abort();
      return undefined;
    }
    const reason = personInControlError();
    TAKE_OVER_REASONS.add(reason);
    this.handBack = new AbortController();
    HAND_BACKS.set(reason, this.handBack.signal);
    this.press = new AbortController();
    PRESSES.set(reason, this.press.signal);
    FOCUS_CHECKS.set(reason, new Set());
    this.takeOverReason = reason;
    this.pressed = undefined;
    this.takeOver.abort(reason);
    this.stopped = [...this.admitted];
    return this.handedOver();
  }

  /**
   * The viewer relayed the person's first press since the last Take over (a key or a pointer button; the viewer does not tell a pointer
   * move with no button held): the focus guards it left end. Each of them first looks at the active window once more, and gives the
   * keyboard back to the person's window when another took it, or, when the press is a `click`, gives it to the window the click lands in;
   * the promise this returns resolves after those looks (for at most 1 second),
   * when the guards end, so the viewer can hold the press for that time. The hold is best effort: the viewer forwards the press when this
   * resolves, after 1 second, or at a Hand back, and drops it when the viewer closes. With no guard running,
   * the guards' signal is aborted at once. Later calls share the answer of the first; while the agent is in control it resolves at once.
   */
  onPersonInput(press: PersonPress = "key"): Promise<void> {
    if (this.who !== "you") return Promise.resolve();
    if (this.pressed !== undefined) return this.pressed;
    const pressed = this.press;
    const checks = [...(this.takeOverReason === undefined ? [] : FOCUS_CHECKS.get(this.takeOverReason) ?? [])];
    if (checks.length === 0) {
      pressed.abort();
      this.pressed = Promise.resolve();
      return this.pressed;
    }
    const looks = Promise.all(checks.map(async (check) => { await check(press); }).map((look) => look.catch(() => undefined)));
    this.pressed = settledWithin(looks, FOCUS_CHECK_MS).then(() => { pressed.abort(); });
    return this.pressed;
  }

  async run<T>(signal: AbortSignal | undefined, body: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.who === "you") throw personInControlError();
    // An action stopped by Take over rejects with its reason, `person_in_control`; any other failure is reported as it is.
    const running = body(this.admittedSignal(signal, this.typeInPieces()));
    const tracked = running.then(() => undefined, (error: unknown) => error);
    this.admitted.add(tracked);
    void tracked.then(() => { this.admitted.delete(tracked); });
    return running;
  }

  /** The signal an action admitted under `signal` runs under, marked when its `type` goes in `pieces`, so the mark is decided per action. */
  private admittedSignal(signal: AbortSignal | undefined, pieces: boolean): AbortSignal {
    const takeOver = this.takeOver.signal;
    const key = signal ?? takeOver;
    let made = this.signals.get(key);
    if (made === undefined) {
      made = [undefined, undefined];
      this.signals.set(key, made);
    }
    const slot = pieces ? 1 : 0;
    let admitted = made[slot];
    if (admitted === undefined) {
      admitted = unlimited(signal === undefined ? AbortSignal.any([takeOver]) : AbortSignal.any([signal, takeOver]));
      if (pieces) PIECES.add(admitted);
      made[slot] = admitted;
    }
    return admitted;
  }

  /**
   * Settles once the input the last Take over stopped has settled: rejects when a key or button it pressed is not confirmed released, or
   * when the desktop's input state is unknown then (an input command ended without confirmed termination).
   */
  private async handedOver(): Promise<void> {
    const session = this.session.signal;
    const generation = ++this.reportGeneration;
    this.confirmedTakeOver = false;
    const outcomes = await Promise.all(this.stopped);
    session.throwIfAborted();
    // Unknown input can't be handed over at all, so it is said first: a release still unconfirmed besides changes nothing a retry could fix.
    if (this.inputUnknown()) throw new DesktopInputUnknownError("an input command of the agent's ended without confirmed termination, so a key or button may be down; the person does not get the desktop");
    if (this.releases?.unconfirmed === true) {
      await this.releases.flush().catch(() => undefined);
      session.throwIfAborted();
    }
    const unconfirmed = this.releases === undefined ? outcomes.some(outcome => outcome instanceof InputReleaseUnconfirmedError) : this.releases.unconfirmed;
    if (unconfirmed) throw new InputReleaseUnconfirmedError("a key or button the agent's input pressed is not confirmed released; the person does not get the desktop");
    if (this.inputUnknown()) throw new DesktopInputUnknownError("an input command of the agent's ended without confirmed termination, so a key or button may be down; the person does not get the desktop");
    // Hand back or a newer attempt supersedes notification, not the report's release checks.
    if (generation !== this.reportGeneration || this.who !== "you") return;
    this.confirmedTakeOver = true;
    for (const notify of this.waiters) notify("you");
  }
}

/** Read numeric fields from getmouselocation --shell as data; never execute its output. */
export function parseCursorPosition(bytes: Uint8Array, screen: ComputerScreen): ComputerPoint {
  const lines = new TextDecoder().decode(bytes).trim().split(/\r?\n/);
  function axis(name: string, limit: number): number {
    const fields = lines.filter(line => line.startsWith(`${name}=`));
    const field = fields[0]?.slice(2);
    const value = Number(field);
    if (fields.length !== 1 || !field || !/^\d+$/.test(field) || !Number.isSafeInteger(value) || value >= limit) {
      throw new Error(`xdotool returned an invalid cursor ${name} coordinate`);
    }
    return value;
  }
  return { x: axis("X", screen.width), y: axis("Y", screen.height) };
}
