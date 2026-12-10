// `omega deploy --local-docker --release-command`: one concern. A one-off command runs in the new revision's image after the image
// is built and before any candidate container starts, as a release step does on Fly.io (release_command) or Render
// (preDeployCommand): with the deploy's settings by value and its secrets by name (their values reach docker's own environment,
// never an argument), the deployment network when it exists, the revision's memory and CPU limits, and no data volume or published
// port. Each output line streams into the deploy's progress as it arrives (masked, as `| <line>`, at most 500 a run). Exit 0 lets
// the deploy continue; a non-zero exit or a timeout stops it before anything else starts or stops. A later deploy, env set and env
// unset repeat the recorded command; a scale (only limits change) and a rollback (a recorded image) do not.
import type { DockerRunner } from "./docker-runner.js";
import { PROJECT_DIR_IN_IMAGE } from "./dockerfile.js";
import { maskRevisionOutput, readLastReleaseRunOf, recordBuildLog, releaseCommandSha256 } from "./local-docker-buildlog.js";
import { DEPLOY_ENVIRONMENT_ENV, LocalDeployError, recordRelease, type LocalDeploymentEnvironment, type LocalRecordRelease } from "./local-record.js";

/** How long a release command may run when no timeout is given, in seconds. */
export const RELEASE_TIMEOUT_DEFAULT_S = 300;
const TAIL_LINES = 20;
/** How many output lines a run streams into the deploy's progress; the release log keeps them all. */
export const RELEASE_STREAM_LINES = 500;
/** How long a shown release run may go without an output line before a progress line says it is still running, in seconds. */
export const RELEASE_HEARTBEAT_S = 10;

/** What is wrong with a release command and its timeout, if anything; checked before any Docker call. */
export function releaseOptionsProblem(command: unknown, timeoutS: unknown): string | undefined {
  if (command !== undefined && command !== null && (typeof command !== "string" || command.trim() === "")) return "--release-command needs a command to run.";
  if (typeof command === "string" && command.length > 4096) return "--release-command is longer than 4096 characters.";
  if (timeoutS !== undefined && (typeof timeoutS !== "number" || !Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 3600)) {
    return "--release-timeout must be a whole number of seconds from 1 to 3600.";
  }
  // A timeout alone (no command at all) reruns the recorded command with that limit: the record decides (releaseTimeoutAloneProblem).
  if (timeoutS !== undefined && command === null) return "--release-timeout needs --release-command.";
  return undefined;
}

/** The refusal for a `--release-timeout` given with no command when the record holds none to run with it; undefined otherwise. */
export function releaseTimeoutAloneProblem(options: object, record: unknown): string | undefined {
  const alone = !Object.hasOwn(options, "releaseCommand") && Object.hasOwn(options, "releaseTimeoutS") && (options as { readonly releaseTimeoutS?: unknown }).releaseTimeoutS !== undefined;
  return alone && recordRelease(record) === undefined ? "--release-timeout needs --release-command; no release command is recorded." : undefined;
}

/** The release command and timeout a deploy asked for, read as own data; undefined when it asked for none. */
export function releaseOf(options: object): { readonly command: string; readonly timeoutS: number } | undefined {
  const command = Object.hasOwn(options, "releaseCommand") ? (options as { readonly releaseCommand?: unknown }).releaseCommand : undefined;
  if (typeof command !== "string") return undefined;
  const timeoutS = Object.hasOwn(options, "releaseTimeoutS") ? (options as { readonly releaseTimeoutS?: unknown }).releaseTimeoutS : undefined;
  return { command, timeoutS: typeof timeoutS === "number" ? timeoutS : RELEASE_TIMEOUT_DEFAULT_S };
}

/**
 * The release command a deploy leaves recorded: the flag's (given now), none after `releaseCommand: null` (--no-release-command), else
 * the record's, which is then `repeated`. A `releaseTimeoutS` with no command repeats the record's command with that limit recorded
 * (`limitOnly`). A rollback leaves the record's and runs nothing (the caller does not run it).
 */
export function nextRelease(options: object, record: unknown): { readonly kept: LocalRecordRelease | undefined; readonly repeated: boolean; readonly limitOnly?: true; readonly cleared?: LocalRecordRelease } {
  if (Object.hasOwn(options, "releaseCommand") && (options as { readonly releaseCommand?: unknown }).releaseCommand === null) {
    const cleared = recordRelease(record);
    return { kept: undefined, repeated: false, ...(cleared === undefined ? {} : { cleared }) };
  }
  const given = releaseOf(options);
  if (given !== undefined) return { kept: { ...given, recordedAt: new Date().toISOString() }, repeated: false };
  const kept = recordRelease(record), limit = Object.hasOwn(options, "releaseTimeoutS") ? (options as { readonly releaseTimeoutS?: unknown }).releaseTimeoutS : undefined;
  if (kept !== undefined && typeof limit === "number") return { kept: { ...kept, timeoutS: limit, recordedAt: new Date().toISOString() }, repeated: true, limitOnly: true };
  return { kept, repeated: kept !== undefined };
}

export interface ReleasePlan {
  readonly command: string;
  readonly timeoutS: number;
  /** `<prefix>-<name>-r<revision>-release`. */
  readonly container: string;
  readonly image: string;
  /** The deployment network, joined only when it exists. */
  readonly network: string;
  readonly revision: number;
  /** The revision that keeps serving when the command fails; null when none serves. */
  readonly live: number | null;
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly memory: string | undefined;
  readonly cpus: number | undefined;
  readonly log: (line: string) => void;
  /** Whether the deploy's progress is shown (a caller gave a log; --json gives none): each output line then streams into it as it arrives. */
  readonly stream?: boolean;
  /** When the command was recorded, for a run repeated from the record. */
  readonly recordedAt?: string;
  /** A --release-timeout given alone: the recorded command runs with the new limit, and its one progress line says so. */
  readonly limitOnly?: true;
  /** Why a recorded command runs again, when an env set or env unset repeats it: its one progress line says so. */
  readonly because?: "environment";
  /** The deployment whose record directory keeps the run's output, exit code, revision and time (release-r<n>.log). */
  readonly keep: { readonly root: string; readonly name: string };
  readonly deploymentEnvironment?: LocalDeploymentEnvironment;
  /** For a command given with this deploy (not repeated from the record): the recorded command a failure leaves unchanged, or null for none. */
  readonly recorded?: string | null;
}

/** C0, DEL, C1, zero-width (U+200B-U+200F) and bidi (U+202A-U+202E, U+2066-U+2069) characters a shown release command escapes. */
const RELEASE_COMMAND_DISPLAY_ESCAPE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu;

/**
 * A release command as a line shows it (the record is project data, so a cloned repository may carry a planted one): each C0, DEL and C1
 * control character, and each zero-width or bidi formatting character (U+200B-U+200F, U+202A-U+202E, U+2066-U+2069), shown as \uXXXX,
 * so a recorded newline, ESC or C1 CSI cannot split, restyle or drive the terminal and a planted RLO, isolate or zero-width character
 * cannot reorder or hide what the line shows; masked as the
 * command's own output is (maskRevisionOutput: the deploy's `secretValues` literally, then every known secret shape), once before the
 * escape (a value holding a control character still matches) and once after it; THEN cut to its first 60 characters with an ellipsis.
 * The mask comes before the cut because a cut can split a secret so that neither half matches any more, and the cut falls between whole
 * escapes, so a line never ends in half of one. Every line that names a recorded command uses this.
 */
export function escapeReleaseCommandForDisplay(command: string, secretValues: readonly string[] = []): string {
  const escaped = maskRevisionOutput(command, secretValues).replace(RELEASE_COMMAND_DISPLAY_ESCAPE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const pieces = maskRevisionOutput(escaped, secretValues).match(/\\u[0-9a-f]{4}|[\s\S]/gu) ?? [];
  let cut = "";
  for (const piece of pieces) { if (cut.length + piece.length > 60) return `${cut}…`; cut += piece; }
  return cut;
}

/** escapeReleaseCommandForDisplay, under the name the CLI and the earlier lines import. */
export function shortReleaseCommand(command: string, secretValues: readonly string[] = []): string {
  return escapeReleaseCommandForDisplay(command, secretValues);
}

/**
 * A recorded release command that would run again (a plain deploy, env set, env unset, --release-timeout alone) while the live revision
 * is not proven this machine's own for it (recordedReleaseProvenHere): refused before anything starts or stops. The record lives in the
 * project, so a cloned repository can carry one that sends the deploy's secrets elsewhere. The CLI exits 2.
 */
export class ReleaseCommandUnproven extends LocalDeployError {
  constructor(command: string, secretValues: readonly string[], env: boolean | "scale" | "rollback" | "rotate-token") {
    super(`The recorded release command (${escapeReleaseCommandForDisplay(command, secretValues)}) is not proven written on this machine for the live revision (the record may come from a cloned repository or have been edited), so it is not ` +
      (typeof env === "string" ? `signed into the revision a ${env} would write: the ${env} is refused. ` : "run. ") +
      // Never --skip-release-command: on an edited record that would carry the unproven command onto the new revision.
      (env === false ? "Pass --release-command '<command>' to run a command you chose, or --no-release-command to clear it."
        : "Deploy with --no-release-command to clear it (the new revision is signed without it), or with --release-command '<command>' to run a command you chose."));
    this.name = "ReleaseCommandUnproven";
  }
}

/**
 * The progress line of an env set or unset given --skip-release-command while a command is recorded, with the revision of the last kept
 * run of that command (readLastReleaseRunOf) when one is known; none is guessed.
 */
export function skippedReleaseLine(root: string, name: string, command: string): string {
  let last: number | undefined;
  try { last = readLastReleaseRunOf({ projectRoot: root, name, command })?.revision; } catch { last = undefined; }
  if (last !== undefined && !Number.isSafeInteger(last)) last = undefined;
  return `Release command: skipped (--skip-release-command${last === undefined ? "" : `; last run r${last}`})`;
}

/** A release command that exited non-zero or ran past its timeout: the deploy stopped before any container started or stopped. */
export class ReleaseCommandFailed extends LocalDeployError {
  constructor(message: string, readonly release: {
    readonly name: string; readonly revision: number; readonly image: string; readonly exitCode: number | null; readonly timeoutS: number;
    /** The command that ran (given with the deploy or repeated from the record), for the retry line; callers print its first 60 characters at most. */
    readonly command?: string;
    /** The command's last 20 output lines, secret values masked. */
    readonly output: readonly string[];
    /** How long it ran, in seconds. */
    readonly seconds?: number;
    /** For a command given with this deploy: the recorded command it left unchanged, or null when none is recorded. Absent for a repeated one. */
    readonly recorded?: string | null;
    /** Set when its output already streamed into the deploy's progress, so the failure need not print it again. */
    readonly streamed?: true;
  }) { super(message); this.name = "ReleaseCommandFailed"; }
  /** What the failed revision records: `release command exit <n>` or `release command timed out`. */
  get reason(): string { return `release command ${this.release.exitCode === null ? "timed out" : `exit ${this.release.exitCode}`}`; }
}

function releaseLogHint(plan: ReleasePlan): string {
  const command = "omega deploy logs --local-docker";
  const selected = plan.deploymentEnvironment;
  if (selected === undefined) return `more in ${command} --name ${plan.keep.name} --release`;
  const selector = `--name ${selected.environmentOf} --env-name ${selected.environment} --release`;
  const root = plan.keep.root;
  if (root === process.cwd()) return `more in ${command} ${selector}`;
  if (root.search(RELEASE_COMMAND_DISPLAY_ESCAPE) >= 0) return `from the project directory, run ${command} ${selector}`;
  const project = /^[A-Za-z0-9_@%+=:,./-]+$/u.test(root) ? root : `'${root.replace(/'/gu, "'\\''")}'`;
  return `more in ${command} --project ${project} ${selector}`;
}

/**
 * Runs the release command to completion as `sh -c 'exec 2>&1; <cmd>'`, so its output keeps the order it was written in; keeps that
 * output with the exit code, revision, time and the command's sha-256 as release-r<n>.log beside the build logs, and, when the progress is
 * shown, streams each masked line into it as `| <line>` while it runs (the first 500, then one line naming where the rest is kept). Resolves to how long it ran; throws a
 * ReleaseCommandFailed, with its last output lines, when it fails or times out.
 */
export async function runReleaseCommand(docker: DockerRunner, plan: ReleasePlan): Promise<{ readonly seconds: number; readonly exitCode: 0 }> {
  const network = (await docker(["network", "inspect", "--format", "{{.Id}}", plan.network])).code === 0 ? plan.network : undefined;
  const environment = plan.deploymentEnvironment?.environment;
  const args = ["run", "--rm", "--name", plan.container,
    ...(plan.memory === undefined ? [] : ["--memory", plan.memory]), ...(plan.cpus === undefined ? [] : ["--cpus", String(plan.cpus)]),
    ...(network === undefined ? [] : ["--network", network]),
    ...Object.entries(plan.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...Object.keys(plan.secrets).flatMap((key) => ["--env", key]),
    ...(environment === undefined ? [] : ["--env", `${DEPLOY_ENVIRONMENT_ENV}=${environment}`]),
    // The project's own directory, not the image's WORKDIR (the data directory): a path such as scripts/migrate.mjs is the project's.
    "--workdir", PROJECT_DIR_IN_IMAGE,
    "--entrypoint", "sh", plan.image, "-c", `exec 2>&1; ${plan.command}`];
  // The command may print a secret it was given, or one it holds on its own: each line is masked before it is kept or shown, as a
  // failed revision's output is (the deploy's own values from 4 characters, longest first, then every known secret shape). The
  // progress gets that same masked line, never the raw one.
  const values = Object.values(plan.secrets);
  const mask = (line: string) => maskRevisionOutput(line, values);
  const tail: string[] = [], kept = recordBuildLog(plan.keep.root, plan.keep.name, plan.revision, `release-r${plan.revision}.log`);
  let timedOut = false, streamed = 0;
  // One line says the command runs: an env set or unset says it re-runs the recorded command, any other run its image and limit. A run
  // from the record names the command it reuses (masked, then cut), which the user did not type this time; a given one was just typed.
  if (plan.because === "environment") plan.log(`This re-runs the release command: ${escapeReleaseCommandForDisplay(plan.command, values)}`);
  else if (plan.limitOnly === true) plan.log(`Reusing the recorded release command (${escapeReleaseCommandForDisplay(plan.command, values)}) with a new limit of ${plan.timeoutS} s; running it in revision ${plan.revision}'s image`);
  else if (plan.recordedAt !== undefined) plan.log(`Running the recorded release command (${escapeReleaseCommandForDisplay(plan.command, values)}, recorded ${plan.recordedAt.slice(0, 10)}) in revision ${plan.revision}'s image (up to ${plan.timeoutS} s)`);
  else plan.log(`Running the release command in revision ${plan.revision}'s image (up to ${plan.timeoutS} s)`);
  const started = Date.now();
  // A run that prints nothing shows no progress, so a shown run says it is still running after each RELEASE_HEARTBEAT_S without an
  // output line, with its time so far and its limit; each line it prints starts that wait again. --json shows no progress, so no line.
  let heartbeat: ReturnType<typeof setTimeout> | undefined, settled = false;
  const quiet = () => {
    if (plan.stream !== true || settled) return;
    if (heartbeat !== undefined) clearTimeout(heartbeat);
    heartbeat = setTimeout(() => {
      plan.log(`Still running the release command for revision ${plan.revision} (${Math.round((Date.now() - started) / 1000)} s so far, limit ${plan.timeoutS} s)`);
      quiet();
    }, RELEASE_HEARTBEAT_S * 1000);
  };
  const stopHeartbeat = () => { settled = true; if (heartbeat !== undefined) clearTimeout(heartbeat); };
  const timer = setTimeout(() => {
    timedOut = true;
    stopHeartbeat();
    void docker(["kill", plan.container]).catch(() => undefined);
  }, plan.timeoutS * 1000);
  quiet();
  let code: number;
  try {
    // Its output streams into the deploy's progress as it arrives, as on Fly.io and Render, so the user sees a migration's progress
    // where they already are; the log keeps every line, and a failure that streamed it does not print it again.
    ({ code } = await docker(args, { env: { ...plan.secrets }, onLine: (line) => {
      const shown = mask(line);
      quiet();
      tail.push(shown); kept.line(shown);
      if (tail.length > TAIL_LINES) tail.shift();
      if (plan.stream !== true) return;
      if (streamed < RELEASE_STREAM_LINES) plan.log(`| ${shown}`);
      else if (streamed === RELEASE_STREAM_LINES) plan.log(mask(`| … (${releaseLogHint(plan)})`));
      streamed += 1;
    } }));
  } finally { clearTimeout(timer); stopHeartbeat(); }
  const seconds = Math.round((Date.now() - started) / 100) / 10, exitCode = timedOut ? null : code;
  kept.line(JSON.stringify({ release: { revision: plan.revision, exitCode, timedOut, at: new Date().toISOString(), seconds, timeoutS: plan.timeoutS,
    commandSha256: releaseCommandSha256(plan.command) } }));
  kept.finish();
  if (exitCode === 0) { plan.log(`The release command finished in ${seconds} s (exit 0)`); return { seconds, exitCode }; }
  const serving = plan.live === null ? "no earlier revision was serving" : `revision ${plan.live} keeps serving`;
  // One line: a timeout's limit or an exit's code, and that it printed nothing when it did not (a run that printed is shown below it by
  // the caller); `deploy logs --release` says the same for the same run.
  const silent = tail.length === 0;
  throw new ReleaseCommandFailed(`Release command ${timedOut ? `timed out after ${plan.timeoutS} s${silent ? " (it printed nothing)" : ""}` : `failed (exit ${code}${silent ? ", it printed nothing" : ""})`} for revision ${plan.revision}; ${serving}.`,
    { name: plan.keep.name, revision: plan.revision, image: plan.image, exitCode, timeoutS: plan.timeoutS, command: plan.command, output: tail, seconds,
      ...(plan.recorded === undefined ? {} : { recorded: plan.recorded }), ...(streamed > 0 ? { streamed: true as const } : {}) });
}
