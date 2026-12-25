/**
 * What the shipped desktops (Docker and sandbox) know about their display between input commands, and how they keep it: the point the
 * pointer is at, read from the commands that moved it, and the window that has the keyboard when an app starts while the person can take over.
 */
import { ComputerDesktopError } from "./desktop-error.js";
import { checkFocusAtPersonInput, handBackSignal, personPressSignal, type FocusCheck } from "./xdotool-input.js";

/** The point the last `mousemove` of an xdotool command chain leaves the pointer at: the one implementation, in the xdotool input module. */
export { pointerAfter } from "./xdotool-input.js";

/** How long an app start stays in flight for its window to take the keyboard while a viewer is open, and how often it looks. */
const WINDOW_SETTLE_MS = 2_000;
const WINDOW_POLL_MS = 50;

/** The id `xdotool getactivewindow` printed, or `undefined` when no window is active (it exits 1) or it printed something else. */
export function activeWindow(code: number | null, stdout: Uint8Array): string | undefined {
  const id = new TextDecoder().decode(stdout).trim();
  return code === 0 && /^\d+$/.test(id) ? id : undefined;
}

/** The pid `xdotool getwindowpid` printed (the window's `_NET_WM_PID`), or `undefined` when it failed (the window sets none) or printed something else. */
export function windowPid(code: number | null, stdout: Uint8Array): string | undefined {
  const pid = new TextDecoder().decode(stdout).trim();
  return code === 0 && /^\d+$/.test(pid) ? pid : undefined;
}

/**
 * Gives the keyboard to the window under the pointer and waits, up to about 0.8 s, until the window manager says that it has it; `$1` is
 * xdotool. Prints the window's id then. Prints nothing and exits nonzero over anything the window manager does not manage (the wallpaper,
 * the task bar, an open menu), which has no desktop number, and for a window that does not take the keyboard. A click does the same to the
 * window it lands in, but only once the window manager has handled it, and keys sent right behind the click do not wait for that.
 */
const PICK_WINDOW = [
  'window=',
  'for line in $("$1" getmouselocation --shell 2>/dev/null); do case $line in WINDOW=*) window=${line#WINDOW=};; esac; done',
  '[ -n "$window" ] && "$1" get_desktop_for_window "$window" >/dev/null 2>&1 || exit 3',
  'looks=0',
  'until [ "$("$1" getactivewindow 2>/dev/null)" = "$window" ]; do',
  '  [ "$looks" -lt 30 ] || exit 4',
  '  [ "$looks" -gt 0 ] || "$1" windowactivate "$window" >/dev/null 2>&1 || exit 4',
  '  looks=$((looks + 1))',
  '  sleep 0.02',
  'done',
  'echo "$window"'
].join("\n");

/** The command of {@link PICK_WINDOW}, with the desktop's `xdotool`. */
export function pickWindowCommand(xdotool: string): readonly string[] {
  return ["sh", "-c", PICK_WINDOW, "sh", xdotool];
}

/** The xdotool arguments that print the ids of the visible windows, one per line. */
export const VISIBLE_WINDOWS_ARGUMENTS: readonly string[] = ["search", "--onlyvisible", "--name", ""];

/** The ids {@link VISIBLE_WINDOWS_ARGUMENTS} printed; none when it exits 1 (no window matched). Any other exit throws. */
export function visibleWindows(code: number | null, stdout: Uint8Array): ReadonlySet<string> {
  if (code === 1) return new Set();
  if (code !== 0) throw new Error("the visible windows could not be read");
  return new Set(new TextDecoder().decode(stdout).split(/\s+/).filter((id) => /^\d+$/.test(id)));
}

/**
 * The focus guards a desktop's app starts leave after Take over ({@link startKeepingFocus}): `end` stops them all (the desktop's stop
 * commits; the Docker and sandbox desktops call it then, so their guards run while a stop is attempted, and one that fails leaves them
 * running) and resolves once each has settled: none starts a command after the stop or holds a timer past it, and a command one still
 * runs at the stop is waited for, up to {@link STOP_WAIT_MS}. It resolves to a function that starts again the guards the stop ended, for
 * a caller that ends them before a stop that may fail and leave the desktop live (the Docker and sandbox desktops end them only once the
 * stop commits, so they discard it): each that the person's input or Hand back has not ended starts again, with the person's
 * window it kept and its first, frequent looks counted from the same Take over. An app start still in flight at `end` leaves its guard
 * after `end` took stock, under the stop signal `end` aborted: that guard is kept apart and starts with the others when the function is
 * called, or at once when it was called already, so the app's window is not left unguarded. `open` lets new ones run again (the desktop
 * starts) and starts none of those.
 */
export class FocusGuards {
  private stop = new AbortController();
  private readonly running = new Map<Promise<void>, FocusGuardRestart | undefined>();
  /** The restarts of guards tracked under a stop signal `end` aborted, by that signal, for the function `end` resolves to. */
  private readonly late = new Map<AbortSignal, FocusGuardRestart[]>();
  /** The signal that function opened in place of the one `end` aborted. */
  private readonly restartedAs = new WeakMap<AbortSignal, AbortSignal>();

  host(): FocusGuardHost {
    const stop = this.stop.signal;
    return {
      stop,
      track: (running, restart) => {
        if (!stop.aborted || restart === undefined) { this.track(running, restart); return; }
        // Tracked after the stop: `end` waits for it, and its restart is kept apart, so `end`'s function starts it once.
        this.track(running, undefined);
        this.restartLate(stop, restart);
      }
    };
  }

  async end(): Promise<() => void> {
    const stop = this.stop;
    stop.abort();
    if (!this.late.has(stop.signal)) this.late.set(stop.signal, []);
    const ended = [...this.running];
    await Promise.allSettled(ended.map(([running]) => running));
    return () => {
      const late = this.late.get(stop.signal) ?? [];
      this.late.delete(stop.signal);
      const reopened = this.stop === stop;
      this.open();
      if (reopened) this.restartedAs.set(stop.signal, this.stop.signal);
      for (const restart of [...ended.map(([, one]) => one), ...late]) {
        const again = restart?.(this.stop.signal);
        if (again !== undefined) this.track(again, restart);
      }
    };
  }

  open(): void {
    if (!this.stop.signal.aborted) return;
    // The desktop starts afresh: a guard left by a start in flight at the stop does not carry into it.
    this.late.delete(this.stop.signal);
    this.stop = new AbortController();
  }

  /** Starts `restart` under the signal the guards were started again with since `stop`, or keeps it for `end`'s function. */
  private restartLate(stop: AbortSignal, restart: FocusGuardRestart): void {
    let current = stop;
    for (let next = this.restartedAs.get(current); next !== undefined; next = this.restartedAs.get(current)) current = next;
    if (current.aborted) {
      this.late.get(current)?.push(restart);
      return;
    }
    const again = restart(current);
    if (again !== undefined) this.track(again, restart);
  }

  private track(running: Promise<void>, restart: FocusGuardRestart | undefined): void {
    this.running.set(running, restart);
    const done = () => { this.running.delete(running); };
    running.then(done, done);
  }
}

/** Starts a focus guard again under the desktop's new `stop` signal; `undefined` when it has ended on its own and starts nothing. */
export type FocusGuardRestart = (stop: AbortSignal) => Promise<void> | undefined;

/** X11's None focus target discards keys, even if the pointer is over an app window. */
const NO_INPUT_FOCUS = "0";

/** Give the keyboard to a window, the root (with `undefined`), or no receiver (with {@link NO_INPUT_FOCUS}). */
export function focusArguments(window: string | undefined): string[] {
  if (window === NO_INPUT_FOCUS) return ["windowfocus", NO_INPUT_FOCUS];
  return window === undefined ? ["search", "--maxdepth", "0", "--name", "", "windowfocus"] : ["windowactivate", window];
}

/**
 * What a focus restore's command says of its outcome: `true` when it exited 0, `false` when it exited otherwise or the run rejected, and
 * `undefined` when the io resolved no exit code (a value without a numeric or `null` `code`), so the outcome is not known.
 */
async function restored(restore: Promise<unknown>): Promise<boolean | undefined> {
  let result: unknown;
  try {
    result = await restore;
  } catch {
    return false;
  }
  if (typeof result !== "object" || result === null || !("code" in result)) return undefined;
  const code: unknown = result.code;
  return code === 0 ? true : code === null || typeof code === "number" ? false : undefined;
}

/** Whether `signal` was aborted by a Take over: its reason is the `person_in_control` refusal. */
function takenOver(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof ComputerDesktopError && signal.reason.reason === "person_in_control";
}

/**
 * The longest the window looks and the focus restore of an app start run, counted from the action's start: one deadline for them all,
 * within the 3 s the viewer bridge waits for a Take over, which waits for the start. A look still running then is not waited for; a restore
 * still running then is, by the start and so by the Take over, so it lands before the bridge's answer, or the bridge answers that the Take
 * over did not go through.
 */
const FOCUS_DEADLINE_MS = 3_000;
/** Poll frequently just after Take over, then less often until input, Hand back, or desktop stop. */
const FAST_GUARD_MS = 5_000;
const FOCUS_GUARD_POLL_MS = 100;
const IDLE_GUARD_POLL_MS = 1_000;
/** How long a focus guard stopped while its command runs waits for that command to settle. */
const STOP_WAIT_MS = 1_000;

/** What a look or restore that did not finish by its deadline (or before its stop) stands for. */
const LATE = Symbol("late");

/** `promise`'s value, or {@link LATE} at `deadline` or once `stop` aborts, whichever comes first; it leaves no timer or listener. */
function within<T>(deadline: number | undefined, promise: Promise<T>, stop?: AbortSignal): Promise<T | typeof LATE> {
  if (stop?.aborted === true || (deadline !== undefined && Date.now() >= deadline)) return Promise.resolve(LATE);
  return new Promise((resolve) => {
    const done = (value: T | typeof LATE) => { clearTimeout(timer); stop?.removeEventListener("abort", late); resolve(value); };
    const late = () => done(LATE);
    const timer = deadline === undefined ? undefined : setTimeout(late, deadline - Date.now());
    stop?.addEventListener("abort", late, { once: true });
    promise.then(done, late);
  });
}

/**
 * `promise`'s value while the guard is running; once `stop` aborts, {@link LATE} when `promise` settles or {@link STOP_WAIT_MS} after
 * the stop, whichever comes first, so a guard stopped while its command runs resolves after that command. It leaves no timer or listener.
 */
async function guarded<T>(promise: Promise<T>, stop: AbortSignal): Promise<T | typeof LATE> {
  const value = await within(undefined, promise, stop);
  if (!stop.aborted) return value;
  await within(Date.now() + STOP_WAIT_MS, promise);
  return LATE;
}

/**
 * Waits for an app's start command `starting` until `deadline`, and after it until the start settles or `signal` aborts (a Take over
 * that comes later), so a start that hangs holds the action, and the Take over that waits for it, no longer than the deadline once Take
 * over came. A start that fails before it is given up fails the action with its error; one given up is left to settle unobserved. It
 * leaves no timer or listener.
 */
async function startBy(deadline: number, starting: Promise<unknown>, signal: AbortSignal): Promise<void> {
  const outcome = await within(deadline, starting.then(() => ({ started: true as const }), (error: unknown) => ({ started: false as const, error })));
  if (outcome !== LATE) {
    if (!outcome.started) throw outcome.error;
    return;
  }
  if (signal.aborted) { starting.catch(() => undefined); return; }
  let late: () => void = () => undefined;
  const aborted = new Promise<typeof LATE>((resolve) => { late = () => resolve(LATE); signal.addEventListener("abort", late, { once: true }); });
  try {
    if (await Promise.race([starting, aborted]) === LATE) starting.catch(() => undefined);
  } finally {
    signal.removeEventListener("abort", late);
  }
}

/**
 * Resolves after `ms`, or at once when `stop` aborts or `waker.wake` is called (set while the pause runs); it leaves no timer or listener.
 */
function pause(ms: number, stop: AbortSignal, waker?: { wake?: (() => void) | undefined }): Promise<void> {
  if (stop.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      if (waker?.wake === done) waker.wake = undefined;
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.addEventListener("abort", done, { once: true });
    if (waker !== undefined) waker.wake = done;
  });
}

/**
 * What runs the focus guard: `stop` aborts when the desktop stops, and `track` receives the guard so the stop can wait for it, and given
 * `restart`, how to start it again after a stop that fails ({@link FocusGuards.end}).
 */
export interface FocusGuardHost {
  readonly stop: AbortSignal;
  track(running: Promise<void>, restart?: FocusGuardRestart): void;
}

/**
 * Starts an app so that its window does not take the keyboard from a person who took over meanwhile: reads the active window, starts
 * nothing once `signal` is aborted, then looks every {@link WINDOW_POLL_MS} for up to {@link WINDOW_SETTLE_MS} until another window is
 * active. A Take over (also one after the start) hands the keyboard back to the window active before the start once another took it,
 * and rejects with its reason; any other abort stops the wait and rejects with its reason. A failed look counts as no window active.
 * The looks end by one deadline, {@link FOCUS_DEADLINE_MS} from the action's start: a look still running then ends the wait. So does
 * the start command once Take over came: one still running at the deadline (or at a Take over after it) is not waited for longer. The restore
 * starts by that deadline and is waited for to its end, so it lands before the Take over it belongs to is answered (one that outlasts the
 * bridge's wait leaves the Take over not taken). `io.restore` may resolve a command result with an exit `code`: if a restore exits
 * nonzero or rejects, it attempts to clear X input focus, as the guard does.
 *
 * Given `guard` and `io.windows` (the ids of the visible windows), it reads the visible windows along with the first look, before the
 * start (one more command per start), and a Take over that came while the app started leaves a focus guard running after the start
 * settled ({@link guardFocus}): the person's windows are the ones visible before the start, less the one the start took the keyboard
 * back from, so a window the app maps, or activates again, does not keep the keyboard from the person. A failed or late read leaves no guard.
 * The guard ends at the person's first key or button press after the Take over ({@link personPressSignal}), as the viewer relays it; a
 * pointer move with no button held does not end it. So it moves the keyboard after no press of theirs: a window the person clicks into, or
 * types in, keeps the keyboard. The desktop's focus follows the pointer: a pointer move alone into another of the person's windows gives it
 * the keyboard, and one into an app's window gives the keyboard to that window, which the guard gives back to the person's window while it
 * runs. Given `io.pid` (a window's `_NET_WM_PID`), the guard counts a new window of a process one of the person's windows belongs to as
 * theirs ({@link guardFocus}).
 * Before that press ends it, the guard looks once more, and gives the keyboard back when an app took it since its last look: the viewer
 * holds the press for that look ({@link checkFocusAtPersonInput}), for at most 1 second. This is best effort: when the look or its restore
 * takes longer or fails, the press goes to whichever window has the keyboard then.
 * When that press is a click and `io.pick` is given, the guard calls it in place of the look: it gives the keyboard to the window under the
 * pointer and resolves to its id once that window has it, so the keys held behind the click go to the window the person clicked. It
 * resolves to `undefined` when the pointer is over no window that takes the keyboard; the guard then looks as at any other press.
 */
export async function startKeepingFocus(
  io: {
    active(): Promise<string | undefined>; start(): Promise<unknown>; restore(window: string | undefined): Promise<unknown>;
    windows?(): Promise<ReadonlySet<string>>; pid?(window: string): Promise<string | undefined>; pick?(): Promise<string | undefined>;
  },
  signal: AbortSignal,
  guard?: FocusGuardHost
): Promise<void> {
  const deadline = Date.now() + FOCUS_DEADLINE_MS;
  let takenAt: number | undefined;
  const mark = () => { takenAt = Date.now(); };
  signal.addEventListener("abort", mark, { once: true });
  try {
    const look = () => within(deadline, io.active().catch(() => undefined));
    const windows = io.windows;
    const [first, seen] = await Promise.all([
      look(),
      guard !== undefined && windows !== undefined ? within(deadline, windows.call(io).catch(() => undefined)) : undefined
    ]);
    const before = first === LATE ? undefined : first;
    signal.throwIfAborted();
    await startBy(deadline, io.start(), signal);
    const settleBy = Math.min(Date.now() + WINDOW_SETTLE_MS, deadline);
    let now: string | undefined | typeof LATE = before;
    while (now === before && Date.now() < settleBy && (!signal.aborted || takenOver(signal))) {
      await new Promise((resolve) => setTimeout(resolve, WINDOW_POLL_MS));
      now = await look();
    }
    const taken = takenOver(signal) && now !== before && now !== LATE ? now : undefined;
    // A restore still running at the deadline is waited for: the Take over waits for this start, so the keyboard does not move after the
    // bridge told the person the desktop is theirs (a restore that outlasts the bridge's wait makes the Take over fail instead).
    if (taken !== undefined && await restored(io.restore(before)) === false) await io.restore(NO_INPUT_FOCUS).catch(() => undefined);
    if (takenOver(signal) && guard !== undefined && seen !== undefined && seen !== LATE) {
      const pressed = personPressSignal(signal.reason);
      const handedBack = handBackSignal(signal.reason);
      const own = [handedBack, pressed].filter((one): one is AbortSignal => one !== undefined);
      const persons = new Set([...seen].filter((window) => window !== taken));
      const pid = io.pid;
      const pick = io.pick;
      const guardIo = {
        active: () => io.active(), restore: (window: string | undefined) => io.restore(window),
        ...(pid === undefined ? {} : { pid: (window: string) => pid.call(io, window) }), ...(pick === undefined ? {} : { pick: () => pick.call(io) })
      };
      const reason: unknown = signal.reason;
      const atInput = (check: FocusCheck) => checkFocusAtPersonInput(reason, check);
      const fastUntil = (takenAt ?? Date.now()) + FAST_GUARD_MS;
      // The person's window the guard keeps: a restart after a failed desktop stop keeps the one the guard last kept.
      let person = before;
      const keep = (window: string | undefined) => { person = window; };
      const run = (desktopStop: AbortSignal) => {
        // The person's input stopped the guard: not its Hand back (which aborts the press signal too) and not the desktop's stop.
        const personActed = () => pressed?.aborted === true && handedBack?.aborted !== true && !desktopStop.aborted;
        return guardFocus(guardIo, persons, person, AbortSignal.any([desktopStop, ...own]), fastUntil, taken, personActed, atInput, keep);
      };
      // A guard the person's input or Hand back ended does not start again after a desktop stop that fails.
      guard.track(run(guard.stop), (desktopStop) => (own.some((one) => one.aborted) ? undefined : run(desktopStop)));
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", mark);
  }
}

/**
 * Watch up to the person's first press, Hand back, or desktop stop. Each change of active window is classified
 * against the pre-start windows and their processes. Wait for each look and its restore before scheduling the next look. Right after a
 * restore, look once more without the pause: when that look finds the person's window, a window that takes the keyboard again before the
 * next paced look (the same window too) is a change again. A restore whose command exited 0 is known to have moved the keyboard: a look
 * that finds the app's window after it (the one right after it too) is a re-take, and restores again. A restore that exited nonzero or
 * rejected is followed by an attempt to clear X input focus, so keys do not go to the app under the pointer. The app's window still
 * counts as a change at the next paced look, which tries the person's window again. A restore whose io resolved no exit code is of
 * unknown outcome: when the look right after it finds the window it did not move, the guard does not restore that window again. So at
 * most two restores run per poll, and none repeats in a tight loop.
 *
 * Given `atInput`, the guard registers there a check the person's first press waits for: it wakes the guard from its pause for one more
 * look (one that was already running when the check came does not count, so a further look follows it), and resolves after that look and
 * its restore, or once the guard ends. A check for a click calls `io.pick` in place of the look; the window it gives the keyboard to is the
 * person's from then on. It leaves no timer or listener after the stop, and unregisters the check. Given `keep`, it passes
 * there each window it takes as the person's, so a guard started again after a failed desktop stop gives the keyboard back to that one.
 */
async function guardFocus(
  io: { active(): Promise<string | undefined>; restore(window: string | undefined): Promise<unknown>; pid?(window: string): Promise<string | undefined>; pick?(): Promise<string | undefined> },
  persons: ReadonlySet<string>, person: string | undefined, stop: AbortSignal, fastUntil: number, app?: string, personActed?: () => boolean,
  atInput?: (check: FocusCheck) => () => void, keep?: (window: string | undefined) => void
): Promise<void> {
  // Cache only the fixed pre-start windows and the app. Later windows may come and go indefinitely.
  const pids = new Map<string, string | undefined>();
  const pidOf = async (window: string): Promise<string | undefined | typeof LATE> => {
    if (stop.aborted) return LATE;
    if (pids.has(window)) return pids.get(window);
    if (io.pid === undefined) return undefined;
    const pid = await guarded(io.pid(window).catch(() => undefined), stop);
    if (pid !== LATE && (window === app || persons.has(window))) pids.set(window, pid);
    return pid;
  };
  const ofPersons = async (window: string): Promise<boolean> => {
    if (io.pid === undefined || window === app) return false;
    const [pid, appPid] = await Promise.all([pidOf(window), app === undefined ? undefined : pidOf(app)]);
    if (stop.aborted || pid === LATE || appPid === LATE || pid === undefined) return false;
    const others = await Promise.all([...persons].map(pidOf));
    // When the app shares a process with a pre-start window, process identity cannot distinguish their windows.
    return !(appPid !== undefined && (pid === appPid || others.includes(appPid))) && others.includes(pid);
  };
  // Checks that came before the look that answers them began (`waiting`), and those the running look answers (`answering`).
  const waiting: { readonly answer: () => void; readonly click: boolean }[] = [];
  const answering: { readonly answer: () => void; readonly click: boolean }[] = [];
  let ended = false;
  const waker: { wake?: (() => void) | undefined } = {};
  const unregister = atInput?.((press) => new Promise<void>((resolve) => {
    if (ended) return resolve();
    waiting.push({ answer: resolve, click: press === "click" });
    waker.wake?.();
  }));
  let last = person;
  // After a restore the guard looks once more without a pause. When that look finds the person's window, a window that takes the keyboard
  // again before the next paced look counts as a change (even the same window); after a restore that exited 0, the app's window found
  // again is a re-take and is restored again; after one of unknown outcome, the window it did not move is not restored again. Checks the
  // restore's look answers wait for that look too. A restore found by that look is followed by a paced look, so at most two restores run
  // per poll.
  let relook = false;
  try {
    while (!stop.aborted) {
      if (!relook) {
        for (const { answer } of answering.splice(0)) answer();
        const fastRemaining = fastUntil - Date.now();
        if (waiting.length === 0) await pause(fastRemaining > 0 ? Math.min(FOCUS_GUARD_POLL_MS, fastRemaining) : IDLE_GUARD_POLL_MS, stop, waker);
        if (stop.aborted) return;
      }
      const again: boolean = relook;
      relook = false;
      const clicked = waiting.some(({ click }) => click);
      answering.push(...waiting.splice(0));
      if (clicked && io.pick !== undefined) {
        const picked = await guarded(io.pick().catch(() => undefined), stop);
        if (picked === LATE || stop.aborted) return;
        if (picked !== undefined) { person = picked; last = picked; keep?.(person); continue; }
      }
      const now = await guarded(io.active().catch(() => undefined), stop);
      if (now === LATE || stop.aborted) return;
      const previous = last;
      last = now;
      if (now === undefined || now === person || now === previous) continue;
      if (persons.has(now) || await ofPersons(now)) { person = now; keep?.(person); continue; }
      if (stop.aborted) return;
      const outcome = await guarded(restored(io.restore(person)), stop);
      // The person's input landed while the restore ran: it does not stand. The keyboard goes to the screen (keys follow the pointer).
      if (stop.aborted && personActed?.() === true) await within(Date.now() + STOP_WAIT_MS, io.restore(undefined).catch(() => undefined));
      if (stop.aborted) return;
      if (outcome === false) {
        await guarded(io.restore(NO_INPUT_FOCUS).catch(() => undefined), stop);
        last = undefined;
        continue;
      }
      // A restore known to have worked leaves the person's window active: the app's window found again is a re-take.
      if (outcome === true) last = person;
      relook = !again;
    }
  } finally {
    ended = true;
    unregister?.();
    for (const { answer } of [...answering.splice(0), ...waiting.splice(0)]) answer();
  }
}
