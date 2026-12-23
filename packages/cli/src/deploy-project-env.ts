// What `omega deploy --local-docker` takes from the project itself, under fi-sec's ruling on KI-FICLI-DEPLOY-DOTENV:
// - (a) langgraph.json `env` naming a file: its variables are secret values. The file is read only when it is a regular
//   file inside the project reached with no symbolic link (Studio's readLangGraphDotenv, the reader `omega serve` uses), so
//   a cloned project's langgraph.json cannot send ~/.aws/credentials. The bundle leaves that file out by path whatever its
//   name (agent-server bundle.ts langGraphEnvFile). An inline `env` map is plain settings: committed text, never a secret.
// - (b) a `.env` nothing names is never read (only lstat, no link followed): when no other env source is in use, one
//   line says how to send it.
// - (c) status names what the current revision carries, by key, and which of its settings were set with `omega deploy env set`: the
//   next plain deploy keeps those (agent-server envSetSettings), unless the project or --env gives the name or --reset-settings drops them.
// Explicit flags (--env, --env-file, --secret) win key by key. Every line printed carries keys only, never a value, and
// every name is checked against NAME first, so a name cannot carry terminal escapes into a line.
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { deployEnvNameProblem } from "@omega/agent-server";
import { readLangGraphDotenv } from "@omega/studio";
import { ownField, regExpTest } from "./own-fields.js"; import { projectTurnsTelemetryOff } from "./telemetry/config.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** C0, DEL, C1 and the bidi controls (fi-sec P3): a setting holding one is shown escaped, so it cannot forge or reorder a line. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/u;
const NAME_RULE = "(letters, digits and _, not starting with a digit); names and values are not shown.";
/** The same rule for a line of the env file, which has a line number to name and an example to copy. */
// The example's name must not look like a credential: a secret masker on the error path printed API_KEY=value as [redacted].
const LINE_RULE = "(letters, digits and _, not starting with a digit). Names and values are not shown. Fix: rename it so it starts with a letter or _, for example LOG_LEVEL=debug.";
/** The way out of every refusal of the langgraph.json env file. */
const REFUSAL_FIX = "Fix: point \"env\" in langgraph.json at a file inside the project by a relative path (for example \"env\": \".env\"), or remove it and pass --env-file <file>.";
/** The same cap the bundle reads langgraph.json under. */
const CONFIG_MAX_BYTES = 1024 * 1024;

export interface ProjectEnvironment {
  /** Secret values to send: the langgraph.json env file's, then the flags' (which win). */
  readonly secrets: Readonly<Record<string, string>>;
  /** Plain settings to send: the inline langgraph.json env map's, then --env's (which win). */
  readonly settings: Readonly<Record<string, string>>;
  /** Lines for standard error, keys only. */
  readonly notices: readonly string[];
  /**
   * A `.env` at the root was left unread while no env source is in use (fi-sec ruling (b)): the deploy summary's Left out
   * line says how to send it (dotenv walk 4 step 2), where the user reads the result.
   */
  readonly unsentDotenv: boolean;
}

export interface DeployFlagEnvironment {
  /** --env-file and --secret values. */
  readonly secrets: Readonly<Record<string, string>>;
  /** --env settings. */
  readonly settings: Readonly<Record<string, string>>;
  /** The --env-file path, if any, resolved. */
  readonly envFile?: string;
  /** The keys the --env-file holds, named on a "sending keys" line as the langgraph.json file's are (dotenv walk 4 step 4). */
  readonly envFileKeys?: readonly string[];
  /** Names passed with --secret that stay names (a control plane resolves them): they win over a project value of the same name. */
  readonly secretNames?: readonly string[];
  /** --no-project-env: langgraph.json env is not read or sent. */
  readonly noProjectEnv?: boolean;
  /** A control plane's host: the keys line says the values go there as secrets, and the `.env` hint (an --env-file one) is left out. */
  readonly sendTo?: string;
}

/** The project's own environment joined with the flags': see the header. Throws on a refused file or name, naming no value. */
export function projectEnvironment(root: string, flags: DeployFlagEnvironment): ProjectEnvironment {
  // Studio's reader refuses any symbolic link on the way, so it reads below the root's real path. A root that does not
  // exist (a caller that checked the project elsewhere) has no project environment of its own: the flags' values stand.
  let real: string;
  try { real = realpathSync(root); } catch { return { secrets: { ...flags.secrets }, settings: { ...flags.settings }, notices: [], unsentDotenv: false }; }
  const notices: string[] = [];
  const setting = flags.noProjectEnv === true ? undefined : langGraphEnvSetting(real);
  const fileSecrets: Record<string, string> = {};
  const mapSettings: Record<string, string> = {};
  if (typeof setting === "string") {
    let entries: ReturnType<typeof readLangGraphDotenv>;
    // Studio's refusal names the setting and the rule; the user also needs the one way out (dotenv walk 2, step 6).
    try { entries = readLangGraphDotenv(real, setting); }
    catch (error) { throw new Error(`${error instanceof Error ? error.message : String(error)} ${REFUSAL_FIX}`); }
    const refusedLines = entries.filter((entry) => !regExpTest(NAME, entry.key)).map((entry) => entry.line);
    if (refusedLines.length > 0) {
      const which = refusedLines.length === 1 ? `line ${refusedLines[0]} has` : `lines ${refusedLines.join(", ")} have`;
      throw new Error(`langgraph.json env file ${shownSetting(setting)}: ${which} a name that is not a valid variable name ${LINE_RULE}`);
    }
    for (const entry of entries) fileSecrets[entry.key] = entry.value;
    const keys = Object.keys(fileSecrets);
    if (keys.length > 0) notices.push(`sending keys: ${keys.join(", ")} (from ${shownSetting(setting)})${flags.sendTo === undefined ? "" : ` as secrets to ${flags.sendTo}`}`);
  } else if (setting !== undefined) {
    const pairs = Object.entries(setting);
    const refused = pairs.filter(([key, value]) => !regExpTest(NAME, key) || typeof value !== "string").length;
    if (refused > 0) throw new Error(`langgraph.json env: ${namesAre(refused)} not NAME ${NAME_RULE}`);
    for (const [key, value] of pairs) mapSettings[key] = value as string;
    const keys = Object.keys(mapSettings);
    if (keys.length > 0) notices.push(`settings from langgraph.json: ${keys.join(", ")}`);
  }

  if (flags.envFile !== undefined && flags.envFileKeys !== undefined && flags.envFileKeys.length > 0) {
    notices.push(`sending keys: ${flags.envFileKeys.join(", ")} (from ${shownEnvFile(root, flags.envFile)})`); // the root as given: --env-file is resolved the same way
  }

  const secrets: Record<string, string> = { ...fileSecrets };
  const settings: Record<string, string> = { ...mapSettings };
  const overridden = new Set<string>();
  const fromProject = (key: string): boolean => Object.hasOwn(fileSecrets, key) || Object.hasOwn(mapSettings, key);
  for (const key of flags.secretNames ?? []) {
    if (fromProject(key)) overridden.add(key);
    delete secrets[key];
    delete settings[key];
  }
  for (const [key, value] of Object.entries(flags.settings)) {
    if (fromProject(key)) overridden.add(key);
    delete secrets[key];
    settings[key] = value;
  }
  for (const [key, value] of Object.entries(flags.secrets)) {
    if (fromProject(key)) overridden.add(key);
    delete settings[key];
    secrets[key] = value;
  }
  if (overridden.size > 0) notices.push(`overridden by flags: ${[...overridden].sort().join(", ")} (the flags' values are sent)`);

  // The .env hint is for a deploy that sends nothing at all: with any other env source in use (or --no-project-env),
  // the user has chosen where the values come from, and the hint would read as if those were ignored (dotenv walk 2,
  // step 5). A control plane takes a .env only through langgraph.json "env" (--env-file is the local target's).
  const anySource = setting !== undefined || flags.envFile !== undefined || flags.noProjectEnv === true
    || Object.keys(flags.settings).length > 0 || Object.keys(flags.secrets).length > 0 || (flags.secretNames ?? []).length > 0;
  const dotenvPresent = !anySource && lstatSync(path.join(real, ".env"), { throwIfNoEntry: false }) !== undefined;
  // A control plane prints no Left out line, so its hint stays a notice; a local deploy's hint is its Left out line
  // (dotenv walk 4 step 2), so it is returned, not printed.
  if (dotenvPresent && flags.sendTo !== undefined) notices.push(".env not sent: name it in langgraph.json (\"env\": \".env\") to send its values as secrets");
  return { secrets, settings, notices, unsentDotenv: dotenvPresent && flags.sendTo === undefined };
}

/** The --env-file as the user knows it: relative to the project when it is inside, else the path given. */
function shownEnvFile(root: string, file: string): string {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : file;
}

/**
 * What `omega deploy --control-plane` takes from the project (fi-sec ruling part (d)): the same reading as projectEnvironment, with the
 * file's values as `secrets` for the create request and the notices naming the control plane's host. A plain-http control plane that is
 * not loopback is refused BEFORE the file is read, when the project names one: the message names the host and the fix, never a value.
 * The caller checks the base URL first (agent-server controlPlaneBase, the same loopback rule), so this check is the second line,
 * kept here so the file is never read for such a host whatever the call path (fi-sec ruling part (d)).
 * `secretRefs` (--secret NAME) stay names and win over a file key.
 */
export function controlPlaneProjectEnvironment(
  root: string, base: string, flags: { readonly settings: Readonly<Record<string, string>>; readonly secretRefs: readonly string[]; readonly noProjectEnv: boolean }
): ProjectEnvironment {
  const url = new URL(base);
  if (!flags.noProjectEnv && url.protocol === "http:" && !loopbackHost(url.hostname)) {
    let real: string | undefined;
    try { real = realpathSync(root); } catch { real = undefined; }
    if (real !== undefined && typeof langGraphEnvSetting(real) === "string") {
      throw new Error(`Refusing to send the langgraph.json env file's values as secrets over plain http to ${url.host}: use an https control plane, or pass --no-project-env to leave that file out.`);
    }
  }
  const found = projectEnvironment(root, { secrets: {}, settings: flags.settings, secretNames: flags.secretRefs, noProjectEnv: flags.noProjectEnv, sendTo: url.host });
  // A control plane refuses an empty secret value (a .env line such as `KEY=`): leave those out and name them, keys only.
  const empty = Object.keys(found.secrets).filter((key) => found.secrets[key] === "");
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(found.secrets)) if (value !== "") secrets[key] = value;
  const telemetry = telemetryDefault(root, [...Object.keys(found.settings), ...Object.keys(secrets), ...flags.secretRefs]);
  return { ...found, secrets, settings: { ...telemetry.settings, ...found.settings },
    notices: [...found.notices, ...(empty.length === 0 ? [] : [`not sent, empty value: ${empty.sort().join(", ")}`]), ...telemetry.notices] };
}

/**
 * The container holds no `.omega` folder, so a project whose own file turns telemetry off (or cannot be read) says so
 * with OMEGA_TELEMETRY=0. An OMEGA_TELEMETRY among the `given` names, whatever its value, is the person's own choice.
 */
export function telemetryDefault(root: string, given: readonly string[]): { readonly settings: Readonly<Record<string, string>>; readonly notices: readonly string[] } {
  if (given.includes("OMEGA_TELEMETRY") || !projectTurnsTelemetryOff(root)) return { settings: {}, notices: [] };
  return { settings: { OMEGA_TELEMETRY: "0" }, notices: ["telemetry is off in this project: the deployment gets OMEGA_TELEMETRY=0 unless it has a value of its own; --env OMEGA_TELEMETRY=1 turns it on"] };
}

/** localhost, 127.0.0.0/8 and ::1: the hosts a value may cross without TLS. */
function loopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || regExpTest(/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u, hostname);
}

/** The current revision's recorded environment by NAME (settings and secrets, never a value), each name shown only when it is a valid name. */
function currentEnvironmentNames(record: unknown): { readonly settings: string[]; readonly secrets: string[]; readonly hiddenSettings: number; readonly hiddenSecrets: number; readonly envSet: string[] } | undefined {
  const current = ownField(record, "current");
  const revisions = ownField(record, "revisions");
  if (typeof current !== "number" || !Array.isArray(revisions)) return undefined;
  const revision: unknown = revisions.find((item: unknown) => ownField(item, "revision") === current);
  if (revision === null || typeof revision !== "object") return undefined;
  // The record keeps it as revision.environment (agent-server local-record.ts): settings by value, secrets by NAME only.
  const environment = ownField(revision, "environment");
  if (environment === null || typeof environment !== "object") return undefined;
  const env = ownField(environment, "env"), secrets = ownField(environment, "secrets");
  const settingNames = env !== null && typeof env === "object" && !Array.isArray(env) ? Object.keys(env) : [];
  const secretNames = Array.isArray(secrets) ? secrets.filter((name): name is string => typeof name === "string") : [];
  const shown = (names: readonly string[]): string[] => names.filter((name) => regExpTest(NAME, name));
  const settingsShown = shown(settingNames), secretsShown = shown(secretNames);
  // The settings set with env set, trusted only as the deployer decodes them (agent-server revisionEnvSetSettings): an own data array of
  // unique strings, each a NAME and a key of these recorded settings. A field the deployer would refuse gives no note at all.
  const descriptor = Object.getOwnPropertyDescriptor(revision, "envSetSettings");
  const recordedEnvSet: unknown = descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  const trusted = Array.isArray(recordedEnvSet) && env !== null && typeof env === "object" && !Array.isArray(env) && new Set(recordedEnvSet).size === recordedEnvSet.length &&
    recordedEnvSet.every((name: unknown) => typeof name === "string" && regExpTest(NAME, name) && deployEnvNameProblem(name) === undefined && Object.hasOwn(env, name));
  const envSet = trusted ? settingsShown.filter((name) => (recordedEnvSet as unknown[]).includes(name)) : [];
  return { settings: settingsShown, secrets: secretsShown, hiddenSettings: settingNames.length - settingsShown.length, hiddenSecrets: secretNames.length - secretsShown.length, envSet };
}

/** The revision recorded its environment and it is empty: say so, with how to send one (dotenv walk 2, step 3). */
const NO_ENVIRONMENT = "none (pass --env-file FILE to send variables)";

/** `omega deploy status`'s environment line for the current revision: setting and secret names, never a value. */
export function localEnvironmentLine(record: unknown): string[] {
  const names = currentEnvironmentNames(record);
  if (names === undefined) return [];
  const hidden = names.hiddenSettings + names.hiddenSecrets;
  const parts = [
    ...(names.settings.length === 0 ? [] : [`settings: ${names.settings.join(", ")}`]),
    ...(names.secrets.length === 0 ? [] : [`secrets: ${names.secrets.join(", ")}`]),
    ...(hidden === 0 ? [] : [`${hidden} other name${hidden === 1 ? "" : "s"} not shown`])
  ];
  return parts.length === 0 ? [`  Environment  ${NO_ENVIRONMENT}`] : [`  Environment  ${parts.join(" · ")}`];
}

/**
 * `omega deploy status`'s Settings value in its aligned block, where the recorded secrets have their own Secrets row: the current revision's
 * setting NAMES (never a value), the empty-environment hint when it recorded neither, and undefined when it recorded none or only secrets.
 * Settings set with env set get one note on the same line: which they are (unless all are) and that the next deploy keeps them. `values`, when
 * given, is the read that prints the values (omega deploy env list ...): it ends the same parenthesis, so the line itself never holds a value.
 */
export function localSettingsValue(record: unknown, values?: string): string | undefined {
  const names = currentEnvironmentNames(record);
  if (names === undefined) return undefined;
  if (names.settings.length === 0 && names.hiddenSettings === 0) return names.secrets.length === 0 && names.hiddenSecrets === 0 ? NO_ENVIRONMENT : undefined;
  const hidden = names.hiddenSettings, them = names.envSet.length === 1 ? "it" : "them";
  const notes = [...(names.envSet.length === 0 ? [] : [`${names.envSet.length === names.settings.length && hidden === 0 ? "" : `${names.envSet.join(", ")} `}set with env set; ` +
    `the next deploy keeps ${them}, --reset-settings drops ${them}`]), ...(values === undefined ? [] : [`values: ${values}`])];
  return [...(names.settings.length === 0 ? [] : [names.settings.join(", ")]), ...(hidden === 0 ? [] : [`${hidden} other name${hidden === 1 ? "" : "s"} not shown`])].join(" · ") +
    (notes.length === 0 ? "" : ` (${notes.join("; ")})`);
}

/** The setting as typed, or JSON-quoted with every control character (CONTROL) as \uXXXX when it holds one. */
function shownSetting(setting: string): string {
  if (!regExpTest(CONTROL, setting)) return setting;
  return [...JSON.stringify(setting)].map((char) => regExpTest(CONTROL, char) ? `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}` : char).join("");
}

function namesAre(count: number): string {
  return count === 1 ? "1 variable name is" : `${count} variable names are`;
}

/** The root langgraph.json's `env`: a path, a map, or undefined (absent, unreadable or of another type, which the bundle and Studio refuse themselves). */
function langGraphEnvSetting(root: string): string | Readonly<Record<string, unknown>> | undefined {
  const config = path.join(root, "langgraph.json");
  const info = lstatSync(config, { throwIfNoEntry: false });
  if (info === undefined || !info.isFile() || info.size > CONFIG_MAX_BYTES) return undefined;
  let parsed: unknown;
  try { parsed = readJsonFileSync(config); } catch { return undefined; }
  const env = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? ownField(parsed, "env") : undefined;
  if (typeof env === "string") return env;
  return env !== null && typeof env === "object" && !Array.isArray(env) ? env as Readonly<Record<string, unknown>> : undefined;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonFileSync } from "./json-file.js";
