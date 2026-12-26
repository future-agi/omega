import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { typeScriptSyntaxFault } from "./typescript-syntax.js";
import { BRIDGE_MAX_VARIABLES, bridgeVariableProblem, type BridgeSource } from "@omega/studio-adapter-bridge";
import { regExpTest } from "../own-fields.js";
import { resolveInstalledRuntime, withinRoot } from "../worker/installed-runtime.js";
import { isJsonObject, isStudioForeignSourcePath, parseStudioProjectManifest, STUDIO_ENTRY_ID_PATTERN, STUDIO_PROJECT_MANIFEST_FILE, studioHostEnvNameClass, studioProjectEnvNameProblem, type StudioProjectManifest } from "@omega/studio-protocol";
import { describeLangGraph, langGraphAuthProblems, langGraphUnsupportedKeyProblem, langGraphCheckpointerTTL, langGraphCheckpointerValid, langGraphEmbedIsPath, langGraphHttpApp, langGraphModuleSpec, langGraphStoreEmbed, PYTHON_BUILD_KEYS, pythonBuildKeyProblem, pythonVersionProblem, validLangGraphStoreTTL, type ForeignGraphDescriptor } from "../langgraph/config.js";
import { parseLangGraphHttp } from "../langgraph/http-config.js";
import { explicitExportRequired, invalidLangGraphEnv, LangGraphRefusal, langGraphEnvInputRefusal, notRunnableModule, typeScriptInvalid, unreadableConfig, skippedConfig, skippedConfigLine, unsupportedDependencies, unsupportedNodeVersion, unsupportedSetting, noRunnableGraph, unreadableFile, unusableGraph, mixedLanguageGraphs, type UnusableGraph } from "./langgraph-refusal.js";
import type { StudioSkippedConfig } from "@omega/studio-protocol";
import { readLangGraphDotenv } from "./langgraph-dotenv.js"; import { isAgentAddress } from "./env.js";
const relativeTo = (root: string, file: string): string => `./${path.relative(root, file).split(path.sep).join("/")}`;
export type { ForeignGraphDescriptor } from "../langgraph/config.js";
/** Resolved project root, parsed Studio manifest and graph descriptions read from foreign-source metadata. */
export interface ForeignSources { readonly root: string; readonly manifest: StudioProjectManifest; readonly graphs: readonly ForeignGraphDescriptor[] }
/** Reads only JSON metadata; pointers cannot authorize reads outside the project. */
export function readForeignSources(location: string): ForeignSources {
  const root = realpathSync(path.dirname(path.resolve(location)));
  const input = path.join(root, path.basename(location));
  const read = (file: string): unknown => {
    const resolved = realpathSync(file);
    if (!isStudioForeignSourcePath(relativeTo(root, resolved))) throw new Error("Foreign sources must stay inside the project.");
    try { return readProjectJson(resolved); }
    catch { throw new Error(`${path.basename(file)} is not valid JSON.`); }
  };
  const raw = read(input);
  const manifest = parseStudioProjectManifest(path.basename(input) === STUDIO_PROJECT_MANIFEST_FILE ? raw : { entries: [], foreignSources: [{ format: "langgraph", path: relativeTo(root, input) }] });
  const graphs = (manifest.foreignSources ?? []).flatMap((source) => {
    const file = path.resolve(root, source.path);
    return describeLangGraph(file === input ? raw : read(file), path.basename(file)).map((graph) => ({ ...graph, module: relativeTo(root, path.resolve(path.dirname(file), graph.module)) }));
  });
  return { root, manifest, graphs };
}

// Captured exec: a captured test would still look up the mutable exec method.
const entryIdExec = RegExp.prototype.exec.bind(STUDIO_ENTRY_ID_PATTERN);
const graphModuleExec = RegExp.prototype.exec.bind(/\.(?:m?js|m?ts|cts)$/);
const typeScriptModuleExec = RegExp.prototype.exec.bind(/\.[cm]?ts$/);
const pythonModuleExec = RegExp.prototype.exec.bind(/\.py$/iu);
const ownString = (value: unknown, key: string): string | undefined => {
  if (!isJsonObject(value) || !Object.hasOwn(value, key)) return undefined;
  const field: unknown = value[key];
  return typeof field === "string" ? field : undefined;
};
export interface LangGraphSelection { readonly config: string; readonly module: string; readonly export: string; readonly id: string }
/** A Python langgraph.json `http.app`: the checked module file and export, and its uvicorn `module:attr` reference. */
export interface LangGraphHttpApp { readonly config: string; readonly module: string; readonly export: string; readonly app: string }
/** The Python discovery command first starts Node; its own and the native loader's env run before Python validation. */
export function pythonBridgeRuntimeVariableProblem(name: string): string | undefined {
  // PATH also selects the bare `node` executable in the bridge command when the shell did not provide one.
  return regExpTest(/^(?:NODE_|LD_|DYLD_|OPENSSL_|PATH$|GCONV_PATH$)/i, name)
    ? `${name}; code-loading runtime variables are not supported by the automatic Python bridge`
    : undefined;
}
/**
 * The variables a dotenv `env` string names, for the same staging as an inline map. Errors name the file, a key or a
 * line, never a value.
 */
function dotenvVariables(root: string, setting: string): Readonly<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  for (const { key, value, line } of readLangGraphDotenv(root, setting)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) === false) throw new Error(`LangGraph env file line ${line} names a variable that is not a valid name.`);
    const problem = pythonBridgeRuntimeVariableProblem(key);
    if (problem !== undefined) throw new Error(`LangGraph env file refuses ${problem}.`);
    if (bridgeVariableProblem(key) !== undefined || /^(?:PYTHON|FI_|OMEGA_)/i.test(key)) throw new Error(`LangGraph env file line ${line} sets ${key}, which the automatic Python bridge does not accept.`);
    const reserved = isAgentAddress(key) ? undefined : studioProjectEnvNameProblem(key);
    if (reserved !== undefined) throw new Error(`LangGraph env file refuses ${reserved}.`);
    if (value.length > 65536) throw new Error(`LangGraph env file ${key} is too long.`);
    entries.push([key, value]);
  }
  if (entries.length > BRIDGE_MAX_VARIABLES) throw new Error(`LangGraph env file sets more than ${BRIDGE_MAX_VARIABLES} variables.`);
  const values = Object.fromEntries(entries);
  // The same limits as the manifest's own env map.
  try { parseAsManifestEnv(values); } catch { throw new Error("LangGraph env file holds a variable the manifest env rules refuse."); }
  return Object.freeze(values);
}

/** Throws where the manifest's own env map would, but for the names of addresses, which only that map refuses (isAgentAddress). */
function parseAsManifestEnv(env: Readonly<Record<string, unknown>>): void {
  parseStudioProjectManifest({ entries: [], env: Object.fromEntries(Object.entries(env).map(([name, value], at) => [isAgentAddress(name) ? `ADDRESS_${at}` : name, value])) });
}

function inlineLangGraphEnv(setting: unknown): Readonly<Record<string, string>> | undefined {
  if (!isJsonObject(setting)) return undefined;
  // Name host variables before checking the rest of the map; a malformed name is not a host name.
  for (const name of Object.keys(setting)) {
    const problem = pythonBridgeRuntimeVariableProblem(name);
    if (problem !== undefined) throw new Error(`LangGraph inline env refuses ${problem}.`);
    if (studioHostEnvNameClass(name) === "malformed") continue;
    const reserved = isAgentAddress(name) ? undefined : studioProjectEnvNameProblem(name);
    if (reserved !== undefined) throw new Error(`LangGraph inline env refuses ${reserved}.`);
  }
  try { parseAsManifestEnv(setting); } catch { return undefined; }
  const values = setting as Readonly<Record<string, string>>;
  const names = Object.keys(values);
  if (names.length > BRIDGE_MAX_VARIABLES || names.some((name) => bridgeVariableProblem(name) !== undefined || /^PYTHON/i.test(name))
    || Object.values(values).some((value) => value.includes("\u0000"))) return undefined;
  return values;
}

/**
 * Execution eligibility only; the selected module is imported by the trusted child, never here. `nodeRefusals: "skip"`
 * (a langgraph.json no manifest names) leaves a JavaScript config Studio cannot run unselected instead of refusing it.
 */
export function importedLangGraphBridge(
  location: string, sources: StudioProjectManifest["foreignSources"], nodeRefusals: "throw" | "skip" = "throw",
  /** Told why a JavaScript langgraph.json was skipped (`nodeRefusals: "skip"` only). */
  onSkipped?: (skipped: StudioSkippedConfig, graph?: RefusedGraph) => void,
  /** `langgraph.json` settings the caller accepts although Omega does not run them (a control plane that translates them). */
  acceptedSettings: readonly string[] = [],
  /** Optional trusted Omega runtime root override (for tests). */
  trustedRoot?: string
): {
  bridge: BridgeSource; selection?: LangGraphSelection;
  /** A JavaScript config with several graphs: one bridge and one selection per runnable graph, in the order written (`bridge` and `selection` are the first). */
  bridges?: readonly BridgeSource[]; selections?: readonly LangGraphSelection[];
  /** The graphs of a JavaScript config that cannot run while others can, each with its own fixed reason and fix (`skip` only). */
  refused?: readonly RefusedGraph[];
  inlineEnv?: Readonly<Record<string, string>>; httpApp?: LangGraphHttpApp;
  /** `checkpointer.ttl` mapped onto omega serve's thread sweep (Python bridge only). */
  threadTtl?: { readonly ttlMinutes: number; readonly sweepMinutes: number };
} | undefined {
  if (!sources?.length) return undefined;
  if (sources.length !== 1 || sources[0]!.format !== "langgraph") throw new Error("LangGraph execution requires one foreign source.");
  const root = realpathSync(location);
  const fileInside = (file: string): string => {
    if (!withinRoot(root, file) || realpathSync(file) !== file || !statSync(file).isFile()) throw new Error(`${relativeTo(root, file)} must be a regular file inside the project without symbolic links.`);
    return file;
  };
  // A langgraph.json no manifest names is only a candidate: one Studio cannot read leaves the folder as it was.
  const skip = nodeRefusals === "skip";
  let configFile: string;
  try { configFile = fileInside(path.resolve(root, sources[0]!.path)); }
  catch (error) {
    if (skip) { onSkipped?.(skippedConfig(unreadableFile("langgraph.json is not a regular file inside the project.", "make it a regular file, not a symbolic link"))); return undefined; }
    throw error;
  }
  const config = relativeTo(root, configFile);
  let raw: unknown;
  try { raw = readProjectJson(configFile); }
  catch {
    if (skip) { onSkipped?.(skippedConfig(unreadableFile("langgraph.json is not valid JSON.", "fix its JSON syntax"))); return undefined; }
    throw new Error(`${config} is not valid JSON.`);
  }
  if (!isJsonObject(raw)) {
    if (skip) { onSkipped?.(skippedConfig(unreadableFile("langgraph.json must be a JSON object.", "make its top level an object with a graphs map"))); return undefined; }
    throw new Error(`${config} must be a JSON object.`);
  }
  const graphMap: unknown = Object.hasOwn(raw, "graphs") ? raw.graphs : undefined;
  const targets = isJsonObject(graphMap) ? Object.values(graphMap).map((spec) => typeof spec === "string" ? spec : ownString(spec, "path")) : [];
  if (targets.length > 0 && targets.every((target) => target !== undefined && (langGraphModuleSpec(target) !== undefined
    || pythonModuleExec(target.lastIndexOf(":") > 0 ? target.slice(0, target.lastIndexOf(":")) : target) !== null))) {
    // `webhooks` (LangGraph Platform's webhook URL policy and delivery headers) is not applied: a named refusal, never a project
    // that is accepted and quietly does not run. A langgraph.json no manifest names (`skip`) is only a candidate and stays unselected.
    if (Object.hasOwn(raw, "webhooks") && !skip) throw new Error(langGraphUnsupportedKeyProblem(config, "webhooks"));
    // The Python child reads only the root config; unsupported Python forms stay inspection-only.
    if (config !== "./langgraph.json" || !isJsonObject(graphMap) || targets.length > 64) return undefined;
    if (Object.keys(raw).some((key) => !["graphs", "$schema", "env", "store", "auth", "checkpointer", "http", "python_version"].includes(key) && !(PYTHON_BUILD_KEYS as readonly string[]).includes(key))) return undefined;
    // python_version is metadata the child validates as pythonVersionProblem does; it is not a build key, so the reported build is unchanged.
    if (Object.hasOwn(raw, "python_version") && pythonVersionProblem(raw.python_version) !== undefined) return undefined;
    // langgraph-cli build keys: validated as the child validates them; directories and the pip file are checked on disk, never read.
    for (const key of PYTHON_BUILD_KEYS) {
      if (!Object.hasOwn(raw, key)) continue;
      if (pythonBuildKeyProblem(key, raw[key]) !== undefined) return undefined;
      const localPaths = key === "dependencies" ? (raw[key] as string[]).filter((item) => item.startsWith(".")) : key === "pip_config_file" ? [raw[key] as string] : [];
      for (const local of localPaths) {
        const target = path.resolve(root, local);
        try {
          if (!withinRoot(root, target) || realpathSync(target) !== target || !statSync(target)[key === "dependencies" ? "isDirectory" : "isFile"]()) return undefined;
        } catch { return undefined; }
      }
    }
    if (Object.hasOwn(raw, "http")) {
      // The same parser as describeLangGraph; http.app keeps the train's Python selector rules below.
      const { app: _app, ...rest } = isJsonObject(raw.http) ? raw.http : {};
      try { parseLangGraphHttp(isJsonObject(raw.http) && Object.hasOwn(raw.http, "app") ? rest : raw.http, config); } catch (error) {
        if (skip) return undefined;
        throw error;
      }
    }
    let embed: string | undefined;
    if (Object.hasOwn(raw, "store") && !validLangGraphStoreTTL(raw.store)) {
      try { embed = langGraphStoreEmbed(raw.store); } catch { return undefined; }
    }
    const threadTtl = Object.hasOwn(raw, "checkpointer") ? langGraphCheckpointerTTL(raw.checkpointer) : undefined;
    if (Object.hasOwn(raw, "checkpointer") && !langGraphCheckpointerValid(raw.checkpointer)) return undefined;
    // http.app is served by the agent server's ASGI mount; cors, configurable_headers and disable_* are applied by omega serve.
    const httpApp = isJsonObject(raw.http) && Object.hasOwn(raw.http, "app") ? raw.http.app : undefined;
    const app = httpApp === undefined ? undefined : langGraphHttpApp({ app: httpApp });
    if (httpApp !== undefined && app === undefined) return undefined;
    // omega serve runs a valid auth.path (importedLangGraphAuth); it never changes how graphs run.
    if (Object.hasOwn(raw, "auth") && langGraphAuthProblems(raw.auth, config, graphMap).length > 0) return undefined;
    if (Object.hasOwn(raw, "$schema") && ownString(raw, "$schema") === undefined) return undefined;
    // An inline map is checked here; a dotenv file is read only after every selector check below passes.
    let inlineEnv: Readonly<Record<string, string>> | undefined;
    if (Object.hasOwn(raw, "env") && typeof raw.env !== "string") {
      inlineEnv = inlineLangGraphEnv(raw.env);
      if (inlineEnv === undefined) return undefined;
    }
    const selections: LangGraphSelection[] = [];
    // A graph whose file is not there is refused alone, by the Python child, which names it: the others still open. A config with no
    // graph left is refused here, as before.
    const absent: Error[] = [];
    const exists = (file: string): boolean => { try { lstatSync(file); return true; } catch { return false; } };
    const localFolders = (Array.isArray(raw.dependencies) ? raw.dependencies as string[] : []).filter((item) => item.startsWith(".")).map((item) => path.resolve(root, item));
    // A graph that cannot run as it is written: the reason names it.
    const unusable = (id: string, kind: UnusableGraph): undefined => { if (skip) onSkipped?.(skippedConfig(unusableGraph(id, kind))); return undefined; };
    for (const id of Object.keys(graphMap)) {
      if (entryIdExec(id) === null) return unusable(id, "name");
      // LangGraph's { "path", "description" } graph object selects as its path does; the child reads the description.
      const spec: unknown = graphMap[id];
      if (isJsonObject(spec) && (Object.keys(spec).some((key) => key !== "path" && key !== "description")
        || (Object.hasOwn(spec, "description") && (typeof spec.description !== "string" || spec.description.trim() === ""
          || spec.description.length > 4096)))) return unusable(id, "object");
      const target = typeof spec === "string" ? spec : ownString(spec, "path");
      if (target === undefined) return undefined;
      const moduleSpec = langGraphModuleSpec(target);
      if (moduleSpec !== undefined) {
        // `module.path:attr`: a package's __init__.py first, as Python's finder does, else the module file; only inside the root: the
        // project, its src folder, then each local dependency and its src folder (the child's registry.py _module_file).
        const file = [root, ...localFolders].flatMap((folder) => [folder, path.join(folder, "src")]).map((folder) => path.join(folder, ...moduleSpec.parts))
          .flatMap((stem) => [path.join(stem, "__init__.py"), `${stem}.py`]).find(exists);
        if (file === undefined) {
          absent.push(new Error(`langgraph.json graphs.${id}: module ${moduleSpec.parts.join(".")} was not found inside the project.`));
          continue;
        }
        selections.push({ config, module: relativeTo(root, file), export: moduleSpec.export, id });
        continue;
      }
      const colon = target.indexOf(":");
      if (colon <= 0 || colon !== target.lastIndexOf(":")) return unusable(id, "export");
      // LangGraph reads "agent/graph.py" from the project folder as it does "./agent/graph.py".
      const written = target.slice(0, colon), selectedModule = written.startsWith("./") || written.startsWith("/") ? written : `./${written}`;
      const exported = target.slice(colon + 1);
      if (exported.startsWith("_") || pythonIdentifierExec(exported) === null) return unusable(id, "export");
      // A folder or a file can have any plain name ("./my-agents/tutor.py"): the child loads by its path what no import can name.
      if (!selectedModule.startsWith("./") || !selectedModule.endsWith(".py") || !selectedModule.slice(2, -3).split("/").every(plainPathPart)
        || selectedModule === "./__init__.py") return unusable(id, "path");
      if (!exists(path.resolve(root, selectedModule))) {
        absent.push(new Error(`langgraph.json graphs.${id}: ${selectedModule} was not found inside the project.`));
        continue;
      }
      selections.push({ config, module: selectedModule, export: exported, id });
    }
    // Unsupported collections stay inspection-only regardless of selector order or missing files.
    // The child additionally validates every Python selector before importing any selected module.
    if (selections.length === 0 && absent[0] !== undefined) throw absent[0];
    for (const selection of selections) fileInside(path.resolve(root, selection.module));
    // A provider string names no file: the Python child resolves it when the Store opens.
    if (embed !== undefined && langGraphEmbedIsPath(embed)) fileInside(path.resolve(root, embed.split(":")[0]!));
    if (app !== undefined) {
      try {
        const file = fileInside(path.resolve(root, app.module));
        // As the child's selector check: no package initializer on the way is a symbolic link either.
        for (let directory = path.dirname(file); directory !== root; directory = path.dirname(directory)) {
          if (lstatSync(path.join(directory, "__init__.py"), { throwIfNoEntry: false })?.isSymbolicLink() === true) throw new Error();
        }
      } catch { throw new Error(`${app.module} must be a regular file inside the project without symbolic links.`); }
    }
    if (typeof raw.env === "string") inlineEnv = dotenvVariables(root, raw.env);
    const selection = selections.length === 1 && absent.length === 0 ? selections[0] : undefined;
    // A collection has one discovery transport, but no single selected-graph identity.
    // Inline env applies to the one discovery child, for a single graph or a collection.
    const env = { ...(inlineEnv === undefined ? {} : { inlineEnv }), ...(threadTtl === undefined ? {} : { threadTtl }), ...(app === undefined ? {} : { httpApp: { config, ...app } }) };
    return selection === undefined ? { ...env, bridge: { ...pythonDiscoveryBridge(root, "python-discovery", trustedRoot), env: Object.keys(inlineEnv ?? {}) } }
      : { selection, ...env, bridge: { ...pythonDiscoveryBridge(root, selection.id, trustedRoot), env: Object.keys(inlineEnv ?? {}) } };
  }
  let outcome: NodeGraphOutcome;
  try { outcome = nodeLangGraphSelections(root, configFile, config, raw, graphMap, fileInside, acceptedSettings, skip); }
  catch (error) {
    // Env input errors are explicit for both bridge languages, including a missing dotenv file.
    if (error instanceof LangGraphRefusal && (error.kind === "env_input" || (!skip && (error.kind === "node_version" || error.kind === "env_shape")))) {
      throw new Error(skippedConfigLine(skippedConfig(error)));
    }
    if (skip) { onSkipped?.(skippedConfig(error)); return undefined; }
    throw error;
  }
  if (outcome.selections.length === 0) {
    // Nothing runs: every graph's own refusal is recorded, so no graph's reason is lost behind another's.
    // With several graphs the reason says which graph it is about.
    for (const refused of outcome.refused) onSkipped?.(outcome.refused.length === 1 ? refused.skipped : { ...refused.skipped, reason: `Graph ${refused.id}: ${refused.skipped.reason}` }, refused);
    return undefined;
  }
  const trusted = trustedRoot ?? resolveInstalledRuntime(import.meta.url, fileURLToPath(import.meta.url)).installedRuntimeRoot;
  let runtime: string | undefined;
  for (const relative of NODE_BRIDGE_RUNTIME_PATHS) {
    try {
      const candidate = realpathSync(path.join(trusted, relative));
      if (withinRoot(trusted, candidate) && statSync(candidate).isFile()) {
        runtime = candidate;
        break;
      }
    } catch { /* Only installed, contained runtime files are eligible. */ }
  }
  if (runtime === undefined) throw new Error("The installed Node bridge runtime is missing; build or reinstall Omega.");
  const env = Object.keys(outcome.inlineEnv ?? {});
  const bridges = outcome.selections.map((selection): BridgeSource => ({ id: selection.id, module: config, argv: ["node", runtime!, "--langgraph", selection.id, selection.module, selection.export], cwd: root, env }));
  const selection = outcome.selections[0]!, bridge = bridges[0]!;
  return {
    selection, bridge,
    ...(outcome.selections.length === 1 && outcome.refused.length === 0 ? {} : { bridges, selections: outcome.selections }),
    ...(outcome.refused.length === 0 ? {} : { refused: outcome.refused }),
    ...(outcome.inlineEnv === undefined ? {} : { inlineEnv: outcome.inlineEnv })
  };
}

/** What omega serve runs for a root langgraph.json `auth.path`: the module, its export and the trusted worker script. */
export interface LangGraphAuthSelection {
  readonly config: string; readonly module: string; readonly export: string;
  /** The installed bridge's omega_bridge/langgraph_auth.py, never a project file. */
  readonly worker: string;
  /** The langgraph.json inline env the Python bridge child also gets. */
  readonly inlineEnv?: Readonly<Record<string, string>>;
}
/**
 * The `auth.path` of the root langgraph.json that executes as Python graphs, or undefined when it declares none (or the file is missing). Throws
 * when it declares one that cannot run: the same selector rules as a Python graph (`./pkg/module.py:export`, public
 * identifiers, a regular file inside the project without symbolic links), on a config the Python bridge executes.
 */
export function importedLangGraphAuth(location: string, trustedRoot?: string): LangGraphAuthSelection | undefined {
  const root = realpathSync(location);
  const configFile = path.join(root, "langgraph.json");
  let raw: unknown;
  try { raw = readProjectJson(configFile); }
  catch (error) {
    // Only a missing file declares no auth; any other read or parse failure must not silently drop a declared auth.
    if (typeof error === "object" && error !== null && Object.hasOwn(error, "code") && (error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error instanceof SyntaxError ? new SyntaxError(`./langgraph.json is not valid JSON: ${jsonReason(error)}`) : error;
  }
  if (!isJsonObject(raw) || !Object.hasOwn(raw, "auth")) return undefined;
  const problems = langGraphAuthProblems(raw.auth, "./langgraph.json", Object.hasOwn(raw, "graphs") ? raw.graphs : undefined);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const executed = importedLangGraphBridge(root, [{ format: "langgraph", path: "./langgraph.json" }], "skip", undefined, [], trustedRoot);
  if (executed === undefined || !isPythonDiscoveryBridge(executed.bridge)) throw new Error("./langgraph.json auth runs only with Python graphs the bridge executes.");
  const target = ownString(raw.auth, "path")!;
  const colon = target.indexOf(":");
  const module = target.slice(0, colon), exported = target.slice(colon + 1);
  const parts = module.slice(2, -3).split("/");
  if (colon !== target.lastIndexOf(":") || exported.startsWith("_") || pythonIdentifierExec(exported) === null ||
    parts.some((part) => pythonIdentifierExec(part) === null) || module === "./__init__.py") {
    throw new Error("./langgraph.json auth.path must name ./path/to/module.py:export with public Python identifiers.");
  }
  const file = path.resolve(root, module);
  if (!withinRoot(root, file) || !existsSync(file) || realpathSync(file) !== file || !statSync(file).isFile()) {
    throw new Error(`${module} must be a regular file inside the project without symbolic links.`);
  }
  const trusted = trustedRoot ?? resolveInstalledRuntime(import.meta.url, fileURLToPath(import.meta.url)).installedRuntimeRoot;
  for (const relative of PYTHON_BRIDGE_AUTH_WORKER_PATHS) {
    try {
      const worker = realpathSync(path.join(trusted, relative));
      if (withinRoot(trusted, worker) && statSync(worker).isFile()) {
        return { config: "./langgraph.json", module, export: exported, worker, ...(executed.inlineEnv === undefined ? {} : { inlineEnv: executed.inlineEnv }) };
      }
    } catch { /* Only installed, contained runtime files are eligible. */ }
  }
  throw new Error(PYTHON_BRIDGE_MISSING_MESSAGE);
}

/** A graph of a JavaScript langgraph.json that cannot run. `typo`: langgraph.json is right, and the graph's own file does not compile. */
export interface RefusedGraph { readonly id: string; readonly skipped: StudioSkippedConfig; readonly typo: boolean }
interface NodeGraphOutcome {
  readonly selections: LangGraphSelection[];
  readonly refused: RefusedGraph[];
  readonly inlineEnv?: Readonly<Record<string, string>>;
}
/**
 * The graphs a JavaScript langgraph.json selects, each its own entry named by its graph id. A setting or dependency Omega
 * does not run refuses the whole file (throws); a graph that cannot run is refused alone, so the others still open
 * (`skip`), or throws as before when a manifest names the file.
 */
function nodeLangGraphSelections(
  root: string, configFile: string, config: string, raw: Record<string, unknown>, graphMap: unknown, fileInside: (file: string) => string,
  acceptedSettings: readonly string[] = [], skip: boolean
): NodeGraphOutcome {
  const atRoot = path.dirname(configFile) === root;
  // The bundler excludes the dotenv file referenced by the root langgraph.json.
  const allowed = ["graphs", "$schema", "dependencies", "http", ...(config === "./langgraph.json" ? ["env", "node_version"] : [])];
  for (const key of Object.keys(raw)) {
    // `langgraph new` writes image_distro into every project. It and api_version shape only the image LangGraph's own platform
    // builds, and Omega builds none from them: a value langgraph-cli takes is left aside, as for a Python project.
    if ((key === "image_distro" || key === "api_version") && pythonBuildKeyProblem(key, raw[key]) === undefined) continue;
    if (!allowed.includes(key) && !acceptedSettings.includes(key)) throw unsupportedSetting(key);
  }
  if (Object.hasOwn(raw, "dependencies") && (!atRoot || !Array.isArray(raw.dependencies) || raw.dependencies.length !== 1 || raw.dependencies[0] !== ".")) throw unsupportedDependencies();
  if (Object.hasOwn(raw, "node_version") && !acceptedSettings.includes("node_version")) {
    const version = raw.node_version;
    const major = typeof version === "number" ? String(version) : typeof version === "string" ? version.trim() : "";
    if (major !== "20" && major !== "22") throw unsupportedNodeVersion(major);
  }
  const env = Object.hasOwn(raw, "env") && !acceptedSettings.includes("env") ? raw.env : undefined;
  let inlineEnv: Readonly<Record<string, string>> | undefined;
  if (env !== undefined && typeof env !== "string") {
    try { inlineEnv = inlineLangGraphEnv(env); } catch (error) { throw langGraphEnvInputRefusal(error, false); }
    if (inlineEnv === undefined) throw invalidLangGraphEnv();
  }
  const graphs = describeLangGraph(raw, config);
  if (graphs.length === 0) throw unreadableConfig();
  if (graphs.some((graph) => pythonModuleExec(String(graph.module)) !== null)) throw mixedLanguageGraphs();
  const outcome: NodeGraphOutcome = { selections: [], refused: [] };
  for (const graph of graphs) {
    try { outcome.selections.push(nodeGraphSelection(root, configFile, config, graph, graphMap, fileInside)); }
    catch (error) {
      if (!skip) throw error;
      outcome.refused.push({ id: graph.id, skipped: skippedConfig(error), typo: error instanceof LangGraphRefusal && error.kind === "syntax" });
    }
  }
  if (outcome.selections.length > 0 && typeof env === "string") {
    try { inlineEnv = dotenvVariables(root, env); } catch (error) { throw langGraphEnvInputRefusal(error, true); }
  }
  return inlineEnv === undefined ? outcome : { ...outcome, inlineEnv };
}

function nodeGraphSelection(
  root: string, configFile: string, config: string, graph: ForeignGraphDescriptor, graphMap: unknown, fileInside: (file: string) => string
): LangGraphSelection {
  const spec: unknown = isJsonObject(graphMap) && Object.hasOwn(graphMap, graph.id) ? graphMap[graph.id] : undefined;
  const target = typeof spec === "string" ? spec : ownString(spec, "path");
  const exported = ownString(graph, "export");
  if (target === undefined || target.lastIndexOf(":") <= 0 || exported === undefined || entryIdExec(exported) === null) throw explicitExportRequired(target);
  if (graphModuleExec(ownString(graph, "module") ?? "") === null) throw notRunnableModule(String(graph.module));
  const file = fileInside(path.resolve(path.dirname(configFile), graph.module));
  // The trusted Node child compiles TypeScript in memory with the same esbuild options; the graph module's own syntax is checked here so a broken file is a recorded refusal.
  const fault = typeScriptModuleExec(file) === null ? undefined : typeScriptSyntaxFault(file, readFileSync(file, "utf8"));
  if (fault !== undefined) throw typeScriptInvalid(String(graph.module), fault.line);
  return { config, module: relativeTo(root, file), export: graph.export, id: graph.id };
}

// Never copied from project JSON: explicit bridge sources always name their manifest instead.
const PYTHON_DISCOVERY = "omega:python-discovery";
export function isPythonDiscoveryBridge(source: BridgeSource): boolean { return source.module === PYTHON_DISCOVERY; }
const PYTHON_EXCLUDED = new Set(["venv", "env", "node_modules", "__pycache__", "build", "dist", "tests"]);
const PYTHON_IDENTIFIER = /^[_\p{ID_Start}][\p{ID_Continue}]*$/u;
// Capture exec itself: a captured test would still look up the mutable exec method.
const pythonIdentifierExec = RegExp.prototype.exec.bind(PYTHON_IDENTIFIER);
const outsideNameExec = RegExp.prototype.exec.bind(/[\\/:\u0000-\u001f\u007f]/u);
/** A folder or a file of a graph's path, as the Python child takes one (registry.py _path_part): never a step out of the project. */
const plainPathPart = (part: string): boolean => part !== "" && part !== "." && part !== ".." && part.length <= 255 && outsideNameExec(part) === null;
const PYTHON_BRIDGE_LAUNCHER_PATHS = [
  "packages/studio-adapter-bridge/dist/runtimes.js",
  "@omega/studio-adapter-bridge/dist/runtimes.js",
  "node_modules/@omega/studio-adapter-bridge/dist/runtimes.js",
  "python-bridge/runtimes.js"
] as const;

const PYTHON_BRIDGE_AUTH_WORKER_PATHS = [
  "packages/studio-adapter-bridge/dist/omega_bridge/langgraph_auth.py",
  "@omega/studio-adapter-bridge/dist/omega_bridge/langgraph_auth.py",
  "node_modules/@omega/studio-adapter-bridge/dist/omega_bridge/langgraph_auth.py",
  "python-bridge/omega_bridge/langgraph_auth.py"
] as const;

const PYTHON_BRIDGE_MISSING_MESSAGE =
  "The installed Python bridge runtime is missing (expected python-bridge/runtimes.js or @omega/studio-adapter-bridge/dist/runtimes.js inside the Omega installation). Reinstall Omega, or in a source checkout run pnpm --filter @omega/studio-adapter-bridge build.";

/** Candidate files only, not SDK detection or readiness. Python owns AST selection and all project imports. */
export function discoverPythonBridge(location: string, trustedRoot?: string): BridgeSource | undefined {
  const root = realpathSync(location);
  const files = readdirSync(root, { withFileTypes: true });
  if (files.some((file) => file.name === "langgraph.json")) return undefined;
  const candidate = (directory: string, nested: boolean): boolean => {
    let entries: typeof files;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error: unknown) {
      if (nested && error instanceof Error && ["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
    return entries.some((file) => {
      if (file.name.startsWith(".") || file.isSymbolicLink()) return false;
      if (file.isDirectory()) return !PYTHON_EXCLUDED.has(file.name) && pythonIdentifierExec(file.name) !== null && candidate(path.join(directory, file.name), true);
      if (!file.isFile() || !file.name.endsWith(".py")) return false;
      const name = file.name.slice(0, -3);
      return pythonIdentifierExec(name) !== null && name !== "conftest" && !name.startsWith("test_") && !name.endsWith("_test") && (nested || name !== "__init__");
    });
  };
  if (!candidate(root, false)) return undefined;
  // An Omega with no Python bridge runtime at all serves a folder whose scripts are
  // not a Python project, such as the folder someone ran `omega chat` in (pythonProjectWithoutRuntime).
  if (pythonProjectWithoutRuntime(root, trustedRoot) === false) return undefined;
  return pythonDiscoveryBridge(root, "python-discovery", trustedRoot);
}

function pythonDiscoveryBridge(root: string, id = "python-discovery", trustedRoot?: string): BridgeSource {
  // Use the existing validated workspace/staged/package root, never a bare package lookup or project path.
  const trusted = trustedRoot ?? resolveInstalledRuntime(import.meta.url, fileURLToPath(import.meta.url)).installedRuntimeRoot;
  let runtime: string | undefined;
  for (const relative of PYTHON_BRIDGE_LAUNCHER_PATHS) {
    try {
      const target = realpathSync(path.join(trusted, relative));
      if (withinRoot(trusted, target) && statSync(target).isFile()) { runtime = target; break; }
    } catch { /* Missing or escaping candidates never authorize project or registry resolution. */ }
  }
  if (runtime === undefined) throw new Error(PYTHON_BRIDGE_MISSING_MESSAGE);
  return { id, module: PYTHON_DISCOVERY, argv: ["node", runtime], cwd: root, env: [] };
}

const NODE_DISCOVERY = "omega:node-discovery";
const NODE_BRIDGE_RUNTIME_PATHS = [
  "packages/studio-adapter-bridge/dist/node_runtime/runtime.mjs",
  "@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs",
  "node_modules/@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs",
  "node_runtime/runtime.mjs"
] as const;
export function isNodeDiscoveryBridge(source: BridgeSource): boolean { return source.module === NODE_DISCOVERY; }
const JAVASCRIPT_LAUNCHERS = /^(node|nodejs|bun|deno|npx|pnpm|npm|yarn|tsx)(\.exe|\.cmd)?$/i;
/** A bridge process that runs JavaScript (the Node discovery bridge, or an explicit bridge started by a JavaScript launcher): `--debug-port` is for Python bridges only and never goes to it. */
export function isJavaScriptBridge(source: BridgeSource): boolean {
  // The Python discovery bridge is itself started by a Node launcher (runtimes.js), so the launcher alone proves nothing there.
  if (isPythonDiscoveryBridge(source)) return false;
  return isNodeDiscoveryBridge(source) || JAVASCRIPT_LAUNCHERS.test(path.win32.basename(source.argv[0] ?? ""));
}
/** The Node runtime that comes with Omega, started by discovery or for a graph of langgraph.json; never a command that a manifest names. */
export function isOwnNodeRuntime(source: BridgeSource): boolean {
  return isNodeDiscoveryBridge(source) || (source.argv[0] === "node" && source.argv[2] === "--langgraph" && path.basename(source.argv[1] ?? "") === "runtime.mjs");
}
const NODE_EXCLUDED = new Set([...PYTHON_EXCLUDED, "test", "spec", "__tests__"]);
/** Candidate metadata only; the trusted child owns SDK selection and project imports. */
export function discoverNodeBridge(location: string, trustedRoot?: string): BridgeSource | undefined {
  const root = realpathSync(location);
  const files = readdirSync(root, { withFileTypes: true });
  if (files.some((file) => file.name === "langgraph.json")) return undefined;
  const candidate = (directory: string, nested: boolean): string | undefined => {
    let entries: typeof files;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error: unknown) {
      if (nested && error instanceof Error && ["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
    for (const file of entries) {
      if (file.name.startsWith(".") || file.isSymbolicLink()) continue;
      if (file.isDirectory()) {
        const found = NODE_EXCLUDED.has(file.name) ? undefined : candidate(path.join(directory, file.name), true);
        if (found !== undefined) return found;
      } else if (file.isFile() && /\.(?:m?js|m?ts)$/.test(file.name) && !/\.(?:d|test|spec)\.(?:m?js|m?ts)$/.test(file.name)) return path.join(directory, file.name);
    }
    return undefined;
  };
  const script = candidate(root, false);
  if (script === undefined) return undefined;
  const trusted = trustedRoot ?? resolveInstalledRuntime(import.meta.url, fileURLToPath(import.meta.url)).installedRuntimeRoot;
  let runtime: string | undefined, present = false;
  for (const relative of NODE_BRIDGE_RUNTIME_PATHS) {
    present ||= lstatSync(path.join(trusted, relative), { throwIfNoEntry: false }) !== undefined;
    try {
      const target = realpathSync(path.join(trusted, relative));
      if (withinRoot(trusted, target) && statSync(target).isFile()) { runtime = target; break; }
    } catch { /* Missing or escaping candidates never authorize project or registry resolution. */ }
  }
  if (runtime === undefined) {
    // An Omega with no Node bridge runtime at all (a checkout before its build, an incomplete install) serves a folder whose scripts are
    // not a Node agent project, such as the folder someone ran `omega chat` in: discovery asks for the bridge only for a
    // project whose package.json depends on an SDK the bridge runs, or that holds node_modules. A runtime path that is there
    // but refused (an escaping link, a directory) is refused for every folder.
    const asked = present ? undefined : nodeProjectOf(root);
    if (!present && asked === undefined) return undefined;
    throw nodeBridgeMissing(relativeTo(root, script), asked, present);
  }
  return { id: "node-discovery", module: NODE_DISCOVERY, argv: ["node", runtime], cwd: root, env: [] };
}

/** The files that make a folder a Python project; a folder with none asks for no Python bridge from an Omega that has no runtime. */
export const PYTHON_PROJECT_FILES: readonly string[] = ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile", ".venv", "venv"];
/**
 * False when the trusted root holds no Python bridge runtime path at all and the folder is no Python project (none of
 * PYTHON_PROJECT_FILES): discovery then asks for no bridge. Otherwise true, and pythonDiscoveryBridge resolves or refuses as it does.
 */
function pythonProjectWithoutRuntime(root: string, trustedRoot?: string): boolean {
  const trusted = trustedRoot ?? resolveInstalledRuntime(import.meta.url, fileURLToPath(import.meta.url)).installedRuntimeRoot;
  const present = PYTHON_BRIDGE_LAUNCHER_PATHS
    .some((relative) => lstatSync(path.join(trusted, relative), { throwIfNoEntry: false }) !== undefined);
  return present || PYTHON_PROJECT_FILES.some((name) => lstatSync(path.join(root, name), { throwIfNoEntry: false }) !== undefined);
}

/** The npm packages the Node bridge runs agents of (its adapters' IMPORT_ROOTS, bridge-runtime-node adapters/*). */
export const NODE_BRIDGE_SDKS: readonly string[] = ["@anthropic-ai/claude-agent-sdk", "@langchain/langgraph", "@mastra/core", "ai"];

/** What makes the folder a Node agent project: the bridge SDK its package.json depends on, or its node_modules; else undefined. */
function nodeProjectOf(root: string): { readonly sdk: string } | { readonly modules: true } | undefined {
  const sdk = nodeBridgeSdkOf(root);
  if (sdk !== undefined) return { sdk };
  return lstatSync(path.join(root, "node_modules"), { throwIfNoEntry: false })?.isDirectory() === true ? { modules: true } : undefined;
}

/** The first Node bridge SDK the project's own package.json depends on, or undefined (no package.json, or none named). */
function nodeBridgeSdkOf(root: string): string | undefined {
  let manifest: unknown;
  try { manifest = readProjectJson(path.join(root, "package.json")); }
  catch { return undefined; }
  const named = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps: unknown = isJsonObject(manifest) && Object.hasOwn(manifest, field) ? manifest[field] : undefined;
    if (isJsonObject(deps)) for (const name of Object.keys(deps)) named.add(name);
  }
  return NODE_BRIDGE_SDKS.find((sdk) => named.has(sdk));
}

/** The code of the refusal a Node agent project gets from an Omega without the Node bridge runtime. */
export const SERVE_NODE_BRIDGE_MISSING = "SERVE_NODE_BRIDGE_MISSING";
/** A setup refusal (`{ kind, code, cause, next }` in `details`): which project file asked for the Node bridge, and the fix. Paths are the project's own, not absolute. */
export class NodeBridgeMissingError extends Error {
  readonly code = SERVE_NODE_BRIDGE_MISSING;
  readonly details: { readonly kind: "setup"; readonly code: typeof SERVE_NODE_BRIDGE_MISSING; readonly cause: string; readonly next: string };
  constructor(cause: string, next: string) {
    super(`${cause} ${next}`);
    this.name = "NodeBridgeMissingError";
    this.details = { kind: "setup", code: SERVE_NODE_BRIDGE_MISSING, cause, next };
  }
}
function nodeBridgeMissing(script: string, asked: { readonly sdk: string } | { readonly modules: true } | undefined, present: boolean): NodeBridgeMissingError {
  const why = asked !== undefined && "sdk" in asked ? `./package.json depends on ${asked.sdk}, so ${script} is served through the Node bridge`
    : asked !== undefined ? `${script} is a script of a Node project (./node_modules), so it is served through the Node bridge` : `${script} is served through the Node bridge`;
  const what = present ? "the Node bridge runtime is missing from this Omega: its runtime file is not a regular file inside the Omega package."
    : "the Node bridge runtime is missing from this Omega, which every complete install carries (a checkout has it after pnpm build).";
  return new NodeBridgeMissingError(`${why}, and ${what}`,
    "Install Omega again the way you installed it, or run pnpm build in a checkout. Or declare the agent in omega.agent.json (omega init writes one), which needs no bridge.");
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { jsonReason } from "./manifest.js";
import { readProjectJson } from "./project-text.js";
