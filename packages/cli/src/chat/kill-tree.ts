/**
 * Kill-tree (W2-05) — find and honestly stop the governed shell children an interrupted turn (or a
 * `/processes` row kill) leaves running.
 *
 * WHY this exists: the sandbox spawns every governed command DETACHED (its own process group), and
 * the chat turn's abort signal does not reach an in-flight `sandbox.run` — so Esc used to abort the
 * model stream while the spawned `sleep 300`/`pnpm test` kept spending. This module discovers those
 * children from the live process table, SIGTERMs their process groups, verifies after a short grace,
 * and SIGKILLs stragglers — returning REAL counts so the interrupt receipt ("killed 2 processes")
 * is true by construction.
 *
 * Shape: the parsing/selection/counting logic is pure (unit-testable on fixture tables); the two
 * effectful edges — reading the process table and sending signals — are injectable via `KillTreeIo`,
 * with thin real defaults (`ps`, `process.kill`; on Windows PowerShell and `taskkill`). No engine imports, no network.
 *
 * Attribution: every sandbox child is a detached direct child of THIS process — including background
 * lanes' commands, which an Esc aimed at the ACTIVE turn must NOT kill. Callers therefore pass the
 * active turn's in-flight command lines as `commandHints`; only children whose command line matches
 * a hint are targeted. (`/processes` row kill targets one explicit pid instead, so it needs no hints.)
 */
import { execFile, execFileSync } from "../own-programs.js";

/** One row of the live process table (the subset the kill-tree needs). */
export interface PsProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly ppid: number;
  readonly command: string; /** Windows: when it began, in ms. Windows gives a number away again, so a parent is one only when it began first. */ readonly startedAt?: number;
}

/** Injectable effect seams; every field has a real default (ps / process.kill / setTimeout). */
export interface KillTreeIo {
  /**
   * Read the live process table (default: async `ps -axo pid=,pgid=,ppid=,command=`, PowerShell on win32; [] on error). A caller that
   * goes on to end the commands itself passes {@link readProcessTable}: once a shell is gone, a child that left its
   * group can no longer be found.
   */
  readonly listProcessTable?: () => readonly PsProcessRow[] | Promise<readonly PsProcessRow[]>;
  /** Send a signal (default `process.kill`); MUST throw for a dead pid so signal-0 aliveness works. */
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long SIGTERM gets before SIGKILL escalation (default 500ms — Esc should feel immediate). */
  readonly graceMs?: number;
  /** Process groups that get SIGTERM from their own abort, which the caller fires next: they do not get it twice. */
  readonly abortable?: ReadonlySet<number>; /** Whose processes these are; default `process.platform`. */ readonly platform?: NodeJS.Platform; /** Windows: ends a process with all below it (default `taskkill /T /F`); it never rejects. */ readonly endWindowsTree?: (pid: number) => Promise<void>; /** Windows: the second look at the table, before a process is ended by its number alone. */ readonly listProcessTableAgain?: () => Promise<readonly PsProcessRow[]>;
}

/** Honest counts from one sweep: what was targeted, what was actually alive and killed, what resisted. */
export interface KillTreeResult {
  /** Distinct process groups targeted (one per governed child). */
  readonly targetedGroups: number;
  /** Processes (group members) that were ALIVE when SIGTERM landed — SIGKILL guarantees the stragglers. */
  readonly killedProcesses: number;
  /** Groups that survived the grace period and were escalated to SIGKILL. */
  readonly escalatedGroups: number;
}

const DEFAULT_GRACE_MS = 500;
/** How often the sweep looks whether everything has ended, so it does not sleep through the rest of the grace. */
const GRACE_CHECK_MS = 50;

/** Tool names whose in-flight call means a governed shell child may be running. */
const GOVERNED_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["shell", "terminal_exec", "bash", "run_command", "exec"]);

/**
 * Parse `ps -axo pid=,pgid=,ppid=,command=` output. Pure and forgiving: malformed lines are skipped,
 * the command keeps its internal spaces.
 */
export function parsePsProcessTable(text: string): PsProcessRow[] {
  const rows: PsProcessRow[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match === null) {
      continue;
    }
    rows.push({
      pid: Number.parseInt(match[1]!, 10),
      pgid: Number.parseInt(match[2]!, 10),
      ppid: Number.parseInt(match[3]!, 10),
      command: match[4]!.trim()
    });
  }
  return rows;
}

/** The second form is for the BusyBox ps of Alpine, which has no -ax and no `command` column; the parser skips its header. */
const PS_ARGUMENT_FORMS = [["-axo", "pid=,pgid=,ppid=,command="], ["-o", "pid,pgid,ppid,args"]];

/** Read the real process table. Returns [] on any failure of ps or, on win32, of PowerShell. */
export function readProcessTable(platform: NodeJS.Platform = process.platform, windows?: WindowsProcessTableSource): PsProcessRow[] {
  if (platform === "win32") {
    return readWindowsProcessTable(windows);
  }
  for (const args of PS_ARGUMENT_FORMS) {
    try {
      const out = execFileSync("ps", args, {
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"] // a refused option prints ps's usage text, which would land in the chat
      });
      return parsePsProcessTable(out);
    } catch {
      // Try the next form.
    }
  }
  return [];
}

/** Read the process table without blocking the TUI event loop. */
export async function readProcessTableAsync(platform: NodeJS.Platform = process.platform, windows?: WindowsProcessTableSource): Promise<PsProcessRow[]> {
  if (platform === "win32") {
    return readWindowsProcessTableAsync(windows);
  }
  for (const args of PS_ARGUMENT_FORMS) {
    const rows = await new Promise<PsProcessRow[] | undefined>((resolve) => {
      execFile("ps", args, {
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024
      }, (error, stdout) => {
        resolve(error === null ? parsePsProcessTable(stdout) : undefined);
      });
    });
    if (rows !== undefined) {
      return rows;
    }
  }
  return [];
}

/**
 * The command-line hint for a governed shell tool call's spawned child, or undefined for any other
 * tool. `shell {command}` spawns `bash -lc <command>`; `terminal_exec {command,args}` spawns the
 * argv directly — both leave the hint verbatim in the child's ps command line.
 */
export function governedShellCommandHint(toolName: string, args: unknown): string | undefined {
  if (!GOVERNED_SHELL_TOOL_NAMES.has(toolName)) {
    return undefined;
  }
  let obj = args;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return undefined;
    }
  }
  if (typeof obj !== "object" || obj === null) {
    return undefined;
  }
  const command = (obj as { command?: unknown }).command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return undefined;
  }
  const argv = (obj as { args?: unknown }).args;
  const tail = Array.isArray(argv) ? argv.filter((a): a is string => typeof a === "string").join(" ") : "";
  return tail.length > 0 ? `${command} ${tail}` : command;
}

/** Does a child's ps command line correspond to a hint (the two canonical spawn shapes + a long-hint fallback)? */
function commandMatchesHint(childCommand: string, hint: string): boolean {
  if (hint.length === 0) {
    return false;
  }
  return (
    childCommand === hint ||
    childCommand === `bash -lc ${hint}` ||
    (hint.length >= 8 && childCommand.includes(hint))
  );
}

/**
 * Select the governed shell children of `rootPid`: DIRECT children that lead their OWN process group
 * (the sandbox spawns detached, so each governed command is a group leader; MCP stdio servers and
 * other in-group children are excluded by construction). With non-empty `commandHints`, only children
 * whose command line matches a hint qualify — a background lane's shell child (same spawn shape,
 * different command) survives an Esc aimed at the active turn. Windows has no groups: there each direct child counts, so pass hints.
 */
export function selectGovernedShellChildren(
  rows: readonly PsProcessRow[],
  opts: { readonly rootPid: number; readonly commandHints?: readonly string[]; readonly platform?: NodeJS.Platform }
): PsProcessRow[] {
  const hints = (opts.commandHints ?? []).filter((h) => h.length > 0), root = rows.find((row) => row.pid === opts.rootPid), matches = (opts.platform ?? process.platform) === "win32" ? windowsCommandMatchesHint : commandMatchesHint;
  return rows.filter(
    (row) =>
      row.ppid === opts.rootPid &&
      row.pgid === row.pid &&
      row.pid !== opts.rootPid && !beganBefore(row, root) &&
      (hints.length === 0 || hints.some((hint) => matches(row.command, hint)))
  );
}

/** All pids belonging to the given process groups (leaders included even when absent from the table). */
export function collectProcessGroupMembers(rows: readonly PsProcessRow[], leaders: readonly number[]): number[] {
  const leaderSet = new Set(leaders);
  const members = new Set<number>(leaders);
  for (const row of rows) {
    if (leaderSet.has(row.pgid)) {
      members.add(row.pid);
    }
  }
  return [...members];
}

/** All transitive descendants of the given roots in one pre-signal process-table snapshot. */
export function collectProcessDescendants(rows: readonly PsProcessRow[], roots: readonly number[]): number[] {
  const rootSet = new Set(roots.filter((pid) => Number.isInteger(pid) && pid > 0)), byPid = new Map(rows.map((row) => [row.pid, row]));
  const descendants = new Set<number>();
  let parents = [...rootSet];
  while (parents.length > 0) {
    const parentSet = new Set(parents);
    parents = [];
    for (const row of rows) {
      if (!parentSet.has(row.ppid) || rootSet.has(row.pid) || descendants.has(row.pid) || beganBefore(row, byPid.get(row.ppid))) {
        continue;
      }
      descendants.add(row.pid);
      parents.push(row.pid);
    }
  }
  return [...descendants];
}

function defaultKill(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

/**
 * SIGTERM the given process groups and their detached descendants, wait the grace period, then
 * SIGKILL any survivor. `descendantPids` is a pre-signal snapshot: it closes the POSIX gap where a
 * child calls `setsid` and escapes its parent's process group before Esc reaches the group.
 * `killedProcesses` counts every targeted pid alive when SIGTERM landed — every one is either dead
 * by the grace check or covered by the uncatchable SIGKILL, so the count is honest.
 */
export async function killProcessGroups(
  leaders: readonly number[],
  rows: readonly PsProcessRow[],
  io: KillTreeIo = {},
  descendantPids: readonly number[] = []
): Promise<KillTreeResult> {
  const kill = io.kill ?? defaultKill;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const graceMs = io.graceMs ?? DEFAULT_GRACE_MS;
  const uniqueLeaders = [...new Set(leaders)].filter((pid) => Number.isInteger(pid) && pid > 0);
  const alive = (pid: number): boolean => {
    try {
      kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Signal the whole group; fall back to the leader pid when the group is already gone. */
  const signalGroup = (leader: number, signal: NodeJS.Signals): void => {
    try {
      kill(-leader, signal);
    } catch {
      try {
        kill(leader, signal);
      } catch {
        // already exited — the aliveness accounting (not this send) decides the counts.
      }
    }
  };

  const memberOf = new Map<number, number[]>();
  const groupMembers = new Set<number>();
  for (const leader of uniqueLeaders) {
    const members = collectProcessGroupMembers(rows, [leader]);
    memberOf.set(leader, members);
    for (const pid of members) {
      groupMembers.add(pid);
    }
  }
  const detachedDescendants = [
    ...new Set(descendantPids.filter((pid) => Number.isInteger(pid) && pid > 0 && !groupMembers.has(pid)))
  ];
  const targetedPids = [...new Set([...groupMembers, ...detachedDescendants])];
  const aliveBefore = new Set<number>();
  for (const pid of targetedPids) {
    if (alive(pid)) {
      aliveBefore.add(pid);
    }
  }
  if (aliveBefore.size === 0) {
    return { targetedGroups: uniqueLeaders.length, killedProcesses: 0, escalatedGroups: 0 };
  }

  for (const leader of uniqueLeaders) {
    if (io.abortable?.has(leader) !== true) signalGroup(leader, "SIGTERM");
  }
  for (const pid of detachedDescendants) {
    if (aliveBefore.has(pid)) {
      try {
        kill(pid, "SIGTERM");
      } catch {
        // died as part of its parent's group — the aliveness accounting decides the count.
      }
    }
  }
  for (let left = graceMs; left > 0 && [...aliveBefore].some(alive); left -= GRACE_CHECK_MS) {
    await sleep(Math.min(left, GRACE_CHECK_MS));
  }

  const survivors = new Set([...aliveBefore].filter(alive));
  let escalatedGroups = 0;
  if (survivors.size > 0) {
    for (const [leader, members] of memberOf) {
      if (members.some((pid) => survivors.has(pid))) {
        escalatedGroups += 1;
        signalGroup(leader, "SIGKILL");
      }
    }
    for (const pid of survivors) {
      try {
        kill(pid, "SIGKILL");
      } catch {
        // died between the grace check and now — fine.
      }
    }
  }
  return { targetedGroups: uniqueLeaders.length, killedProcesses: aliveBefore.size, escalatedGroups };
}

/**
 * The interrupt-site entry point: discover the governed shell children matching the active turn's
 * in-flight command hints and kill their trees. No hints or no matches ⇒ a zero result with NO
 * signals sent (never guess at targets). With a table that is read at once, SIGTERM is sent before
 * this returns; with an async one, only after the read.
 */
export async function killGovernedShellTree(opts: {
  readonly rootPid: number;
  readonly commandHints: readonly string[];
  readonly io?: KillTreeIo;
}): Promise<KillTreeResult> {
  const io = opts.io ?? {};
  const hints = opts.commandHints.filter((h) => h.length > 0);
  if (hints.length === 0) {
    return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
  }
  const table = (io.listProcessTable ?? readProcessTableAsync)();
  const rows = table instanceof Promise ? await table : table;
  const isWindows = (io.platform ?? process.platform) === "win32", targets = selectGovernedShellChildren(rows, { rootPid: opts.rootPid, commandHints: hints, platform: isWindows ? "win32" : "linux" });
  if (targets.length === 0) {
    return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
  }
  const leaders = targets.map((target) => target.pid);
  const descendants = collectProcessDescendants(rows, leaders); if (isWindows) return killWindowsTrees(leaders, rows, io);
  return killProcessGroups(leaders, rows, io, descendants);
}

/** Convenience for the `/processes` snapshot: the live governed shell children (no hint filter). */
export function listGovernedShellChildren(opts: {
  readonly rootPid: number;
  readonly listProcessTable?: () => readonly PsProcessRow[];
}): PsProcessRow[] {
  const rows = opts.listProcessTable !== undefined ? [...opts.listProcessTable()] : readProcessTable();
  return selectGovernedShellChildren(rows, { rootPid: opts.rootPid });
}

/** Async counterpart used by the live process panel. */
export async function listGovernedShellChildrenAsync(opts: {
  readonly rootPid: number;
  readonly listProcessTable?: () => readonly PsProcessRow[] | Promise<readonly PsProcessRow[]>;
}): Promise<PsProcessRow[]> {
  const rows = opts.listProcessTable !== undefined
    ? [...await opts.listProcessTable()]
    : await readProcessTableAsync();
  return selectGovernedShellChildren(rows, { rootPid: opts.rootPid });
}

/**
 * Compose the interrupt salvage line with the kill-tree's REAL count:
 * `⊘ interrupted — killed 2 processes · kept 1 finished tool result · …`. Zero killed ⇒ unchanged.
 */
export function withKilledProcesses(salvageNote: string, killedProcesses: number): string {
  if (killedProcesses <= 0) {
    return salvageNote;
  }
  const segment = `killed ${killedProcesses} process${killedProcesses === 1 ? "" : "es"}`;
  const prefix = "⊘ interrupted — ";
  return salvageNote.startsWith(prefix)
    ? `${prefix}${segment} · ${salvageNote.slice(prefix.length)}`
    : `${salvageNote} · ${segment}`;
}

const ENDED_NAMES_SHOWN = 3;
/**
 * The line for what a stop ended after its sweep, by the names of the programs only: a whole command line can hold a secret.
 * `commands`: the command lines of what was ended, one for each program.
 */
export function formatEndedLeftBehind(commands: readonly string[]): string {
  const names = [...new Set(commands.map((command) =>
    /^[\w.@+-]+/u.exec(command.split(/\s/u, 1)[0]!.split("/").at(-1)!)?.[0] ?? "a program"))];
  const more = names.length - ENDED_NAMES_SHOWN;
  return `⊘ also ended: ${names.slice(0, ENDED_NAMES_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}. `
    + `The stopped command had started ${commands.length === 1 ? "it" : "them"} in the background.`;
}

/**
 * For a process that is about to exit: SIGKILL the servers it started in its own process group (MCP servers over
 * stdio), with everything they started, before it returns. A child that leads its own group is left alone: a
 * tool's command is ended by its turn, and a background update or telemetry flush outlives the process on purpose.
 * Windows has no groups that tell the two apart, so there it does nothing. */
export function killOwnGroupChildrenNow(
  rootPid: number = process.pid,
  io: Pick<KillTreeIo, "kill" | "platform"> & { readonly listProcessTable?: () => readonly PsProcessRow[] } = {},
): void {
  if ((io.platform ?? process.platform) === "win32") return; const rows = [...(io.listProcessTable ?? readProcessTable)()];
  const kill = io.kill ?? defaultKill;
  const group = rows.find((row) => row.pid === rootPid)?.pgid;
  const servers = rows.filter((row) => row.ppid === rootPid && row.pgid === group).map((row) => row.pid);
  for (const pid of [...collectProcessDescendants(rows, servers), ...servers]) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

// Windows. Declared last so the lines above keep their numbers. There are no process groups and no SIGTERM there: a console
// program is ended or it runs on. So the tree is found by parent and start, and ended by `taskkill /T /F`.

/** Whether `row` began before its supposed parent: then it had another one, whose number the parent got later. */
function beganBefore(row: PsProcessRow, parent: PsProcessRow | undefined): boolean {
  return (
    row.startedAt !== undefined &&
    parent?.startedAt !== undefined &&
    row.startedAt < parent.startedAt
  );
}

/**
 * Prints each process as `pid parent start command`, the command in Base64: a command line of several lines cannot pass for
 * another process then, and no code page changes its letters. Without any cmdlet: to find one, PowerShell may read every
 * installed module (windows-encryption.ts). `wmic` is not asked: new versions of Windows do not have it, and its output
 * does not say where a command line ends.
 */
export const WINDOWS_PROCESS_TABLE_SCRIPT = `$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
try {
$found = ([wmisearcher]'SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process').Get()
$text = [System.Text.StringBuilder]::new()
foreach ($one in $found) {
if ($one.ProcessId -eq $PID) { continue }
$line = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$one.CommandLine))
[void]$text.Append([string]$one.ProcessId + ' ' + [string]$one.ParentProcessId + ' ' + [string]$one.CreationDate + ' ' + $line + [char]10)
}
[Console]::Out.Write($text.ToString())
} catch { exit 3 }`;

/** The window host that Windows starts beside a console program and ends with it. It is nobody's command. */
const CONSOLE_HOST = /^(?:\\\?\?\\)?(?:[^"]*\\)?conhost\.exe(?:\s|$)/iu;

/** `yyyymmddHHMMSS.ffffff+mmm`, the last being the minutes that local time is ahead of UTC, in ms. */
function windowsStartTime(text: string): number | undefined {
  const match = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{3})\d*([+-]\d{1,3})$/u.exec(text);
  if (match === null) return undefined;
  const [year, month, day, hour, minute, second, ms, ahead] = match.slice(1).map(Number) as [
    number, number, number, number, number, number, number, number,
  ];
  return Date.UTC(year, month - 1, day, hour, minute, second, ms) - ahead * 60_000;
}

/** Parse what {@link WINDOWS_PROCESS_TABLE_SCRIPT} prints. Each process is its own group, as after a detached start elsewhere. */
export function parseWindowsProcessTable(text: string): PsProcessRow[] {
  const rows: PsProcessRow[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^(\d+) (\d+) (\S*) ([A-Za-z0-9+/=]*)$/u.exec(line);
    if (match === null) continue;
    const command = Buffer.from(match[4]!, "base64").toString("utf8").trim();
    if (CONSOLE_HOST.test(command)) continue;
    const pid = Number(match[1]);
    const startedAt = windowsStartTime(match[3]!);
    rows.push({ pid, pgid: pid, ppid: Number(match[2]), command, ...(startedAt === undefined ? {} : { startedAt }) });
  }
  return rows;
}

/** How the table is read on Windows, for tests on any system. */
export interface WindowsProcessTableSource {
  readonly systemDirectory: string | undefined;
  readonly read?: (file: string, args: readonly string[], timeoutMs: number) => string;
  readonly readAsync?: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;
}

/** The first look holds up an Esc, so it gets no longer than `ps`. Without it the abort still ends the command and all below it. */
const WINDOWS_TABLE_TIMEOUT_MS = 2_000;
/** Nobody waits for the look in the background, and the first PowerShell after a start of Windows is slow. */
const WINDOWS_TABLE_ASYNC_TIMEOUT_MS = 10_000;
const WINDOWS_TABLE_MAX_BYTES = 32 * 1024 * 1024;
const WINDOWS_TABLE_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_TABLE_SCRIPT];

const powershellIn = (system: string): string =>
  path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
/** For a program below System32: never the project folder, and nothing of Omega's environment. */
const besideWindows = (file: string) =>
  ({ cwd: path.win32.dirname(file), env: { SystemRoot: file.replace(/\\System32\\.*$/iu, "") }, windowsHide: true }) as const;

function readWindowsProcessTable(source?: WindowsProcessTableSource): PsProcessRow[] {
  const { systemDirectory, read = powershellNow } = source ?? { systemDirectory: windowsSystemDirectory() };
  if (systemDirectory === undefined) return [];
  try {
    return parseWindowsProcessTable(read(powershellIn(systemDirectory), WINDOWS_TABLE_ARGS, WINDOWS_TABLE_TIMEOUT_MS));
  } catch {
    return [];
  }
}

async function readWindowsProcessTableAsync(source?: WindowsProcessTableSource): Promise<PsProcessRow[]> {
  const { systemDirectory, readAsync = powershellLater } = source ?? { systemDirectory: windowsSystemDirectory() };
  if (systemDirectory === undefined) return [];
  try {
    return parseWindowsProcessTable(await readAsync(powershellIn(systemDirectory), WINDOWS_TABLE_ARGS, WINDOWS_TABLE_ASYNC_TIMEOUT_MS));
  } catch {
    return [];
  }
}

const powershellNow = (file: string, args: readonly string[], timeout: number): string =>
  execFileSync(file, [...args], {
    ...besideWindows(file), encoding: "latin1", timeout, maxBuffer: WINDOWS_TABLE_MAX_BYTES, stdio: ["ignore", "pipe", "ignore"],
  });

const powershellLater = (file: string, args: readonly string[], timeout: number): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { ...besideWindows(file), encoding: "latin1", timeout, maxBuffer: WINDOWS_TABLE_MAX_BYTES }, (error, stdout) => {
      if (error === null) resolve(stdout);
      else reject(error);
    });
  });

/**
 * A command line without what Windows needs around its words: the quotes, the backslashes that guard them, and how a `%` is
 * written for cmd (mcp-stdio-spawn.ts in core). A line and its hint are compared in this form only.
 */
function plainWindowsLine(text: string): string {
  return text.replaceAll("%%cd:~,%", "%").replace(/\\*"/gu, "").replace(/\s+/gu, " ").replace(/[\\ ]+$/u, "").trimStart();
}

/** {@link commandMatchesHint} for Windows, where a shell and a program stand with their full path, and `npm` runs in cmd.exe. */
function windowsCommandMatchesHint(childCommand: string, hint: string): boolean {
  const line = plainWindowsLine(childCommand);
  const wanted = plainWindowsLine(hint);
  if (wanted === "") return false;
  if (line === wanted || /^(?:.*?[\\/])?(?:bash|zsh)(?:\.exe)? -l?c (.*)$/iu.exec(line)?.[1] === wanted) return true;
  const program = wanted.split(" ", 1)[0]!;
  const rest = wanted.slice(program.length);
  if (line.endsWith(rest)) {
    const before = line.slice(0, line.length - rest.length).toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/u, "");
    if (/[\\/]/u.test(before) && before.split(/[\\/]/u).at(-1) === program.toLowerCase()) return true;
  }
  return wanted.length >= 8 && line.includes(wanted);
}

/** `taskkill /T /F` by its full path. It ends when taskkill does, or after two seconds: what is left then is looked for. */
function taskkillTree(pid: number): Promise<void> {
  const system = windowsSystemDirectory();
  if (system === undefined) return Promise.resolve();
  const file = path.win32.join(system, "taskkill.exe");
  return new Promise((resolve) => {
    execFile(file, ["/PID", String(pid), "/T", "/F"], { ...besideWindows(file), timeout: 2_000 }, () => resolve());
  });
}

/**
 * End the trees under `leaders` on Windows. `taskkill` comes first and takes what began after `rows` was read; it is asked
 * before this returns, because the abort that follows ends the shell, and with it the way to what the shell started. What
 * still runs after the grace is ended one by one, but only where a second look at the table shows the same start: Windows
 * gives a number away again within moments. A process that is not known to have ended is not counted.
 */
async function killWindowsTrees(leaders: readonly number[], rows: readonly PsProcessRow[], io: KillTreeIo): Promise<KillTreeResult> {
  const kill = io.kill ?? defaultKill;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const endTree = io.endWindowsTree ?? taskkillTree;
  const alive = (pid: number): boolean => {
    try {
      kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const trees = leaders.map((leader) => [leader, ...collectProcessDescendants(rows, [leader])]);
  const before = new Set(trees.flat().filter(alive));
  const result = { targetedGroups: leaders.length, killedProcesses: before.size, escalatedGroups: 0 };
  if (before.size === 0) return result;
  await Promise.all(leaders.map((leader) => endTree(leader).catch(() => undefined)));
  for (let left = io.graceMs ?? DEFAULT_GRACE_MS; left > 0 && [...before].some(alive); left -= GRACE_CHECK_MS) {
    await sleep(Math.min(left, GRACE_CHECK_MS));
  }
  const left = [...before].filter(alive);
  if (left.length === 0) return result;
  const startedAt = new Map(rows.map((row) => [row.pid, row.startedAt]));
  const now = new Map((await (io.listProcessTableAgain ?? readProcessTableAsync)()).map((row) => [row.pid, row.startedAt]));
  const same = left.filter((pid) => startedAt.get(pid) !== undefined && now.get(pid) === startedAt.get(pid));
  // Another start, or not in a table that was read: it has ended. Without a table or a start nobody knows.
  let unknown = left.filter((pid) => now.size === 0 || (now.has(pid) && (now.get(pid) === undefined || startedAt.get(pid) === undefined))).length;
  for (const pid of same) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      if (alive(pid)) unknown += 1;
    }
  }
  return {
    ...result,
    killedProcesses: before.size - unknown,
    escalatedGroups: trees.filter((tree) => tree.some((pid) => same.includes(pid))).length,
  };
}
import path from "node:path";
import { windowsSystemDirectory } from "./windows-access-rights.js";
