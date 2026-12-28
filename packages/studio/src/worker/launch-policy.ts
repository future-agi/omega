// The worker's startup option profile (dev refuses; serve rebuilds NODE_OPTIONS) and the omega dev CLI's own startup check
// (ledger L04b): one concern, deciding whether a set of Node.js startup options may start Studio code. It is pure: it
// reads no file and starts nothing. Callers hand it the RAW sources (argv lists and NODE_OPTIONS strings, before any
// rebuilding). Dev gets permitted options or a typed refusal; serve also gets names of omitted flags, never operands.

export type StudioWorkerLaunchMode = "dev" | "serve";
/** Set to "1" by the launch on a worker of `omega dev`, never on one of `omega serve`: this process runs in its person's own shell. */
export const STUDIO_DEV_WORKER_VARIABLE = "OMEGA_STUDIO_DEV_WORKER";
export type StartupStage = "cli-start" | "fork" | "restart" | "env-revision";
export type StartupSource = "process.execArgv" | "options.execArgv" | "process.NODE_OPTIONS" | "supplied.NODE_OPTIONS" | "effective.NODE_OPTIONS";
export type StartupRefusalCode = "STARTUP_PRELOAD_FORBIDDEN" | "STARTUP_OPTIONS_UNSUPPORTED" | "STARTUP_INPUT_AMBIGUOUS";
/** The launch-side members of the D2 BoundaryCode set that the parent raises. */
export type LaunchRefusalCode = StartupRefusalCode | "TYPESCRIPT_PRELOAD_REQUIRED" | "INSTALLED_RUNTIME_LOCATION_REFUSED" | "LAUNCH_GENERATION_REVOKED" | "POLICY_DENIED";

/**
 * The ONE resolution-neutral startup table: raw-input classification, canonical descriptor admission in G1, generated
 * builtins-only bootstrap validation and the unsupported-option explanation all use it. nodeOptions describes Node's source restriction, not authority to supply
 * an inspector: that row is minted only by validateStartup's studioInspectPort, never by a raw argv/env token.
 */
export const STARTUP_FLAG_TABLE = Object.freeze({
  // Keep B2's qualified finite heap/stack ranges (ledger L11); the header limit retains G1's nine-digit grammar.
  "--max-old-space-size": Object.freeze({ kind: "numeric", grammar: Object.freeze(/^[1-9][0-9]{0,6}$/), max: 1_048_576, nodeOptions: true } as const),
  "--max-semi-space-size": Object.freeze({ kind: "numeric", grammar: Object.freeze(/^[1-9][0-9]{0,6}$/), max: 1_024, nodeOptions: true } as const),
  "--stack-size": Object.freeze({ kind: "numeric", grammar: Object.freeze(/^[1-9][0-9]{0,6}$/), max: 65_500, nodeOptions: false } as const),
  "--max-http-header-size": Object.freeze({ kind: "numeric", grammar: Object.freeze(/^[1-9][0-9]{0,8}$/), max: 999_999_999, nodeOptions: true } as const),
  "--enable-source-maps": Object.freeze({ kind: "boolean", nodeOptions: true } as const),
  "--no-warnings": Object.freeze({ kind: "boolean", nodeOptions: true } as const),
  "--no-deprecation": Object.freeze({ kind: "boolean", nodeOptions: true } as const),
  "--trace-warnings": Object.freeze({ kind: "boolean", nodeOptions: true } as const),
  "--trace-deprecation": Object.freeze({ kind: "boolean", nodeOptions: true } as const),
  "--trace-uncaught": Object.freeze({ kind: "boolean", nodeOptions: true } as const),
  "--unhandled-rejections": Object.freeze({ kind: "unhandled-rejections", values: Object.freeze(["strict", "warn", "none", "throw", "warn-with-error-code"] as const), nodeOptions: true } as const),
  "--dns-result-order": Object.freeze({ kind: "dns-result-order", values: Object.freeze(["ipv4first", "ipv6first", "verbatim"] as const), nodeOptions: true } as const),
  "--inspect": Object.freeze({ kind: "studio-inspect", host: "127.0.0.1", maxPort: 65_535, nodeOptions: true } as const)
});
type StartupFlagTable = typeof STARTUP_FLAG_TABLE;
type StartupFlag = StartupFlagTable[keyof StartupFlagTable];
type StartupNameOfKind<Kind extends StartupFlag["kind"]> = {
  [Name in keyof StartupFlagTable]: StartupFlagTable[Name]["kind"] extends Kind ? Name : never
}[keyof StartupFlagTable];
export type NumericStartupName = StartupNameOfKind<"numeric">;
export type BooleanStartupOption = StartupNameOfKind<"boolean">;
export type UnhandledRejections = StartupFlagTable["--unhandled-rejections"]["values"][number];
export type DnsResultOrder = StartupFlagTable["--dns-result-order"]["values"][number];
export type PermittedStartupOption =
  | { readonly kind: "numeric"; readonly name: NumericStartupName; readonly value: number }
  | { readonly kind: "boolean"; readonly name: BooleanStartupOption }
  | { readonly kind: "unhandled-rejections"; readonly value: UnhandledRejections }
  | { readonly kind: "dns-result-order"; readonly value: DnsResultOrder }
  | { readonly kind: "studio-inspect"; readonly host: StartupFlagTable["--inspect"]["host"]; readonly port: number };

export interface StartupOptionProfile {
  readonly id: "L06-v1";
  readonly permitted: readonly PermittedStartupOption[];
  readonly executableOptions: "refuse";
  readonly unknownOptions: "refuse";
}

export interface StartupValidationInput {
  readonly stage: StartupStage;
  readonly inheritedExecArgv: readonly string[];
  readonly explicitExecArgv: readonly string[];
  readonly inheritedNodeOptions: string | undefined;
  readonly suppliedNodeOptions: string | undefined;
  readonly effectiveNodeOptions: string | undefined;
  /** Studio's own inspector (omega dev --inspect): the only inspector form ever admitted, and never from a source. */
  readonly studioInspectPort?: number;
}

export interface StartupRefusal {
  readonly kind: "StudioBoundaryRefusal";
  readonly code: StartupRefusalCode;
  readonly stage: StartupStage;
  readonly source: StartupSource;
  readonly option: string;
}

export const STUDIO_STARTUP_PROFILE_ID = "L06-v1" as const;

/** A typed Studio refusal. `option` names the refused option (or input), never an operand or a value. */
export class StudioLaunchRefusal extends Error {
  readonly kind = "StudioBoundaryRefusal" as const;
  readonly code: LaunchRefusalCode;
  readonly stage: StartupStage;
  readonly source: string;
  readonly option: string;

  constructor(code: LaunchRefusalCode, stage: StartupStage, source: string, option: string, explanation: string) {
    super(`Studio refused to start its worker: ${option} (${code}; ${source}; ${stage}). ${explanation}`);
    this.name = "StudioBoundaryRefusal";
    this.code = code;
    this.stage = stage;
    this.source = source;
    this.option = option;
  }
}

function startupFlag(name: string): StartupFlag | undefined {
  return Object.hasOwn(STARTUP_FLAG_TABLE, name) ? STARTUP_FLAG_TABLE[name as keyof StartupFlagTable] : undefined;
}
/** Options that load, evaluate or redirect code before Studio's checks. Every --experimental-* joins them. */
const EXECUTABLE: ReadonlySet<string> = new Set([
  "--require", "--import", "--loader", "--eval", "--print", "--input-type", "--conditions", "--env-file", "--env-file-if-exists",
  "--interactive", "--check", "--test", "--watch", "--watch-path", "--run", "--snapshot-blob", "--build-snapshot", "--openssl-config",
  "--openssl-shared-config", "--experimental-loader"
]);
/** Single-letter forms that run or redirect code: -r, -e, -p (and -pe), -C, -i, -c. */
const EXECUTABLE_SHORT = /[repCic]/;
const PRELOAD_EXPLANATION = "Node.js options that load or run code before Studio's checks are refused for Studio's worker, never removed silently. " +
  "Remove it from NODE_OPTIONS, from an .npmrc node-options line, or from the node command line.";
const UNSUPPORTED_EXPLANATION = "Studio's worker starts only with a short list of options that load no code: " +
  Object.entries(STARTUP_FLAG_TABLE).map(([name, flag]) => name + (flag.kind === "studio-inspect" ?
    " (Studio's own loopback inspector; use omega dev's inspector option)" : flag.nodeOptions ? "" : " (execArgv only)")).join(", ") + ".";
const AMBIGUOUS_EXPLANATION = "Studio could not read this startup input unambiguously, so it refuses instead of guessing.";

interface ClassifyContext {
  readonly stage: StartupStage;
  readonly source: StartupSource;
  readonly nodeOptions: boolean;
}

function refuse(code: StartupRefusalCode, context: ClassifyContext, option: string): StudioLaunchRefusal {
  const explanation = code === "STARTUP_PRELOAD_FORBIDDEN" ? PRELOAD_EXPLANATION : code === "STARTUP_OPTIONS_UNSUPPORTED" ? UNSUPPORTED_EXPLANATION : AMBIGUOUS_EXPLANATION;
  return new StudioLaunchRefusal(code, context.stage, context.source, option, explanation);
}

/** One raw token: a permitted option, or a typed refusal. Split forms are refused at the option, so no operand is ever read. */
function classifyToken(token: string, context: ClassifyContext): PermittedStartupOption {
  if (token === "" || token === "-" || token === "--") throw refuse("STARTUP_INPUT_AMBIGUOUS", context, token === "" ? "(empty)" : token);
  if (!token.startsWith("-")) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, "(operand)");
  if (!token.startsWith("--")) {
    const spelled = token.split("=")[0]!;
    throw refuse(EXECUTABLE_SHORT.test(spelled.slice(1)) ? "STARTUP_PRELOAD_FORBIDDEN" : "STARTUP_OPTIONS_UNSUPPORTED", context, spelled);
  }
  const equals = token.indexOf("=");
  const spelled = equals === -1 ? token : token.slice(0, equals);
  const value = equals === -1 ? undefined : token.slice(equals + 1);
  // Node reads `_` and `-` alike in option names.
  const name = `--${spelled.slice(2).replace(/_/g, "-")}`;
  if (EXECUTABLE.has(name) || name.startsWith("--experimental-")) throw refuse("STARTUP_PRELOAD_FORBIDDEN", context, spelled);
  const flag = startupFlag(name);
  if (flag?.kind === "numeric") {
    if (value === undefined) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, spelled);
    // Node itself refuses the table's execArgv-only options inside NODE_OPTIONS.
    if (context.nodeOptions && !flag.nodeOptions) throw refuse("STARTUP_OPTIONS_UNSUPPORTED", context, spelled);
    if (!flag.grammar.test(value) || Number(value) > flag.max) throw refuse("STARTUP_OPTIONS_UNSUPPORTED", context, spelled);
    return Object.freeze({ kind: "numeric", name: name as NumericStartupName, value: Number(value) });
  }
  if (flag?.kind === "boolean") {
    if (value !== undefined) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, spelled);
    return Object.freeze({ kind: "boolean", name: name as BooleanStartupOption });
  }
  if (flag?.kind === "unhandled-rejections") {
    if (value === undefined) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, spelled);
    if (!flag.values.includes(value as UnhandledRejections)) throw refuse("STARTUP_OPTIONS_UNSUPPORTED", context, spelled);
    return Object.freeze({ kind: "unhandled-rejections", value: value as UnhandledRejections });
  }
  if (flag?.kind === "dns-result-order") {
    if (value === undefined) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, spelled);
    if (!flag.values.includes(value as DnsResultOrder)) throw refuse("STARTUP_OPTIONS_UNSUPPORTED", context, spelled);
    return Object.freeze({ kind: "dns-result-order", value: value as DnsResultOrder });
  }
  // Includes the inspector: a raw caller token never carries Studio's inspector authority.
  throw refuse("STARTUP_OPTIONS_UNSUPPORTED", context, spelled);
}

/**
 * NODE_OPTIONS split exactly as Node splits it: spaces separate, double quotes group, a backslash inside quotes takes
 * the next character. Other whitespace, a NUL, a dangling escape or an unterminated quote is refused as ambiguous.
 */
export function nodeOptionsTokens(value: string, stage: StartupStage, source: StartupSource): readonly string[] {
  const context: ClassifyContext = { stage, source, nodeOptions: true };
  const tokens: string[] = [];
  let current: string | undefined;
  let inString = false;
  for (let index = 0; index < value.length; index += 1) {
    let char = value[index]!;
    if (char === "\\" && inString) {
      if (index + 1 === value.length) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, "NODE_OPTIONS");
      index += 1;
      char = value[index]!;
    } else if (char === " " && !inString) {
      if (current !== undefined) tokens.push(current);
      current = undefined;
      continue;
    } else if (char === "\"") {
      inString = !inString;
      continue;
    } else if ((char !== " " && /\s/.test(char)) || char === "\0") {
      throw refuse("STARTUP_INPUT_AMBIGUOUS", context, "NODE_OPTIONS");
    }
    current = (current ?? "") + char;
  }
  if (inString) throw refuse("STARTUP_INPUT_AMBIGUOUS", context, "NODE_OPTIONS");
  if (current !== undefined) tokens.push(current);
  return Object.freeze(tokens);
}

/** Every token of an argv-style source, in order; the first refused token refuses the whole source. */
export function classifyStartupArgv(tokens: readonly string[], stage: StartupStage, source: StartupSource): readonly PermittedStartupOption[] {
  const context: ClassifyContext = { stage, source, nodeOptions: false };
  return Object.freeze(tokens.map((token) => classifyToken(token, context)));
}

/** Every option of a NODE_OPTIONS value; undefined or blank holds none. */
export function classifyNodeOptions(value: string | undefined, stage: StartupStage, source: StartupSource): readonly PermittedStartupOption[] {
  if (value === undefined) return Object.freeze([]);
  const context: ClassifyContext = { stage, source, nodeOptions: true };
  return Object.freeze(nodeOptionsTokens(value, stage, source).map((token) => classifyToken(token, context)));
}

/** The canonical spelling Studio passes on for a permitted option. */
export function canonicalStartupToken(option: PermittedStartupOption): string {
  switch (option.kind) {
    case "numeric": return `${option.name}=${option.value}`;
    case "boolean": return option.name;
    case "unhandled-rejections": return `--unhandled-rejections=${option.value}`;
    case "dns-result-order": return `--dns-result-order=${option.value}`;
    case "studio-inspect": return `--inspect=${option.host}:${option.port}`;
  }
}

function studioInspector(port: number): Extract<PermittedStartupOption, { readonly kind: "studio-inspect" }> | undefined {
  const flag = STARTUP_FLAG_TABLE["--inspect"];
  return Number.isSafeInteger(port) && port >= 0 && port <= flag.maxPort ?
    Object.freeze({ kind: flag.kind, host: flag.host, port }) : undefined;
}

/**
 * G1's exact canonical worker-descriptor token check. Uses the same table and classifier as the parent, but never
 * accepts underscore aliases or other noncanonical spellings here. The parent alone authorizes Studio's inspector;
 * checking its emitted token here does not authorize a raw inspector input at launch. Conditions and Studio-tsx
 * identity checks belong to module-scope.ts, not this resolution-neutral table.
 */
export function resolutionNeutralStartupToken(token: string, nodeOptions: boolean): boolean {
  const equals = token.indexOf("=");
  const name = equals === -1 ? token : token.slice(0, equals);
  const flag = startupFlag(name);
  if (flag === undefined || (nodeOptions && !flag.nodeOptions)) return false;
  if (flag.kind === "studio-inspect") {
    const prefix = `${name}=${flag.host}:`;
    if (!token.startsWith(prefix)) return false;
    const option = studioInspector(Number(token.slice(prefix.length)));
    return option !== undefined && canonicalStartupToken(option) === token;
  }
  try {
    return canonicalStartupToken(classifyToken(token, {
      stage: "fork", source: nodeOptions ? "effective.NODE_OPTIONS" : "options.execArgv", nodeOptions
    })) === token;
  } catch { return false; }
}

/**
 * Render the checked-in bootstrap predicate from the ONE table. worker-main may not import any application module
 * before its broker is installed; both packet twins therefore embed this generated source, not a maintained third
 * allowlist. startup-flag-table and caller-guard-bootstrap tests require byte-for-byte regeneration. To update, write
 * this return value between the generated markers in boundary/policy.ts and worker/worker-main.ts together.
 *
 * Packets combine argv and NODE_OPTIONS tokens, so source restrictions remain with the parent classifier (and Node).
 * Inspector tokens never join permittedStartupTokens: callers must separately carry packet.inspect authority.
 */
export function bootstrapStartupTokenSource(): string {
  const cases = Object.entries(STARTUP_FLAG_TABLE).map(([name, flag]): string => {
    const label = `    case ${JSON.stringify(name)}:`;
    switch (flag.kind) {
      case "numeric": return `${label} return !inspect && value !== undefined && ${flag.grammar.toString()}.test(value) &&\n` +
        `      Number(value) <= ${flag.max} && String(Number(value)) === value;`;
      case "boolean": return `${label} return !inspect && equals === -1;`;
      case "unhandled-rejections":
      case "dns-result-order": return `${label} return !inspect && value !== undefined && ${JSON.stringify(flag.values)}.includes(value);`;
      case "studio-inspect": {
        const prefix = `${flag.host}:`;
        return `${label} {\n      const port = Number(value?.slice(${prefix.length}));\n` +
          `      return inspect && Number.isSafeInteger(port) && port >= 0 && port <= ${flag.maxPort} && value === ${JSON.stringify(prefix)} + String(port);\n    }`;
      }
    }
  });
  return [
    "// generated:begin startup-tokens",
    "// Generated by bootstrapStartupTokenSource() in worker/launch-policy.ts. Do not edit independently.",
    "// Builtins-only bootstrap projection; packet validation and inspector authority remain separate.",
    "function bootstrapStartupToken(token: string, inspect: boolean): boolean {",
    '  const equals = token.indexOf("=");',
    "  const name = equals === -1 ? token : token.slice(0, equals);",
    "  const value = equals === -1 ? undefined : token.slice(equals + 1);",
    "  switch (name) {", ...cases,
    "    default: return false;", "  }", "}",
    "// generated:end startup-tokens", ""
  ].join("\n");
}

/** The worker's NODE_OPTIONS rebuilt from checked options only (never the raw parent string), or undefined when there are none. */
export function rebuildNodeOptions(options: readonly PermittedStartupOption[]): string | undefined {
  const tokens = options.filter((option) => option.kind !== "studio-inspect").map(canonicalStartupToken);
  return tokens.length === 0 ? undefined : tokens.join(" ");
}

/**
 * Checks every raw source at one stage. Inherited and supplied values are checked even when a cleaner effective value
 * would win, so a clean override never hides a forbidden input. Returns the permitted options of the inherited argv, the
 * explicit argv and the effective NODE_OPTIONS, plus Studio's own inspector when requested.
 */
export function validateStartup(input: StartupValidationInput): StartupOptionProfile {
  const permitted: PermittedStartupOption[] = [
    ...classifyStartupArgv(input.inheritedExecArgv, input.stage, "process.execArgv"),
    ...classifyStartupArgv(input.explicitExecArgv, input.stage, "options.execArgv")
  ];
  classifyNodeOptions(input.inheritedNodeOptions, input.stage, "process.NODE_OPTIONS");
  classifyNodeOptions(input.suppliedNodeOptions, input.stage, "supplied.NODE_OPTIONS");
  permitted.push(...classifyNodeOptions(input.effectiveNodeOptions, input.stage, "effective.NODE_OPTIONS"));
  if (input.studioInspectPort !== undefined) {
    const option = studioInspector(input.studioInspectPort);
    if (option === undefined) {
      throw refuse("STARTUP_OPTIONS_UNSUPPORTED", { stage: input.stage, source: "options.execArgv", nodeOptions: false }, "--inspect");
    }
    permitted.push(option);
  }
  return Object.freeze({ id: STUDIO_STARTUP_PROFILE_ID, permitted: Object.freeze(permitted), executableOptions: "refuse", unknownOptions: "refuse" });
}

export interface ServeStartupOptions {
  readonly permitted: readonly PermittedStartupOption[];
  /** Safe names only, in first-seen order; never raw operands, attached short-option values or paths. */
  readonly droppedFlags: readonly string[];
}

/**
 * Serve's parent may keep APM preloads; its worker may not. Reuse the ONE table-backed classifier, rebuilding only
 * admitted NODE_OPTIONS. Tokenization/standalone operands remain fail-closed; this is not a shell parser. A split
 * value is joined only for a known value-taking row, then subjected to that row's normal grammar and bounds.
 * Explicit worker execArgv, dev launches and session revisions still use validateStartup without filtering.
 */
export function filterServeNodeOptions(value: string | undefined, stage: StartupStage, source: StartupSource): ServeStartupOptions {
  const context: ClassifyContext = { stage, source, nodeOptions: true };
  const tokens = value === undefined ? [] : nodeOptionsTokens(value, stage, source);
  const permitted = new Map<string, PermittedStartupOption>();
  const dropped = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const raw = tokens[index]!;
    if (raw === "" || raw === "-" || raw === "--" || !raw.startsWith("-")) {
      throw refuse("STARTUP_INPUT_AMBIGUOUS", context, "NODE_OPTIONS");
    }
    const equals = raw.indexOf("=");
    const spelled = equals === -1 ? raw : raw.slice(0, equals);
    const flag = startupFlag(spelled.replace(/_/g, "-"));
    let token = raw;
    let consumedOperand = false;
    if (equals === -1 && flag !== undefined && flag.kind !== "boolean" && flag.kind !== "studio-inspect" &&
        tokens[index + 1] !== undefined && !tokens[index + 1]!.startsWith("--")) {
      token += `=${tokens[++index]!}`;
      consumedOperand = true;
    }
    try {
      const option = classifyToken(token, context);
      const key = canonicalStartupToken(option);
      // The packet requires unique tokens. Keep the LAST occurrence, in order, so A=1 A=2 A=1 still ends at A=1.
      permitted.delete(key);
      permitted.set(key, option);
    } catch (error) {
      if (!(error instanceof StudioLaunchRefusal)) throw error;
      // Do not use error.option: -r/path carries an attached value. Never print an unknown spelling containing a path.
      const name = /^--[A-Za-z][A-Za-z0-9_-]*(?==|$)/.exec(raw)?.[0] ?? /^-[A-Za-z]/.exec(raw)?.[0] ?? "(unsupported-option)";
      dropped.add(name);
      // A rejected split option may carry one operand. Discard it without logging or trying to classify it as a flag.
      if (!consumedOperand && equals === -1 && tokens[index + 1] !== undefined && !tokens[index + 1]!.startsWith("-")) index += 1;
    }
  }
  return Object.freeze({ permitted: Object.freeze([...permitted.values()]), droppedFlags: Object.freeze([...dropped]) });
}

/** L04b: the omega dev CLI's own execArgv and NODE_OPTIONS, checked before the server or any worker starts. */
export function validateCliStartup(execArgv: readonly string[], nodeOptions: string | undefined): StartupOptionProfile {
  return validateStartup({
    stage: "cli-start", inheritedExecArgv: execArgv, explicitExecArgv: [], inheritedNodeOptions: nodeOptions,
    suppliedNodeOptions: undefined, effectiveNodeOptions: nodeOptions
  });
}

/**
 * One environment slot's value as Node would read it: undefined when unset, refused when Windows' case-insensitive
 * names leave more than one spelling (fork's choice among them is not something to guess).
 */
export function startupEnvironmentValue(env: NodeJS.ProcessEnv, name: string, stage: StartupStage, source: StartupSource,
  platform: NodeJS.Platform = process.platform): string | undefined {
  const found: string[] = [];
  for (const key in env) {
    if (env[key] === undefined) continue;
    if (platform === "win32" ? key.toUpperCase() === name : key === name) found.push(key);
  }
  if (found.length > 1) throw refuse("STARTUP_INPUT_AMBIGUOUS", { stage, source, nodeOptions: true }, name);
  return found.length === 0 ? undefined : env[found[0]!];
}

/**
 * The reusable L04b preflight for the omega dev CLI process itself. A preload the launcher injected has already run by
 * the time this executes (disclosed residual); this refuses to go on to start the server or any worker.
 */
export function assertOmegaDevCliStartup(): StartupOptionProfile {
  return validateCliStartup(process.execArgv, startupEnvironmentValue(process.env, "NODE_OPTIONS", "cli-start", "process.NODE_OPTIONS"));
}
