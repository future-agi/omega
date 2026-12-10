// `omega deploy --local-docker --release-command <cmd> [--release-timeout <seconds>] | --no-release-command`,
// `omega deploy env set|unset --local-docker --skip-release-command` and `omega deploy logs --local-docker --release`: one concern, the
// release command's flags and lines. DEPLOY_FLAGS spreads the rows in
// while that module loads (rows only, no reads); the values are own data on the parsed arguments, checked once the action and target
// are known, and handed to the local deployer, which records the command and runs it (local-docker-release.ts).
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { DEFAULT_RESOURCE_PREFIX, envSetSettingsMalformedMessage, LocalEnvSetSettingsMalformed, maskRevisionOutput, ReleaseCommandFailed, readLocalReleaseLog, readLocalRecord, recordRelease, escapeReleaseCommandForDisplay, type LocalDeployment, type LocalReleaseLog } from "@omega/agent-server";
import type { DroppedSecrets } from "./deploy-local-dropped-secrets.js";
import { mayBePrinted } from "./deploy-local-record-proof.js";
import { ownField } from "./own-fields.js";

interface ReleaseDraft { readonly action: string; readonly target?: string | undefined; readonly envAction?: string | undefined }

interface ReleaseFlag {
  readonly names: readonly string[];
  readonly value?: string;
  readonly help: string;
  apply(draft: ReleaseDraft, value: string): void;
}

/**
 * A printed template's placeholder, never a command to run: a <words with spaces> token ('<fixed command>', '<the same command>'),
 * or a lone <word> as the whole command. Tight redirects ('sort <in >out', 'psql <<EOF >f') and literal tags ('<html>') are not.
 */
const UNFILLED_PLACEHOLDER = /(?<=^\s*)<[A-Za-z][\w.-]*>(?=\s*$)|<[A-Za-z][\w.-]*(?: [\w.-]+)+>/u;

/** A refused release flag: a usage error, so the command exits 2 like the other usage refusals. */
export class DeployReleaseUsageError extends Error {}

function set(draft: ReleaseDraft, key: string, value: unknown): void {
  Object.defineProperty(draft, key, { value, enumerable: true, writable: true, configurable: true });
}

function releaseSeconds(value: string): number {
  const number = /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < 1 || number > 3600) throw new DeployReleaseUsageError(`--release-timeout must be a whole number of seconds from 1 to 3600, got ${JSON.stringify(value)}`);
  return number;
}

export function releaseFlags(): ReleaseFlag[] {
  return [
    // Short enough to render in three lines at the help's line limit; the full detail is in docs/public-docs/reference/cli/deploy.md.
    { names: ["--release-command"], value: "<cmd>", help: "--local-docker: runs <cmd> with sh -c in the new image before it takes traffic. It is recorded and reused. A failure keeps the live revision. " +
      "It reruns on every later deploy, env set and env unset. It is skipped on scale and rollback. Pass secrets with --secret NAME; keep secrets out of the command text (it is recorded). " +
      "Example: omega deploy --local-docker --release-command 'npm run migrate'",
      apply: (d, v) => { set(d, "releaseCommand", v); } },
    { names: ["--release-timeout"], value: "<seconds>", help: "--local-docker: the release command's limit, how long --release-command may run before it is stopped and the deploy fails (1 to 3600; default 300); not the /health wait, which is --timeout; given alone, it reruns the recorded command with that limit",
      apply: (d, v) => { set(d, "releaseTimeoutSeconds", releaseSeconds(v)); } },
    { names: ["--no-release-command"], help: "--local-docker: clears the recorded release command; this deploy and later ones run none",
      apply: (d) => { set(d, "clearReleaseCommand", true); } },
    { names: ["--skip-release-command"], help: "env set, env unset --local-docker: this change does not run the recorded release command (the record keeps it)",
      apply: (d) => { set(d, "skipReleaseCommand", true); } },
    { names: ["--release"], help: "logs --local-docker: the last release command run (failed or not) with its exit code; --revision <n> picks the run of revision n",
      apply: (d) => { set(d, "releaseLog", true); } }
  ];
}

/**
 * Refuses the flags outside their command, a cleared command with a new one, a timeout when no command is recorded (read through
 * `recorded`; with one, the timeout alone reruns it), and an empty command.
 */
export function checkReleaseArgs(draft: ReleaseDraft, action: string, recorded: () => string | undefined = () => undefined): void {
  const command = ownField(draft, "releaseCommand"), timeout = ownField(draft, "releaseTimeoutSeconds"), clear = ownField(draft, "clearReleaseCommand") === true;
  if (ownField(draft, "releaseLog") === true) {
    if (action !== "logs" || draft.target !== "local-docker") throw new DeployReleaseUsageError("--release is for omega deploy logs --local-docker.");
    if (ownField(draft, "logSource") === "build") throw new DeployReleaseUsageError("--release prints a kept release command run (--revision <n> picks one); it does not take --build.");
  }
  if (ownField(draft, "skipReleaseCommand") === true && (action !== "env" || draft.target !== "local-docker" || !["set", "unset"].includes(String(ownField(draft, "envAction"))))) {
    throw new DeployReleaseUsageError("--skip-release-command is for omega deploy env set and env unset --local-docker; remove it here.");
  }
  if (command === undefined && timeout === undefined && !clear) return;
  if (action !== "deploy" || draft.target === "control-plane") {
    throw new DeployReleaseUsageError(`${clear ? "--no-release-command" : command === undefined ? "--release-timeout" : "--release-command"} is for omega deploy --local-docker; remove it here.`);
  }
  if (clear && (command !== undefined || timeout !== undefined)) {
    throw new DeployReleaseUsageError(`--no-release-command clears the recorded release command; do not pass ${command === undefined ? "--release-timeout" : "--release-command"} with it.`);
  }
  if (typeof command === "string" && command.trim() === "") throw new DeployReleaseUsageError("--release-command needs a command to run.");
  // A pasted template ('<fixed command>') would run as shell in a container holding the deploy's secrets: refused before anything is built.
  const placeholder = typeof command === "string" ? UNFILLED_PLACEHOLDER.exec(command)?.[0] : undefined;
  if (placeholder !== undefined) {
    throw new DeployReleaseUsageError(`--release-command contains ${placeholder}, an unfilled placeholder; put the real command in its place.`);
  }
  // A limit alone reruns the recorded command with it; with none recorded there is nothing to run.
  if (command === undefined && !clear && recorded() === undefined) throw new DeployReleaseUsageError("--release-timeout needs --release-command; no release command is recorded.");
}

/** The deployer options for the flags: nothing when they were not given; `releaseCommand: null` clears the recorded one. */
export function releaseOptions(parsed: object): { readonly releaseCommand?: string | null; readonly releaseTimeoutS?: number } {
  if (ownField(parsed, "clearReleaseCommand") === true) return { releaseCommand: null };
  const command = ownField(parsed, "releaseCommand"), timeout = ownField(parsed, "releaseTimeoutSeconds");
  if (typeof command !== "string") return typeof timeout === "number" ? { releaseTimeoutS: timeout } : {};
  return { releaseCommand: command, ...(typeof timeout === "number" ? { releaseTimeoutS: timeout } : {}) };
}

/**
 * After a release command's failure line: its output once (or, when it already streamed into the progress, where it is), then what to
 * do next: the command that retries it (`env` adds the way to make an env set or unset without the release command). A run that printed
 * nothing points at no logs for output. The retry carries no --yes: a deploy that would drop a recorded secret asks again (or, without a
 * terminal, refuses), so the secrets this deploy left out (`dropped`) are passed in the retry with --secret (the ones not set in this
 * shell named for export first), and a second full command deploys without them, with --yes; withheld names are not printed. A timeout
 * warns that a migration may be partly applied, names the release log, and proposes a longer limit as a starting point, unless the
 * deployment's previous kept run (`previousRun`) of the same command timed out too.
 */
export function releaseFailureLines(error: unknown, options: { readonly env?: boolean; readonly secrets?: readonly string[]; readonly scope?: RetryScope;
  /** The invocation's redactor: the deploy's own secret values it holds are masked in the recorded command before it is cut or printed. */
  readonly output?: { text(value: string): string };
  /** The live revision's recorded secrets this deploy left out (droppedSecretsOf), confirmed by --yes or at the terminal: the retry keeps them. */
  readonly dropped?: DroppedSecrets | undefined;
  /** The deployment's kept release run before this failed one (previousReleaseRun), or undefined when none is known. */
  readonly previousRun?: LocalReleaseLog | undefined;
  /** The invocation's environment: a left-out secret already set in it is told as set, not given an export to fill in. */
  readonly processEnv?: NodeJS.ProcessEnv | undefined } = {}): string[] {
  if (!(error instanceof ReleaseCommandFailed)) return [];
  const { name, exitCode, timeoutS, output } = error.release;
  const command = Object.hasOwn(error.release, "command") ? error.release.command : undefined;
  // A timeout with no output is told by the failure line itself ("timed out after S s (it printed nothing)"), so nothing repeats it here.
  const streamed = Object.hasOwn(error.release, "streamed") && error.release.streamed === true && output.length > 0;
  // A repeated command (no `recorded` field) is retried by its limit alone when it is too long to print whole.
  // A release command is masked as the release's own output is (the deploy's values, then every known secret shape) BEFORE it is cut to
  // 60 characters or judged to fit one: a cut can split a secret so that neither half matches any more.
  const redactor = ownField(options, "output"), mask = (text: string) => maskRevisionOutput(redactor === undefined ? text : redactor.text(text), []);
  const scope = ownField(options, "scope") ?? {};
  const logs = scope.envName === undefined ? `omega deploy logs --local-docker --name ${name} --release`
    : `omega deploy logs --local-docker${scopeWords(scope).project} ${releaseNameFlags(name, scope)} --release`;
  const step = secretStep(ownField(options, "dropped"), ownField(options, "processEnv") ?? {}, exitCode !== null);
  // A retry omitting recorded secrets can confirm that omission, but a reset must show its preview again.
  const retry = (seconds: number | undefined, fixing: boolean, keep = true) => `${retryCommand(name, command, !Object.hasOwn(error.release, "recorded"), seconds, fixing,
    [...(ownField(options, "secrets") ?? []), ...(keep ? step.names : [])], scope, mask)}${keep || ownField(scope, "resetSettings") === true ? "" : " --yes"}`;
  const given = ownField(scope, "releaseTimeout");
  // A fixed command given without --release-timeout runs at the default limit, not the one the failed run had: say so when they differ.
  const limitNote = given === undefined && timeoutS !== RELEASE_TIMEOUT_DEFAULT_S
    ? [`The corrected command gets the default ${RELEASE_TIMEOUT_DEFAULT_S} s limit; add --release-timeout ${timeoutS} to keep ${timeoutS} s.`] : [];
  // The recorded command this failure left in place, when the deploy gave another one: deploying without --release-command runs it.
  const recorded = Object.hasOwn(error.release, "recorded") && typeof error.release.recorded === "string" && error.release.recorded !== command
    ? { shown: escapeReleaseCommandForDisplay(mask(error.release.recorded)), retry: retryBase(name, [...(ownField(options, "secrets") ?? []), ...step.names], scope) } : undefined;
  const action = exitCode !== null ? [...fixLines(retry(given, true), retry(given, true, false), step, recorded), ...limitNote]
    : timeoutLines(error.release, retry, step, ownField(options, "previousRun"), logs);
  // Round 11 (S6, S8): the cause, then the choices. The recorded command and the failed image's fate are not told here (status and
  // revisions show them). A timeout's own lines name the release log, so its output lines do not name it again.
  const timedOut = exitCode === null;
  return [...(streamed ? timedOut ? [] : [`Its output is above; ${logs} keeps it.`]
    : output.length === 0 ? [] : ["Release command output (last 20 lines):", ...output.map((line) => `  ${line}`), ...(timedOut ? [] : [`All of it: ${logs}`])]),
    ...action,
    ...(options.env === true ? ["Or make this change without it: repeat it with --skip-release-command."] : [])];
}

const RELEASE_TIMEOUT_MAX_S = 3600;
/** The limit a --release-command given without --release-timeout runs with (agent-server's RELEASE_TIMEOUT_DEFAULT_S). */
const RELEASE_TIMEOUT_DEFAULT_S = 300;

/** What a retry must do about the recorded secrets the failed deploy left out: the printable names it keeps, and the lines around it. */
interface SecretStep {
  readonly names: readonly string[];
  /** Before the retry: `To keep NAME (left out of this deploy), export it in this shell first.` naming the names still to export (empty
   * when no name is printed, or when every one is already set in this shell). No placeholder value is printed. */
  readonly head: string;
  /** After the retry, for names that are withheld: the note (a printed name gets the full command without it instead). */
  readonly after: readonly string[];
}

/** The secret step of a retry, from the deploy's own DroppedSecrets: names only when not withheld, and only those keepSecretsFlags prints. */
function secretStep(dropped: DroppedSecrets | undefined, env: NodeJS.ProcessEnv, placeholder = false): SecretStep {
  if (dropped === undefined) return { names: [], head: "", after: [] };
  if (dropped.withheld === true) {
    // An exit failure's retry is refused while it holds its placeholder, so it is not run as printed.
    return { names: [], head: "", after: [`${placeholder ? `With the corrected command in place of ${PLACEHOLDER}, the retry asks first` : "Run as printed, the retry asks first"} (without a terminal it refuses): revision ${dropped.revision} records secrets whose names are withheld ` +
      "(the record is not proven to be this machine's). Add --secret NAME for each one to keep (export it first), or --yes to deploy without them."] };
  }
  const names = [...new Set(dropped.names)].filter((key) => mayBePrinted(key)).sort();
  if (names.length === 0) return { names: [], head: "", after: [] };
  const words = (keys: readonly string[]) => keys.length === 1 ? keys[0]! : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)!}`;
  const isSet = (key: string) => typeof ownField(env, key) === "string" && ownField(env, key) !== "";
  // The lead-in names only the secrets still to export; when every one is already set in this shell there is none (round 11, S6: no
  // aside for a name already set, no export line with a placeholder value).
  const toExport = names.filter((key) => !isSet(key));
  return { names, head: toExport.length === 0 ? "" : `To keep ${words(toExport)} (left out of this deploy), export ${toExport.length === 1 ? "it" : "them"} in this shell first.`, after: [] };
}

/** After the retry: the full command that deploys without the left-out secrets again (`without`), or the withheld note. */
function withoutLines(step: SecretStep, without: string, lead: string): string[] {
  if (step.names.length === 0) return [...step.after];
  const list = step.names.length === 1 ? step.names[0]! : `${step.names.slice(0, -1).join(", ")} and ${step.names.at(-1)!}`;
  return [`To deploy without ${list} again instead${lead}`, `  ${without}`];
}

/**
 * An exit failure's next step: fix the command, then the secret step when the deploy left recorded secrets out, then the edit
 * instruction and the retry on the line under it (round 9, S6: the instruction comes before the command it is about).
 */
function fixLines(retry: string, without: string, step: SecretStep, recorded?: { readonly shown: string; readonly retry: string }): string[] {
  // Round 12 (S6): the retry holds a placeholder, not the command that failed, so pasting it unedited cannot run that command again (the
  // placeholder is refused before anything is built). When a recorded command was left in place, one more line deploys with it.
  const after = withoutLines(step, without, `, put the corrected command in place of ${PLACEHOLDER} in this line:`);
  const keep = recorded === undefined ? [] : [`To deploy with the recorded release command (${recorded.shown}) instead:`, `  ${recorded.retry}`];
  if (step.head === "") return [`Fix the command, then deploy again. ${EDIT_LINE}`, `  ${retry}`, ...keep, ...after];
  return [`Fix the command, then deploy again. ${step.head}`, EDIT_LINE, `  ${retry}`, ...keep, ...after];
}

/** What an exit failure's retry holds where the release command goes: refused as it is (UNFILLED_PLACEHOLDER), so it must be replaced. */
const PLACEHOLDER = "<corrected command>";

/** Before an exit failure's retry: the placeholder is replaced with the corrected command; pasted as printed, the line is refused. */
const EDIT_LINE = `Put the corrected command in place of ${PLACEHOLDER} in this line (as printed, it is refused):`;

/**
 * A timeout's next steps: it was killed at its limit, then a retry with a longer limit, the most there is at 3600 s, or, when the
 * deployment's previous kept run of the same command timed out too, no raised limit: check the command first.
 */
function timeoutLines(release: ReleaseCommandFailed["release"], retry: (seconds: number, fixing: boolean, keep?: boolean) => string, step: SecretStep,
  previous: LocalReleaseLog | undefined, logs: string): string[] {
  const { timeoutS } = release;
  // Round 11 (S8): the failure line names the limit once; then the partial-migration warning in one line, the release log, and the retry
  // (round 9, S8: in that order, first).
  const killed = ["Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again."];
  const seeLogs = [`See what it did before it was stopped: ${logs}`];
  const before = (line: string, seconds: number) => [...(step.head === "" ? [] : [step.head]), line, ...withoutLines(step, retry(seconds, false, false), ":")];
  if (timeoutS >= RELEASE_TIMEOUT_MAX_S) {
    return [...killed, ...seeLogs, ...before(`That is the most a release command may run; make the command finish sooner, then deploy again: ${retry(RELEASE_TIMEOUT_MAX_S, false)}`, RELEASE_TIMEOUT_MAX_S)];
  }
  if (timedOutBefore(release, previous)) {
    const was = Object.hasOwn(previous!, "timeoutS") ? previous!.timeoutS : undefined;
    return [...killed, was === undefined || was === timeoutS ? `The command timed out twice; check it before raising the limit: ${logs}`
      : `The command timed out twice (the run before had a ${was} s limit); check it before raising the limit: ${logs}`];
  }
  // Round 8 (S8): a killed run gives only a lower bound on its runtime (its own `seconds`, at least its limit), so a multiple of it is a
  // guess (a kill at 3 s suggested 7). The longer limit is a starting point instead: ten times that bound, at least the default 300 s, at
  // most the maximum, and the lines say the real runtime is unknown.
  const observed = Object.hasOwn(release, "seconds") && typeof release.seconds === "number" && Number.isFinite(release.seconds) ? Math.max(release.seconds, timeoutS) : timeoutS;
  const suggested = Math.min(RELEASE_TIMEOUT_MAX_S, Math.max(RELEASE_TIMEOUT_DEFAULT_S, Math.ceil(observed) * 10));
  return [...killed, ...seeLogs, ...before(`Retry with a longer limit: ${retry(suggested, false)}`, suggested)];
}

/** Whether the deployment's previous kept run of the same command (by sha-256; a run that names none is never taken for it) timed out too. */
function timedOutBefore(release: ReleaseCommandFailed["release"], previous: LocalReleaseLog | undefined): boolean {
  if (previous === undefined || previous.exitCode !== null || previous.revision >= release.revision) return false;
  const command = Object.hasOwn(release, "command") ? release.command : undefined;
  const sha = Object.hasOwn(previous, "commandSha256") ? previous.commandSha256 : undefined;
  return command !== undefined && sha !== undefined && createHash("sha256").update(command, "utf8").digest("hex") === sha;
}

/**
 * The deployment's last kept release run of the command that failed with `error` before it (the newest kept release log of an earlier
 * revision whose command sha-256 is this command's), for a timeout's lines; undefined for any other failure, a command it does not know,
 * when none was kept, or when it cannot be read.
 */
export function previousReleaseRun(error: unknown, projectRoot: string): LocalReleaseLog | undefined {
  if (!(error instanceof ReleaseCommandFailed) || error.release.exitCode !== null || !Object.hasOwn(error.release, "command")) return undefined;
  try {
    const { name, revision } = error.release, sha = createHash("sha256").update(error.release.command!, "utf8").digest("hex");
    const earlier = readdirSync(path.join(projectRoot, ".omega", "deploy", "local", name)).map((file) => /^release-r([1-9][0-9]{0,15})\.log$/.exec(file)?.[1])
      .filter((n) => n !== undefined).map(Number).filter((n) => n < revision).sort((a, b) => b - a);
    for (const earlierRevision of earlier) {
      let run: LocalReleaseLog | undefined;
      try { run = readLocalReleaseLog({ projectRoot, name, revision: earlierRevision }); } catch { continue; } // an unreadable log is skipped
      if (Object.hasOwn(run, "commandSha256") && run.commandSha256 === sha) return run;
    }
    return undefined;
  } catch { return undefined; }
}

/** Where a command printed after a failure must run: --project when it is not this directory, --prefix when it is not the default. */
export interface RetryScope {
  readonly project?: string | undefined; readonly prefix?: string | undefined;
  readonly envName?: string;
  /** What only a retried DEPLOY carries: the published port and no Studio (never --yes: a retry that drops a recorded secret asks again). */
  readonly port?: number | undefined; readonly noStudio?: boolean | undefined;
  /** The deploy left the project's langgraph.json env out (--no-project-env): a pasted retry must not send the secrets it withheld (fi-sec F3). */
  readonly noProjectEnv?: boolean | undefined;
  /** The deploy dropped the settings set with env set (--reset-settings): the retry drops them too, instead of keeping them again. */
  readonly resetSettings?: boolean | undefined;
  /** The invocation's rollback image limit, if explicitly set. */
  readonly keepImages?: number | undefined;
  /** The deploy's own --release-timeout: a fixed command's retry carries it; one that passed none carries none. */
  readonly releaseTimeout?: number | undefined;
}

/**
 * The scope of the parsed arguments, for the lines printed after a failure. A deploy's own --port, --no-studio and --release-timeout are
 * kept so the retry runs the same way; an env set or unset (whose retry is a deploy) has none to carry. --yes is never kept: run as
 * printed, a retry that would drop a recorded secret asks (or, without a terminal, refuses) first.
 */
export function retryScope(parsed: object): RetryScope {
  const project = ownField(parsed, "projectPath"), prefix = ownField(parsed, "prefix"), envName = ownField(parsed, "envName");
  const deploy = ownField(parsed, "action") === "deploy", port = ownField(parsed, "port"), timeout = ownField(parsed, "releaseTimeoutSeconds");
  const keepImages = ownField(parsed, "keepImages");
  return { ...(typeof project === "string" && path.resolve(project) !== process.cwd() ? { project } : {}),
    ...(typeof prefix === "string" && prefix !== DEFAULT_RESOURCE_PREFIX ? { prefix } : {}),
    ...(typeof envName === "string" ? { envName } : {}),
    ...(deploy && typeof port === "number" ? { port } : {}), ...(deploy && ownField(parsed, "studio") === false ? { noStudio: true } : {}),
    ...(deploy && ownField(parsed, "noProjectEnv") === true ? { noProjectEnv: true } : {}), ...(deploy && ownField(parsed, "resetSettings") === true ? { resetSettings: true } : {}),
    ...(deploy && typeof keepImages === "number" ? { keepImages } : {}),
    ...(deploy && typeof timeout === "number" ? { releaseTimeout: timeout } : {}) };
}

function scopeWords(scope: RetryScope): { readonly project: string; readonly prefix: string; readonly run: string } {
  const word = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value);
  const port = ownField(scope, "port"), keepImages = ownField(scope, "keepImages");
  return { project: scope.project === undefined ? "" : ` --project ${word(scope.project)}`, prefix: scope.prefix === undefined ? "" : ` --prefix ${word(scope.prefix)}`,
    run: `${port === undefined ? "" : ` --port ${port}`}${scope.noStudio === true ? " --no-studio" : ""}${ownField(scope, "noProjectEnv") === true ? " --no-project-env" : ""}${ownField(scope, "resetSettings") === true ? " --reset-settings" : ""}` +
      `${keepImages === undefined ? "" : ` --keep-images ${keepImages}`}` };
}

/**
 * The message a failed command prints for `error`: a damaged env-set list's refusal names the --reset-settings deploy that gets past it
 * with this invocation's scope (--project when not this directory, --prefix when not the default, and a deploy's own --port, --no-studio
 * and --no-project-env), as the retry lines do; any other error its own message, or `fallback`.
 */
export function failureMessage(error: unknown, scope: RetryScope, fallback: string): string {
  if (error instanceof LocalEnvSetSettingsMalformed) {
    const words = scopeWords({ ...scope, resetSettings: true });
    return envSetSettingsMalformedMessage(error.deployment, error.revision, `omega deploy --local-docker${words.project} ${releaseNameFlags(error.deployment, scope)}${words.prefix}${words.run}`);
  }
  return error instanceof Error ? error.message : fallback;
}

function releaseNameFlags(name: string, scope: RetryScope): string {
  const envName = ownField(scope, "envName");
  const base = envName === undefined ? name : name.slice(0, -(envName.length + 1));
  return `--name ${/^[A-Za-z0-9._-]+$/.test(base) ? base : shellQuote(base)}${envName === undefined ? "" : ` --env-name ${envName}`}`;
}

/** Single-quoted for the shell: each quote in the text is closed, escaped and reopened. */
function shellQuote(text: string): string { return `'${text.replaceAll("'", "'\\''")}'`; }

/**
 * The deploy command that retries a failed release command with `seconds` as its limit (none: no --release-timeout, so a given
 * --release-command runs at the default limit and a repeated one at its recorded limit). A command that exited non-zero (`fixing`) gets
 * the '<corrected command>' placeholder in its place (fixLines says so on the line above it; refused if pasted as it is).
 * A timed-out one may be right, only slow: it is named whole when it fits the 60 characters a line shows; a longer one is
 * never printed cut: a repeated command is retried by the limit alone (the record runs it), any other by a placeholder for the command
 * text. `secrets` are the names of the secrets the deployment records or this command was given. No retry carries --yes.
 */
function retryCommand(name: string, command: string | undefined, repeated: boolean, seconds: number | undefined, fixing: boolean, secrets: readonly string[], scope: RetryScope,
  mask: (text: string) => string): string {
  const base = retryBase(name, secrets, scope);
  const closing = seconds === undefined ? "" : ` --release-timeout ${seconds}`;
  const printable = command !== undefined && mask(command) === command && !/[\u0000-\u001f\u007f-\u009f]/u.test(command);
  if (fixing) return `${base} --release-command '${PLACEHOLDER}'${closing}`;
  // Only a command the mask left as it was can be printed to run: a masked one would run something else, so it gets the placeholder.
  if (printable && command!.length <= 60) return `${base} --release-command ${shellQuote(command!)}${closing}`;
  if (command !== undefined && repeated) return `${base}${closing}`;
  return `${base} --release-command '<the same command>'${closing}`;
}

/** A retried deploy up to its release flags: the scope's flags and a --secret NAME for each printable secret name, in name order. */
function retryBase(name: string, secrets: readonly string[], scope: RetryScope): string {
  // A deploy that does not pass a recorded secret would drop it (and is refused without --yes), so the retry names each one: the value is
  // read from the environment, as --secret NAME does. Only names that are a valid environment name are printed.
  const secretFlags = [...new Set(secrets)].filter((secret) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(secret)).sort().map((secret) => ` --secret ${secret}`).join("");
  const words = scopeWords(scope);
  return `omega deploy --local-docker${words.project} ${releaseNameFlags(name, scope)}${words.prefix}${words.run}${secretFlags}`;
}

/** A timed-out run, as the failure, status and logs --release say it: by its configured limit, the one timeout figure they show. */
export function timedOutWords(timeoutS: number): string { return `timed out after ${timeoutS} s`; }

/** What a failed release command left recorded: the command a later deploy repeats, or none. */
function recordedLine(recorded: string | null, mask: (text: string) => string = (text) => text): string {
  return recorded === null ? "No release command is recorded." : `A deploy without --release-command still runs the recorded one: ${escapeReleaseCommandForDisplay(mask(recorded))}`;
}

/** The input the printed call line sends: a plain-text message, written as the JSON string `omega runs create --input` takes. */
export const CALL_LINE_INPUT = "Hello";

/**
 * The deploy summary's last lines: the commands for what a deployer does next (none takes --yes). With `call`, the deployment's agent
 * entry, one of them calls it: `omega runs create --wait` on the deployment's URL with its token file, which starts a run, waits for it
 * and prints the agent's answer as plain text (the token file is read when it runs; the token is not printed). The release command is not told here; the progress already
 * said it ran, once. The omega lines carry --project and --prefix when they are not this directory and the default, as a retry does.
 */
export function nextStepLines(deployed: Pick<LocalDeployment, "name" | "url" | "tokenFile">, scope: RetryScope = {}, call?: { readonly entry: string }): string[] {
  const words = scopeWords(scope), name = /^[A-Za-z0-9._-]+$/.test(deployed.name) ? deployed.name : shellQuote(deployed.name);
  const omega = (verb: string) => `omega deploy ${verb} --local-docker${words.project} --name ${name}${words.prefix}`;
  const token = path.resolve(deployed.tokenFile), tokenWord = /^[A-Za-z0-9_@%+=:,./-]+$/.test(token) ? token : shellQuote(token);
  // One plain command any POSIX shell runs: printf, a shell builtin, writes the header with the token file read by $(cat ...) (its path
  // quoted for the shell), and curl reads that header from its standard input (-H @-). The token is not printed and is on no process's
  // argument list. The teardown is printed without --yes: pasted, it shows what it would remove
  // and asks (or refuses without a terminal) first.
  const entryWord = call === undefined ? "" : /^[A-Za-z0-9._-]+$/.test(call.entry) ? call.entry : shellQuote(call.entry);
  const callLine = call === undefined ? [] : [`    omega runs create --entry ${entryWord} --input ${shellQuote(JSON.stringify(CALL_LINE_INPUT))} --wait --server ${deployed.url} --token-file ${tokenWord}`];
  return ["  Next steps", `    printf 'Authorization: Bearer %s\\n' "$(cat ${tokenWord})" | curl -H @- ${deployed.url}/health`, ...callLine, `    ${omega("logs")}`, `    ${omega("teardown")}`];
}

/** The short summary's runs line: `omega runs list` on the deployment's URL with its token file (quoted for the shell as the call line). */
export function runsListLine(deployed: Pick<LocalDeployment, "url" | "tokenFile">): string {
  const token = path.resolve(deployed.tokenFile), tokenWord = /^[A-Za-z0-9_@%+=:,./-]+$/.test(token) ? token : shellQuote(token);
  return `    omega runs list --server ${deployed.url} --token-file ${tokenWord}`;
}

/** The release failure a revision records (`exit <n>` or `timed out`), or undefined. */
function releaseFailureOf(item: object): string | undefined {
  const failure = ownField(item, "status") === "failed" ? ownField(item, "failure") : undefined;
  return typeof failure === "string" ? /^release command (exit \d+|timed out)$/.exec(failure)?.[1] : undefined;
}

/**
 * `deploy status` lines. When the latest change failed in its release command, that failure heads them, with the command still recorded.
 * Otherwise the recorded command (or that a deploy cleared it) comes first, then, when the live revision is the only one that went live
 * after a release failure (a rollback, a deploy, an env change or a scale), that success with the older failure on a quieter line. The recorded command is named once, with its timeout and the last kept run OF THAT COMMAND
 * (`lastRunOf`, undefined when none is known), with the later revisions that went live without running it; a failed deploy's own command
 * is told by the headline or the "Earlier:" line, never here. When that last attempt did not succeed, the last run of the command that
 * did (`lastSuccessOf`) follows it as `Last success`.
 * `mask` is the invocation's own secret-value mask (its redactor's text()): applied to the recorded command BEFORE the 60-character cut,
 * since a cut can split a secret value so that the redactor no longer matches what is left of it.
 */
export function releaseStatusLines(record: { readonly revisions: readonly object[] }, name: string,
  lastRunOf: (command: string) => LocalReleaseLog | undefined = () => undefined,
  lastSuccessOf: (command: string) => LocalReleaseLog | undefined = () => undefined,
  mask: (text: string) => string = (text) => text,
  releaseLogsCommand = `omega deploy logs --local-docker --name ${name} --release`): string[] {
  // When the revision last went live: a rollback's own time, else when it was deployed.
  const when = (item: object) => String(ownField(item, "rolledBackAt") ?? ownField(item, "createdAt"));
  const time = (item: object) => { const at = Date.parse(when(item)); return Number.isFinite(at) ? at : 0; };
  const number = (item: object) => Number(ownField(item, "revision"));
  const later = (a: object, b: object) => time(a) !== time(b) ? time(a) > time(b) : number(a) > number(b);
  const newestOf = (items: readonly object[]) => items.reduce<object | undefined>((newest, item) => newest === undefined || later(item, newest) ? item : newest, undefined);
  // Only a revision whose number is a safe integer is named or compared: the record is project data, and a planted "2\u001b[31m" or 1e300
  // would print as rNaN or r1e+300.
  const revisions = record.revisions.filter((item) => typeof ownField(item, "revision") === "number" && Number.isSafeInteger(ownField(item, "revision")));
  const newest = newestOf(revisions), failed = newestOf(revisions.filter((item) => releaseFailureOf(item) !== undefined));
  let recorded;
  try { recorded = recordRelease(record); } catch { recorded = undefined; }
  const lastRun = recorded === undefined ? undefined : lastRunOf(recorded.command);
  // The last success, named only when the last attempt was not one: an attempt that exited 0 is itself the last success.
  const lastSuccess = recorded === undefined || lastRun === undefined || lastRun.exitCode === 0 ? undefined : lastSuccessOf(recorded.command);
  // The recorded command on its own labelled lines: Command, Timeout, and Last run (its own last kept run, the last ATTEMPT) only when that run
  // is known, then Last success when the attempt failed or timed out and an earlier run of the command exited 0. The labels share one column.
  // Under "Command" the last run is always of that command: a newer failed deploy of another command never reads as its run.
  const labelled = (rows: readonly (readonly [string, string])[]) => {
    // "Last run" sets the column even when it is not shown, so Command and Timeout keep their place.
    const width = Math.max("Last run".length, ...rows.map(([label]) => label.length));
    return rows.map(([label, value]) => `    ${label.padEnd(width)}  ${value}`);
  };
  // The revisions that went live after the last run without running the command, by when they went live: an env change after it that
  // went live skipped it (one that ran it would be the last run), as did a scale; a rollback after the run's time did too.
  const skippedAfter = (run: LocalReleaseLog): string => {
    const ranAt = Date.parse(run.at);
    const skipped = revisions.filter((item) => ownField(item, "status") !== "failed").flatMap((item) => {
      // The last run's own revision ran the command, so a rollback back to it never reads as having skipped it.
      if (number(item) === run.revision) return [];
      const change = number(item) > run.revision ? ownField(item, "change") : undefined;
      const why = change === "env" ? "--skip-release-command" : change === "scale" ? "scale" : change === "rollback" ? "rollback"
        : Number.isFinite(ranAt) && ownField(item, "rolledBackAt") !== undefined && time(item) > ranAt ? "rollback" : undefined;
      return why === undefined ? [] : [{ item, why }];
    }).sort((a, b) => later(a.item, b.item) ? 1 : -1);
    // Two are named one by one; more collapse into a count and their reasons, so the line stays one short line.
    return skipped.length === 0 ? "" : skipped.length <= 2 ? ` (${skipped.map(({ item, why }) => `r${String(number(item))} skipped: ${why}`).join("; ")})`
      : ` (${skipped.length} later revisions skipped: ${[...new Set(skipped.map(({ why }) => why))].join(", ")})`;
  };
  const recordedBlock = recorded === undefined ? [] : labelled([["Command", escapeReleaseCommandForDisplay(mask(recorded.command))], ["Timeout", `${recorded.timeoutS} s`],
    ...(lastRun === undefined ? [] : [["Last run", `${lastRunWords(lastRun)}${skippedAfter(lastRun)}`] as const]), ...(lastSuccess === undefined ? [] : [["Last success", lastRunWords(lastSuccess)] as const])]);
  const lines: string[] = [];
  if (newest !== undefined && newest === failed) {
    lines.push(`Last deploy: r${String(number(newest))} failed in the release command (${releaseFailureOf(newest)!}). See: ${releaseLogsCommand}`,
      ...(recorded === undefined ? [`  ${recordedLine(null)}`] : ["  Still recorded (the next deploy runs it):", ...recordedBlock]));
  }
  const cleared = ownField(record, "releaseCleared"), clearedIn = cleared === undefined ? undefined : ownField(cleared, "revision");
  // Under a release failure headline the recorded command is named once, by the line above.
  if (recorded !== undefined && newest !== undefined && newest === failed) return lines;
  // The recorded command's block follows status's rows, before any "Last change" line, so it never reads as part of that change.
  if (recorded !== undefined) lines.push("  Release command", ...recordedBlock);
  else if (typeof clearedIn === "number" && Number.isSafeInteger(clearedIn)) lines.push(`  Release command: none (cleared in r${clearedIn})`);
  // A failure the live revision recovered from: told while the live revision is the only one that went live after it. Once another
  // revision went live after it as well, it is history (omega deploy revisions lists it), so status says nothing about it.
  if (newest !== undefined && failed !== undefined && ownField(newest, "status") !== "failed" &&
    revisions.filter((item) => ownField(item, "status") !== "failed" && later(item, failed)).length === 1) {
    lines.push(`Last change: ${lastChangeWords(revisions, newest)} (${when(newest)})`,
      `  Earlier: r${String(number(failed))} failed in the release command (${releaseFailureOf(failed)!})`);
  }
  return lines;
}

/**
 * What the newest revision's change was, for status's "Last change": `r15 rolled back to r11` for a revision a rollback made (`change:
 * "rollback"`, `imageOf` its target), `r16 rolled forward to r14` when the target's content is newer than that of the revision it replaced
 * (the deployer's rollsForward rule: a rollback revision serves its target's content, followed through earlier rollbacks; any other revision
 * its own; the replaced one is the newest revision below it that did not fail), `rollback to rN succeeded` for an older record's in-place
 * rollback, else `rN went live`.
 */
function lastChangeWords(revisions: readonly object[], newest: object): string {
  const number = (item: object) => Number(ownField(item, "revision")), n = number(newest);
  const target = ownField(newest, "imageOf");
  if (ownField(newest, "change") === "rollback" && typeof target === "number" && Number.isSafeInteger(target)) {
    const contentOf = (revision: number): number => {
      const seen = new Set<number>();
      let at = revision;
      for (;;) {
        const item = revisions.find((candidate) => number(candidate) === at), from = item === undefined ? undefined : ownField(item, "imageOf");
        if (item === undefined || ownField(item, "change") !== "rollback" || typeof from !== "number" || !Number.isSafeInteger(from) || seen.has(from)) return at;
        seen.add(at);
        at = from;
      }
    };
    const replaced = revisions.filter((item) => number(item) < n && ownField(item, "status") !== "failed").map(number).sort((a, b) => b - a)[0];
    const forward = replaced !== undefined && contentOf(target) > contentOf(replaced);
    return `r${n} rolled ${forward ? "forward" : "back"} to r${target}`;
  }
  return ownField(newest, "rolledBackAt") !== undefined ? `rollback to r${n} succeeded` : `r${n} went live`;
}

/** The outcome of the last kept release command run, from its log trailer: `r<n>: exit 0 in 2.3 s`, `r<n>: failed (exit 3)` or `r<n>: timed out after 5 s`. */
function lastRunWords(run: LocalReleaseLog): string {
  const seconds = Object.hasOwn(run, "seconds") ? run.seconds : undefined, timeoutS = Object.hasOwn(run, "timeoutS") ? run.timeoutS : undefined;
  const outcome = run.exitCode === 0 ? `exit 0${seconds === undefined ? "" : ` in ${seconds} s`}` : run.exitCode !== null ? `failed (exit ${run.exitCode})`
    : timeoutS === undefined ? "timed out" : timedOutWords(timeoutS);
  return `r${run.revision}: ${outcome}`;
}

/** The release command the deployment saved before this deploy (its record's), or undefined when none is saved or the record cannot be read. */
export function savedReleaseBefore(projectRoot: string, name: string): string | undefined {
  try { return recordRelease(readLocalRecord(projectRoot, name))?.command; } catch { return undefined; }
}

/** The deployer's progress line for --no-release-command; the deploy summary's own cleared line (savedReleaseLine) takes its place. */
export const CLEARED_RELEASE_PROGRESS = /^Cleared the recorded release command \(was: /u;

/**
 * The deploy summary's one release command line, from the flags and the command saved before this deploy (`before`): a given command
 * that is not the saved one is saved, and runs on every later deploy; a saved command this deploy ran (`ran`) without it on the command
 * line is named; --no-release-command says what it cleared. Each line that keeps a command saved names --no-release-command. The
 * command is shown as every recorded one is (masked with `mask`, escaped, then cut to 60 characters).
 */
export function savedReleaseLine(parsed: object, before: string | undefined, ran: boolean, mask: (text: string) => string = (text) => text): string | undefined {
  const shown = (command: string) => `'${escapeReleaseCommandForDisplay(mask(command))}'`;
  if (ownField(parsed, "clearReleaseCommand") === true) {
    return before === undefined ? "No release command was saved; this deploy ran none." : `Cleared the saved release command ${shown(before)}; later deploys run none.`;
  }
  const given = ownField(parsed, "releaseCommand");
  if (typeof given === "string") return given === before ? undefined : `Saved release command ${shown(given)}; it runs on every later deploy. Clear it with --no-release-command.`;
  return before !== undefined && ran ? `This deploy ran the saved release command ${shown(before)}. Clear it with --no-release-command.` : undefined;
}
