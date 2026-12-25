/**
 * How the shipped desktops (Docker and sandbox) open an app and learn whether it opened. One script inside the desktop checks that the
 * program exists, starts it, and looks for a new window or a living process for a short, bounded time.
 */
import { ComputerDesktopError } from "./desktop-error.js";
import { LATE, within } from "./desktop-state.js";

/** The longest an app start waits for a window; a program that takes longer is reported as started with no window yet. */
const WINDOW_WAIT_MS = 3_000;
/**
 * What the command that starts an app gets on top of the deadline for one command, the caller's own included: its look comes on top of the
 * plain start that deadline is meant for. A Docker desktop whose command runs out of time is removed with everything open in it, so there
 * the look-up that names the other apps after a start gets it too.
 */
export const APP_START_EXTRA_MS = WINDOW_WAIT_MS;
/** The longest delay a Node timer holds. It ends a longer one after 1 ms. */
const LONGEST_TIMER_MS = 2_147_483_647;

/** The deadline of a command that gets `extraMs` on top of `limitMs`, at most what a timer holds: a caller may give that much to say "no limit". */
export function withExtraTime(limitMs: number, extraMs = 0): number {
  return extraMs === 0 ? limitMs : Math.min(limitMs + extraMs, LONGEST_TIMER_MS);
}

/** The same while a person can take over: the start then stays within the time the viewer waits for a Take over. */
const WINDOW_WAIT_VIEWER_MS = 1_000;

/**
 * Starts the program `$3…` in a session of its own and prints `#omega-app <outcome>`, run as `sh -c <this> omega-open-app MS XDOTOOL PROGRAM ARG…`:
 * `missing` (no such program; nothing was started), `window` (a window with a title that was not there before is visible), `failed <exit status>`
 * (it and everything it started ended, with an error), `running` (it lives, no window after MS) or `ended` (it ended without an error, no window
 * after MS: a copy that already ran may have taken over). While the program lives, a new window that names another process as its owner is not
 * taken for its own: an app opened earlier may show its window only now. One that names no process counts as its own, so an app that fails
 * while such a window comes is said to have opened. A desktop without `/proc` starts the program and prints nothing.
 */
export const OPEN_APP_SCRIPT = String.raw`ms=$1; xdotool=$2; shift 2
say() { printf '#omega-app %s\n' "$*"; exit 0; }
command -v -- "$1" >/dev/null 2>&1 || say missing
windows() { "$xdotool" search --onlyvisible --name . 2>/dev/null; }
now() { read -r up idle </proc/uptime; echo $((§{up%.*} * 100 + 1§{up#*.} - 100)); }
ours() {
  { read -r line <"/proc/$1/stat"; } 2>/dev/null || return 1
  id=§{line%% *}
  set -- §{line##*) }
  case $1 in Z|X) return 1 ;; esac
  [ "$id" = "$pid" ] || [ "$4" = "$pid" ]
}
alive() {
  for process in /proc/[0-9]*; do
    ours "§{process#/proc/}" && return 0
  done
  return 1
}
opened() {
  owner=$("$xdotool" getwindowpid "$1" 2>/dev/null) || return 0
  [ -n "$code" ] || [ ! -e "/proc/$owner" ] || ours "$owner"
}
before=" $(windows | tr '\n' ' ') "
session=; command -v setsid >/dev/null 2>&1 && session=setsid
$session "$@" </dev/null >/dev/null 2>&1 &
pid=$!
[ -r /proc/uptime ] || exit 0
end=$(($(now) + ms / 10)); code=
while :; do
  # Asked twice: a child the program left just before it ended can be missing from the first list of processes.
  if [ -z "$code" ] && ! alive && ! alive; then
    wait "$pid"; code=$?
    [ "$code" -eq 0 ] || say failed "$code"
  fi
  for window in $(windows); do
    case $before in *" $window "*) ;; *) opened "$window" && say window ;; esac
  done
  [ "$(now)" -lt "$end" ] || break
  sleep 0.1
done
if [ -z "$code" ]; then say running; else say ended; fi`.replaceAll("§{", "${"); // § stands for the $ of a shell parameter expansion, which a template literal would read as its own

/** Prints `#omega-program yes` or `#omega-program no` for each program in `$@`, in order. */
export const INSTALLED_PROGRAMS_SCRIPT =
  "for program do if command -v -- \"$program\" >/dev/null 2>&1; then echo '#omega-program yes'; else echo '#omega-program no'; fi; done";

/** The arguments of the `sh` that looks `programs` up. */
export function lookupArguments(programs: readonly string[]): string[] {
  return ["-c", INSTALLED_PROGRAMS_SCRIPT, "omega-programs", ...programs];
}

/** The apps a desktop may start, as its options hold them: id and argument vector. */
export type AppCommands = Iterable<readonly [string, readonly string[]]>;

/** Runs `sh` with these arguments inside the desktop and gives what it printed. */
export type DesktopShell = (args: readonly string[]) => Promise<Uint8Array>;

/** The ids of the apps whose program the desktop has, or `undefined` when it gives no usable answer (nothing is known then). */
export async function openableApps(
  commands: AppCommands,
  shell: DesktopShell,
): Promise<readonly string[] | undefined> {
  const apps = [...commands].filter(([, argv]) => Array.isArray(argv) && argv.length > 0);
  if (apps.length === 0) return undefined;
  let answers: string[];
  try {
    answers = new TextDecoder()
      .decode(await shell(lookupArguments(apps.map(([, argv]) => argv[0]!))))
      .trim()
      .split("\n");
  } catch {
    return undefined;
  }
  if (
    answers.length !== apps.length ||
    !answers.every((answer) => answer === "#omega-program yes" || answer === "#omega-program no")
  )
    return undefined;
  return Object.freeze(
    apps.filter((_, index) => answers[index] === "#omega-program yes").map(([id]) => id),
  );
}

/** How long a cancelled action still waits for its start: time for a quick answer, not for the whole look. Without one the action fails. */
const ABORT_WAIT_MS = 500;

/** How long to look for a window: a caller who gives each command little time gets a short look, half of that time. */
export function windowWaitMs(commandTimeoutMs: number | undefined, viewer: boolean): number {
  const most = viewer ? WINDOW_WAIT_VIEWER_MS : WINDOW_WAIT_MS;
  return commandTimeoutMs === undefined
    ? most
    : Math.max(0, Math.min(most, Math.floor(commandTimeoutMs / 2)));
}

/** What a start that worked may still say: there is no window yet. Absent when a window opened. */
export type AppStartNote = string | undefined;

/**
 * Opens the app `id` with `argv`. Resolves with a note when it started and no window is there yet, and rejects with a
 * {@link ComputerDesktopError} (`app_not_installed`, `app_start_failed`) that names the program and the apps that can be opened here
 * when it did not start. An answer the script did not write (a caller's own executor that drops the output) is no failure. Once `signal`
 * aborts, a start that does not answer shortly after rejects: whether the app opened is not known then.
 */
export async function openDesktopApp(
  id: string,
  argv: readonly string[],
  desktop: {
    readonly shell: DesktopShell;
    readonly xdotool: string;
    readonly waitMs: number;
    /** Whether the desktop's list of apps that can be opened holds `id`. */
    readonly listed: boolean;
    /** Looks the programs up again and gives the ids of the apps that can be opened. */
    readonly openable: () => Promise<readonly string[]>;
    /**
     * Cancels the wait for a window. The look itself ends on its own inside the desktop. Absent while a viewer is open: the start is then
     * waited for, so that a Take over can hand the keyboard back after it.
     */
    readonly signal?: AbortSignal;
  },
): Promise<AppStartNote> {
  const starting = desktop
    .shell([
      "-c",
      OPEN_APP_SCRIPT,
      "omega-open-app",
      String(desktop.waitMs),
      desktop.xdotool,
      ...argv,
    ])
    .then(
      (stdout) => ({ stdout }),
      (error: unknown) => ({ error }),
    );
  let ended = await within(undefined, starting, desktop.signal);
  if (ended === LATE) ended = await within(Date.now() + ABORT_WAIT_MS, starting);
  if (ended === LATE) {
    const cause: unknown = desktop.signal?.reason;
    if (cause instanceof ComputerDesktopError) throw cause; // a Take over: the refusal every action it stops gives
    throw new Error(
      `'${id}' was being started when the action was cancelled, and the desktop has not said whether it opened. Look at the screen.`,
      { cause },
    );
  }
  if ("error" in ended) throw ended.error;
  const printed = new TextDecoder().decode(ended.stdout);
  const [outcome, status] = (/^#omega-app ([a-z]+)(?: (\d+))?$/m.exec(printed) ?? []).slice(1);
  // Installed since the last look: the list a model is given names it from now on.
  if (!desktop.listed && outcome !== "missing" && outcome !== "failed") await desktop.openable();
  if (outcome === "window") return undefined;
  if (outcome === "running")
    return `'${id}' started, no window yet. Look at the screen again in a moment.`;
  if (outcome === "ended")
    return `'${id}' started, no window yet: it ended by itself without an error, so a copy that was already running may have taken over. Look at the screen.`;
  if (outcome !== "missing" && outcome !== "failed")
    return `'${id}' started, but the desktop did not say whether a window opened. Look at the screen.`;
  const program = argv[0]!.slice(argv[0]!.lastIndexOf("/") + 1);
  const others = (await desktop.openable()).filter((app) => app !== id);
  const next =
    others.length === 0
      ? "No other app of this desktop can be opened."
      : `Apps that can be opened here: ${others.join(", ")}.`;
  throw outcome === "missing"
    ? new ComputerDesktopError(
        "app_not_installed",
        `'${id}' was not opened: its program '${program}' is not installed in this desktop. ${next}`,
      )
    : new ComputerDesktopError(
        "app_start_failed",
        `'${id}' did not open: its program '${program}' ended with exit status ${status ?? "unknown"} before it showed a window. ${next}`,
      );
}
