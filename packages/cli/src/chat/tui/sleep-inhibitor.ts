// W4-09 — Sleep inhibitor for long turns.
//
// While Omega is genuinely working — a model turn is in flight, or a background lane is still
// running — the OS should not idle-sleep out from under it (a suspended laptop kills an in-flight
// turn and orphans a background worktree). The instant nothing is in flight we release, so we never
// hold the machine awake a moment longer than the work justifies. This is legibility, not a gimmick:
// the hold maps 1:1 to real active work, and a missing inhibitor binary degrades to a single dim
// note rather than a broken promise.
//
// This module is the PURE policy + the platform command table + a leak-safe acquire/release manager
// around an INJECTED spawn (so tests never touch a real `caffeinate`). The live-controller seam owns
// the wiring: `sync()` on turn/lane start, `release()`/`sync()` on the settle frame and on interrupt.

export type InhibitorPlatform = NodeJS.Platform;

/** The active-work snapshot the policy reads — pure inputs, never live objects. */
export interface SleepWorkState {
  readonly modelTurnActive: boolean;
  readonly runningLanes: number;
}

/** Pure policy: hold the machine awake iff a model turn is in flight OR a background lane is running. */
export function shouldInhibitSleep(work: SleepWorkState): boolean {
  return work.modelTurnActive || work.runningLanes > 0;
}

export interface InhibitCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface InhibitCommandOptions {
  /** Human reason surfaced to the OS where it supports one (Linux). */
  readonly reason?: string;
  /** Omega's pid: the held child self-exits if this pid dies, so a crash can never leak an inhibitor. */
  readonly watchPid?: number;
}

/**
 * The command that holds the machine awake on a platform, or `undefined` where we have no known
 * mechanism (degrade silently). Idle-sleep only — we never keep the DISPLAY lit; a long turn needs
 * the CPU awake, not the screen. Each command holds until its process is killed (that is the release
 * primitive), and — when `watchPid` is given — self-exits if Omega dies without releasing.
 */
export function inhibitCommandFor(
  platform: InhibitorPlatform,
  options: InhibitCommandOptions = {},
): InhibitCommand | undefined {
  const reason = options.reason ?? "Omega is running a long task";
  switch (platform) {
    case "darwin": {
      // `-i` = prevent idle sleep only (not `-d` display sleep). `-w <pid>` makes caffeinate self-exit
      // when Omega's pid dies, so a crash can never leave a caffeinate holding the Mac awake forever.
      const args = options.watchPid !== undefined ? ["-i", "-w", String(options.watchPid)] : ["-i"];
      return { command: "caffeinate", args };
    }
    case "linux": {
      // systemd-inhibit holds a sleep/idle lock for as long as its child runs; killing the child
      // releases it. The child watches Omega's pid so a crash releases the lock instead of leaking it.
      const child = options.watchPid !== undefined
        ? ["sh", "-c", `while kill -0 ${options.watchPid} 2>/dev/null; do sleep 30; done`]
        : ["sh", "-c", "while true; do sleep 3600; done"];
      return {
        command: "systemd-inhibit",
        args: ["--what=idle:sleep", "--why", reason, "--mode", "block", ...child],
      };
    }
    case "win32": {
      // SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED) holds until the powershell thread
      // exits — i.e. we kill it, or (watching Omega's pid) it self-exits when Omega dies.
      const wait = options.watchPid !== undefined
        ? `while(Get-Process -Id ${options.watchPid} -ErrorAction SilentlyContinue){Start-Sleep -Seconds 30}`
        : "while($true){Start-Sleep -Seconds 3600}";
      const script =
        "Add-Type -Name S -Namespace W -MemberDefinition "
        + "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint e);'; "
        + `[W.S]::SetThreadExecutionState(0x80000001); ${wait}`;
      return { command: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
    }
    default:
      return undefined;
  }
}

/** The minimal child handle the manager needs — `child_process.ChildProcess` satisfies it structurally. */
export interface InhibitorHandle {
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** Injected spawn — real one in the live-controller, a fake in tests (never touches a real binary). */
export type InhibitorSpawn = (command: string, args: readonly string[]) => InhibitorHandle;

export interface SleepInhibitorOptions {
  readonly spawn: InhibitorSpawn;
  readonly platform?: InhibitorPlatform;
  readonly reason?: string;
  readonly watchPid?: number;
  /** Off (`false`) never spawns and always releases — the env/flag opt-out lives at the seam. */
  readonly enabled?: boolean;
  /** Called at most ONCE, the first time inhibition is wanted but unavailable (the dim degrade note). */
  readonly onUnavailable?: (note: string) => void;
}

export interface SleepInhibitorController {
  /** Reconcile the desired hold against the active-work snapshot. Idempotent; never throws. */
  sync(work: SleepWorkState): void;
  /** Force release (settle · interrupt · teardown). Idempotent; never throws; never leaks. */
  release(): void;
  /** True while a child is held. */
  readonly active: boolean;
}

/**
 * Leak-safe acquire/release manager. Holds at most ONE inhibitor child at a time, keyed to whether
 * work is in flight. A binary that is missing or refuses to run marks the manager degraded (one dim
 * note, then silent) so we never spawn-storm once per turn.
 */
export function createSleepInhibitor(options: SleepInhibitorOptions): SleepInhibitorController {
  const platform = options.platform ?? "linux";
  const command = inhibitCommandFor(platform, {
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    ...(options.watchPid !== undefined ? { watchPid: options.watchPid } : {}),
  });
  const enabled = options.enabled ?? true;

  let child: InhibitorHandle | undefined;
  // Marker shared with the current child's exit listener: an intentional kill must not be mistaken
  // for the inhibitor refusing to run.
  let marker: { intentional: boolean } = { intentional: false };
  let degraded = false;
  let notified = false;

  const note = (): string =>
    command === undefined
      ? `sleep-inhibitor: no known inhibitor for ${platform} — this machine may sleep during long turns.`
      : `sleep-inhibitor: \`${command.command}\` unavailable — this machine may sleep during long turns.`;

  const notifyOnce = (): void => {
    if (notified) { return; }
    notified = true;
    options.onUnavailable?.(note());
  };

  const fail = (): void => {
    degraded = true;
    child = undefined;
    notifyOnce();
  };

  const release = (): void => {
    const handle = child;
    if (handle === undefined) { return; }
    child = undefined;
    marker.intentional = true;
    try { handle.kill(); } catch { /* already exited — nothing to release */ }
  };

  const acquire = (): void => {
    if (command === undefined) { return; }
    const localMarker = { intentional: false };
    let handle: InhibitorHandle;
    try {
      handle = options.spawn(command.command, command.args);
    } catch {
      fail(); // spawn threw synchronously (e.g. binary missing on some platforms)
      return;
    }
    child = handle;
    marker = localMarker;
    // ENOENT and friends surface asynchronously as an 'error' event.
    handle.once("error", () => {
      if (child === handle) { child = undefined; }
      fail();
    });
    // An UN-asked exit with a nonzero code means the inhibitor refused to run (missing/denied) — mark
    // degraded so we stop retrying. A clean or intentional exit just drops the reference.
    handle.once("exit", (code) => {
      if (child === handle) { child = undefined; }
      if (!localMarker.intentional && typeof code === "number" && code !== 0) { fail(); }
    });
  };

  return {
    sync(work: SleepWorkState): void {
      if (!enabled || !shouldInhibitSleep(work)) { release(); return; }
      if (child !== undefined) { return; } // already held — idempotent
      if (command === undefined || degraded) { notifyOnce(); return; }
      acquire();
    },
    release,
    get active(): boolean { return child !== undefined; },
  };
}
