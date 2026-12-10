import path from "node:path";
import { isJsonObject, isStudioForeignSourcePath, STUDIO_ENTRY_ID_PATTERN } from "@omega/studio-protocol";
import { parseLangGraphHttp } from "./http-config.js";

/** Metadata describing a LangGraph graph's id, language, module path, exported name and optional description. */
export interface ForeignGraphDescriptor {
  readonly id: string; readonly language: "node" | "python";
  readonly module: string; readonly export: string; readonly description?: string;
}
const UNSUPPORTED_REASONS: Readonly<Record<string, string>> = {
  auth: "custom authentication (a deployment checks its own bearer token)",
  store: "the LangGraph long-term store",
  checkpointer: "a LangGraph checkpointer (each run starts from its input)",
  http: "a custom HTTP app or route settings",
  ui: "generative UI components (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project)",
  ui_config: "generative UI settings (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project)",
  webhooks: "webhook settings",
  encryption: "custom encryption",
  dockerfile_lines: "extra Dockerfile lines (omega.studio.json's build.systemPackages installs system packages)",
  base_image: "a different base image",
  python_version: "Python graphs", pip_config_file: "Python graphs", pip_installer: "Python graphs", keep_pkg_tools: "Python graphs"
};
/** The one sentence for a langgraph.json key Omega does not apply: it names the key and never a value. */
export function langGraphUnsupportedKeyProblem(display: string, key: string): string {
  return `${display} sets "${key}": ${Object.hasOwn(UNSUPPORTED_REASONS, key) ? UNSUPPORTED_REASONS[key] : "a key this omega does not know"}, which Omega does not apply.`;
}
// Python's keyword.kwlist: the child refuses these as module or export names.
const PYTHON_KEYWORDS = new Set(["False", "None", "True", "and", "as", "assert", "async", "await", "break", "class",
  "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
  "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield"]);
const pythonIdentifier = RegExp.prototype.exec.bind(/^[_\p{XID_Start}][\p{XID_Continue}]*$/u);
/**
 * A `module.path:attr` graph spec, as langgraph-cli reads one (a ref with no "/" and not ending ".py"): its dotted module
 * parts and its public attribute, or undefined for anything else. Pure syntax: no file is read and nothing is imported;
 * the module resolves only inside the project root, where the Python child and the router check it.
 */
export function langGraphModuleSpec(location: string): { readonly parts: readonly string[]; readonly export: string } | undefined {
  const colon = location.indexOf(":");
  if (colon <= 0 || colon !== location.lastIndexOf(":") || location.includes("/") || location.includes("\\") || /\.py:/iu.test(location)) return undefined;
  const parts = location.slice(0, colon).split(".");
  const exported = location.slice(colon + 1);
  if (!parts.every((part) => pythonIdentifier(part) !== null && !PYTHON_KEYWORDS.has(part))) return undefined;
  if (pythonIdentifier(exported) === null || exported.startsWith("_") || PYTHON_KEYWORDS.has(exported)) return undefined;
  return { parts, export: exported };
}
/** A graph location the Python bridge runs: a "./file.py:attr" path or a `module.path:attr` spec. */
export const isPythonGraphLocation = (location: string): boolean => /\.py:[^:]+$/iu.test(location) || langGraphModuleSpec(location) !== undefined;
const matchLocalEmbed = RegExp.prototype.exec.bind(/^\.\/(?:[_\p{XID_Start}][\p{XID_Continue}]*\/)*[_\p{XID_Start}][\p{XID_Continue}]*\.py:(?!_)[\p{XID_Start}][\p{XID_Continue}]*$/u);
/** LangGraph's provider form, "<provider>:<model>": the shape only; the Python child checks langchain's provider table. */
const matchProviderEmbed = RegExp.prototype.exec.bind(/^[a-z][a-z0-9_-]{0,63}:[^\p{C}\p{Z}\s]{1,256}$/u);
/** A store.index.embed that names a file ("path/to/file.py:function"); anything else is a provider string and names none. */
export const langGraphEmbedIsPath = (embed: string): boolean => embed.includes(".py:");
/** Narrow Python Store index settings; filesystem containment is checked before execution. Returns the embed, with "./" added to a path that lacks it. */
export function langGraphStoreEmbed(value: unknown): string {
  const bad = (): never => { throw new Error("store.index requires an embed (a ./file.py:function path or a provider:model string), positive dims and optional string fields."); };
  // One owned Python Store carries both: a valid store.ttl may accompany the index.
  if (!isJsonObject(value) || Object.keys(value).some((key) => key !== "index" && key !== "ttl") || !Object.hasOwn(value, "index")) return bad();
  if (Object.hasOwn(value, "ttl") && !validLangGraphStoreTTL({ ttl: value.ttl })) {
    throw new Error("store.index may be combined only with a valid store.ttl (positive default_ttl minutes up to 52,560,000 and boolean refresh_on_read).");
  }
  const index = value.index;
  if (!isJsonObject(index) || Object.keys(index).some((key) => !["embed", "dims", "fields"].includes(key)) ||
      !Object.hasOwn(index, "embed") || !Object.hasOwn(index, "dims")) return bad();
  // XID_* matches Python's str.isidentifier(); a root ./__init__.py names no module.
  if (typeof index.embed !== "string" || typeof index.dims !== "number" || !Number.isSafeInteger(index.dims) || index.dims <= 0) return bad();
  const isPath = langGraphEmbedIsPath(index.embed);
  // LangGraph reads the "./" of a path as optional.
  const embed = isPath && !index.embed.startsWith("./") ? `./${index.embed}` : index.embed;
  if (isPath ? matchLocalEmbed(embed) === null || embed.startsWith("./__init__.py:") || embed.slice(2).split(/\/|\.py:/u).some((name) => PYTHON_KEYWORDS.has(name))
    : matchProviderEmbed(embed) === null) return bad();
  if (Object.hasOwn(index, "fields") && (!Array.isArray(index.fields) ||
      !index.fields.every((field) => typeof field === "string" && field.trim() !== ""))) return bad();
  return embed;
}
/** 100 years of minutes; mirrors MAX_TTL_MINUTES in sdks/python/omega_bridge/store_ttl.py. */
const LANGGRAPH_MAX_TTL_MINUTES = 52_560_000;
/** Only the owned Python Store TTL contract; unknown store settings stay refused. */
export function validLangGraphStoreTTL(value: unknown): boolean {
  if (!isJsonObject(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "ttl")) return false;
  const ttl = value.ttl;
  return isJsonObject(ttl) && Object.keys(ttl).every((key) => ["default_ttl", "refresh_on_read"].includes(key))
    && (!Object.hasOwn(ttl, "default_ttl") || (typeof ttl.default_ttl === "number" && Number.isFinite(ttl.default_ttl) && ttl.default_ttl > 0 && ttl.default_ttl <= LANGGRAPH_MAX_TTL_MINUTES))
    && (!Object.hasOwn(ttl, "refresh_on_read") || typeof ttl.refresh_on_read === "boolean");
}
/** Keys a Python langgraph.json may add beyond graphs/env/store; mirrors sdks/python/omega_bridge/registry.py `_build_metadata`. */
export const PYTHON_BUILD_KEYS = ["dependencies", "api_version", "image_distro", "pip_config_file", "pip_installer",
  "keep_pkg_tools", "dockerfile_lines", "base_image", "ui", "ui_config"] as const;
const PYTHON_BUILD_KEY_SET: ReadonlySet<string> = new Set(PYTHON_BUILD_KEYS);
const API_VERSION = /^\d+(?:\.\d+)?(?:\.\d+)?(?:(?:\.|)[A-Za-z][0-9A-Za-z]*)?$/u;
const API_VERSION_RANGE = /^(?:~=|>~=)[ \t\n\r\f\v]*(.+)$/u;
const SPECIFIER = String.raw`(?:~=|==|!=|<=|>=|<|>|===)[ \t\n\r\f\v]*[A-Za-z0-9.*+!_-]{1,64}`;
const PEP508_REQUIREMENT = new RegExp(String.raw`^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]{1,128}\])?(?:[ \t\n\r\f\v]*${SPECIFIER}(?:[ \t\n\r\f\v]*,[ \t\n\r\f\v]*${SPECIFIER})*)?$`, "u");
/** A project-relative path as the child checks it lexically: no absolute path, no "..", no backslash or NUL. */
function projectRelative(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\u0000") && !value.includes("\\") &&
    !value.startsWith("/") && !value.split("/").includes("..");
}
const pythonVersionExec = RegExp.prototype.exec.bind(/^([0-9]{1,3})\.([0-9]{1,3})(-[A-Za-z0-9-]{1,32})?$/); // Captured: never the mutable exec method.
/**
 * Why a Python `python_version` is refused, or undefined; the child (registry.py `_CONFIG_KEYS` check) applies the same rule:
 * text of the form `major.minor` with an optional `-suffix` such as `-slim-bookworm`, at least 3.11, and not a bullseye image.
 * It is metadata only; the interpreter is unchanged. It is not a build key: the child's `build` field does not carry it.
 */
export function pythonVersionProblem(value: unknown): string | undefined {
  const match = typeof value === "string" ? pythonVersionExec(value) : null;
  if (typeof value === "string" && match !== null && (Number(match[1]) > 3 || (Number(match[1]) === 3 && Number(match[2]) >= 11)) && !value.includes("bullseye")) return undefined;
  return "python_version must be text such as \"3.12\" or \"3.11-slim\" (major.minor with an optional suffix), at least 3.11, and not a bullseye image.";
}
/** Why a Python build key's value is refused, or undefined; the child (registry.py) validates the same rules. */
export function pythonBuildKeyProblem(key: string, value: unknown): string | undefined {
  const bad = (rule: string): string => `${key} ${rule}`;
  switch (key) {
    case "dependencies": {
      if (!Array.isArray(value) || value.length > 64) return bad("must be a list of at most 64 entries (\".\", a project directory such as \"./libs/shared\", or a PyPI requirement).");
      for (const item of value) {
        if (typeof item !== "string" || item.length === 0 || item.length > 256) return bad("lists an entry that is not text.");
        if (item.startsWith(".") ? !projectRelative(item) : !PEP508_REQUIREMENT.test(item)) {
          return bad(`lists ${JSON.stringify(item)}: a local entry must stay inside the project, and a PyPI entry is a name with optional extras and version specifiers (no URL, VCS ref or marker).`);
        }
      }
      return undefined;
    }
    case "api_version": {
      if (typeof value !== "string" || value.length > 64) return bad("must be text such as \"0.4\".");
      const range = API_VERSION_RANGE.exec(value);
      return API_VERSION.test((range === null ? value : range[1]!.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/gu, "")).split("-")[0]!) ? undefined : bad(`${JSON.stringify(value)} is not major, major.minor or major.minor.patch.`);
    }
    case "image_distro": return value === "debian" || value === "wolfi" || value === "bookworm" ? undefined : bad("must be debian, wolfi or bookworm.");
    case "pip_installer": return value === "auto" || value === "pip" || value === "uv" ? undefined : bad("must be auto, pip or uv.");
    case "keep_pkg_tools":
      return value === true || (Array.isArray(value) && value.length <= 3 && value.every((tool) => tool === "pip" || tool === "setuptools" || tool === "wheel"))
        ? undefined : bad("must be true or a list of pip, setuptools and wheel.");
    case "dockerfile_lines":
      return Array.isArray(value) && value.length <= 256 && value.every((line) => typeof line === "string" && line.length <= 4096 && !line.includes("\u0000"))
        ? undefined : bad("must be a list of text lines.");
    case "base_image": return typeof value === "string" && value.trim() !== "" && value.length <= 512 && !value.includes("\u0000") ? undefined : bad("must be non-empty text.");
    case "pip_config_file": return projectRelative(value) ? undefined : bad("must name a file inside the project.");
    case "ui":
      return isJsonObject(value) && Object.keys(value).length <= 64 && Object.entries(value).every(([name, item]) => name.length <= 256 && typeof item === "string" && item.length <= 512)
        ? undefined : bad("must map names to component file paths.");
    case "ui_config": return isJsonObject(value) ? undefined : bad("must be an object.");
    default: return bad("is not a Python build key.");
  }
}
/** Build keys that only take effect when the project is deployed (not when it runs in Studio). */
export function pythonBuildOnlyKeys(value: Record<string, unknown>): string[] {
  return PYTHON_BUILD_KEYS.filter((key) => key !== "dependencies" && key !== "ui" && key !== "ui_config" && Object.hasOwn(value, key));
}
/** A graphs value's location: the string itself, or a { "path" } graph object's path. */
function graphLocation(spec: unknown): string | undefined {
  return typeof spec === "string" ? spec : isJsonObject(spec) && typeof spec.path === "string" ? spec.path : undefined;
}
const LANGGRAPH_AUTH_UNSUPPORTED: Readonly<Record<string, string>> = {
  openapi: "an OpenAPI security description for custom authentication",
  disable_studio_auth: "turning off LangGraph Studio's own authentication",
  cache: "custom authentication caching"
};
const PYTHON_AUTH_SELECTOR = /^\.\/[^:]+\.py:[^:]+$/u;
/**
 * Problems with a langgraph.json `auth` setting; [] is a supported `{ "path": "./auth.py:auth" }` naming a
 * langgraph_sdk.Auth, which omega serve runs for Python graph projects. Shape only: never imports the module.
 */
export function langGraphAuthProblems(value: unknown, display: string, graphs: unknown): string[] {
  const python = isJsonObject(graphs) && Object.values(graphs).length > 0 && Object.values(graphs).every((spec) => typeof spec === "string" && /\.py:[^:]+$/iu.test(spec));
  if (!python || !isJsonObject(value) || typeof value.path !== "string") return [`${display} sets "auth": ${UNSUPPORTED_REASONS.auth}, which Omega does not apply.`];
  const problems = Object.keys(value).filter((key) => key !== "path").map((key) =>
    `${display} sets "auth.${key}": ${Object.hasOwn(LANGGRAPH_AUTH_UNSUPPORTED, key) ? LANGGRAPH_AUTH_UNSUPPORTED[key] : "a key this omega does not know"}, which Omega does not apply.`);
  if (!PYTHON_AUTH_SELECTOR.test(value.path)) problems.push(`${display} auth.path ${JSON.stringify(value.path)}: name the Auth as "./path/to/auth.py:auth".`);
  return problems;
}
const SERDE_KEYS = ["allowed_json_modules", "pickle_fallback"];
const PYTHON_IDENTIFIER = RegExp.prototype.exec.bind(/^[A-Za-z_][A-Za-z0-9_]*$/); // Captured: the bound exec of this expression, not a mutable method.
/** True for a valid `checkpointer.serde`: `pickle_fallback` a boolean, `allowed_json_modules` null or at most 256 lists of 2 to 16 identifiers. The child applies the hosted rules. */
export function langGraphCheckpointerSerdeValid(value: unknown): boolean {
  if (!isJsonObject(value) || Object.keys(value).length === 0 || !Object.keys(value).every((key) => SERDE_KEYS.includes(key))) return false;
  if (Object.hasOwn(value, "pickle_fallback") && typeof value.pickle_fallback !== "boolean") return false;
  if (!Object.hasOwn(value, "allowed_json_modules") || value.allowed_json_modules === null) return true;
  const modules = value.allowed_json_modules;
  return Array.isArray(modules) && modules.length <= 256 && modules.every((entry) =>
    Array.isArray(entry) && entry.length >= 2 && entry.length <= 16 && entry.every((part) => typeof part === "string" && PYTHON_IDENTIFIER(part) !== null));
}
/** True when `checkpointer` holds `ttl` and/or `serde` and nothing else, with `serde` valid (its `ttl` is read by langGraphCheckpointerTTL). */
export function langGraphCheckpointerValid(value: unknown): boolean {
  if (!isJsonObject(value) || Object.keys(value).length === 0 || !Object.keys(value).every((key) => key === "ttl" || key === "serde")) return false;
  if (Object.hasOwn(value, "serde") && !langGraphCheckpointerSerdeValid(value.serde)) return false;
  return !Object.hasOwn(value, "ttl") || langGraphCheckpointerTTL({ ttl: value.ttl }) !== undefined;
}
/** Serve's thread sweep settings for a valid `checkpointer.ttl` (minutes); undefined without one (a `serde` beside it is not read here). */
export function langGraphCheckpointerTTL(value: unknown): { readonly ttlMinutes: number; readonly sweepMinutes: number } | undefined {
  if (!isJsonObject(value) || !Object.hasOwn(value, "ttl") || !Object.keys(value).every((key) => key === "ttl" || key === "serde")) return undefined;
  const ttl = value.ttl;
  if (!isJsonObject(ttl)) return undefined;
  const minutes = (key: string): boolean => Number.isSafeInteger(ttl[key]) && (ttl[key] as number) > 0 && (ttl[key] as number) <= LANGGRAPH_MAX_TTL_MINUTES;
  if (!Object.keys(ttl).every((key) => ["strategy", "sweep_interval_minutes", "default_ttl"].includes(key))
    || (Object.hasOwn(ttl, "strategy") && ttl.strategy !== "delete") || !Object.hasOwn(ttl, "default_ttl") || !minutes("default_ttl")
    || (Object.hasOwn(ttl, "sweep_interval_minutes") && !minutes("sweep_interval_minutes"))) return undefined;
  return { ttlMinutes: ttl.default_ttl as number, sweepMinutes: Object.hasOwn(ttl, "sweep_interval_minutes") ? ttl.sweep_interval_minutes as number : 5 };
}
const pythonSelectorsOnly = (graphs: Record<string, unknown>): boolean => Object.values(graphs).every((spec) =>
  isPythonGraphLocation(graphLocation(spec) ?? ""));
// ASCII, as uvicorn's `module:attr` reference is checked by the agent server's ASGI mount.
const pythonNameExec = RegExp.prototype.exec.bind(/^[A-Za-z_][A-Za-z0-9_]*$/); // Captured: never the mutable exec method.
const pythonName = (part: string): boolean => pythonNameExec(part) !== null && !PYTHON_KEYWORDS.has(part);
/** A langgraph.json `http.app` selector, `./<module path>.py:<public export>`: the same rules as a Python graph selector. */
export interface LangGraphHttpAppSelector { readonly module: string; readonly export: string; readonly app: string }
/** The ASGI app `http` names when it sets only `app`, a valid Python selector; otherwise undefined. Never reads files. */
export function langGraphHttpApp(value: unknown): LangGraphHttpAppSelector | undefined {
  if (!isJsonObject(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "app") || typeof value.app !== "string") return undefined;
  const target = value.app, colon = target.indexOf(":");
  if (colon <= 0 || colon !== target.lastIndexOf(":")) return undefined;
  const module = target.slice(0, colon), exported = target.slice(colon + 1);
  if (!module.startsWith("./") || !module.endsWith(".py") || module === "./__init__.py") return undefined;
  if (exported.startsWith("_") || !pythonName(exported)) return undefined;
  const parts = module.slice(2, -3).split("/");
  if (!parts.every(pythonName)) return undefined;
  const modules = parts.at(-1) === "__init__" ? parts.slice(0, -1) : parts;
  return { module, export: exported, app: `${modules.join(".")}:${exported}` };
}
/** Describe declarations only: never import modules or read env files. */
export function describeLangGraph(value: unknown, display: string): ForeignGraphDescriptor[] {
  if (!isJsonObject(value)) throw new Error(`${display} must be a JSON object with a "graphs" map.`);
  const graphs = value.graphs;
  if (!isJsonObject(graphs) || Object.keys(graphs).length === 0) throw new Error(`${display} names no graphs. List them as "graphs": { "agent": "./src/agent.ts:graph" }.`);
  const problems: string[] = [];
  const python = pythonSelectorsOnly(graphs);
  for (const [key, setting] of Object.entries(value)) {
    // A Python project takes every langgraph-cli build key (validated like the child does); the Node rules below are unchanged.
    if (python && PYTHON_BUILD_KEY_SET.has(key)) {
      const problem = pythonBuildKeyProblem(key, setting);
      if (problem !== undefined) problems.push(`${display} ${problem}`);
      continue;
    }
    if (python && key === "python_version") {
      const problem = pythonVersionProblem(setting);
      if (problem !== undefined) problems.push(`${display} ${problem}`);
      continue;
    }
    if (["graphs", "$schema", "api_version", "image_distro"].includes(key)) continue;
    if (key === "store" && validLangGraphStoreTTL(setting) && pythonSelectorsOnly(graphs)) continue;
    if (key === "checkpointer" && langGraphCheckpointerValid(setting) && pythonSelectorsOnly(graphs)) continue;
    if (key === "http") {
      // The train owns http.app (a Python selector); the rest of the section is parsed once, by parseLangGraphHttp.
      if (!isJsonObject(setting)) { problems.push(`${display} http must be an object.`); continue; }
      const py = pythonSelectorsOnly(graphs);
      // Only a Python project's http.app is served; Node graphs keep the train's refusal by name.
      if (!py && Object.hasOwn(setting, "app")) problems.push(`${display} sets "http": ${UNSUPPORTED_REASONS.http}, which Omega does not apply.`);
      if (py && Object.hasOwn(setting, "app") && langGraphHttpApp({ app: setting.app }) === undefined) problems.push(`${display} http.app must name a Python ASGI app inside the project as "./path/to/module.py:app".`);
      const { app: _app, ...rest } = setting;
      try { parseLangGraphHttp(Object.hasOwn(setting, "app") ? rest : setting, display); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
      continue;
    }
    if (key === "auth") problems.push(...langGraphAuthProblems(setting, display, graphs));
    else if (key === "env") {
      if (typeof setting !== "string" && !(isJsonObject(setting) && Object.values(setting).every((item) => typeof item === "string"))) problems.push(`${display} env must be a dotenv file name or a map of names to strings.`);
    } else if (key === "dependencies") {
      if (!Array.isArray(setting)) problems.push(`${display} dependencies must be a list; for a LangGraph.js project it is ["."].`);
      else for (const item of setting) if (item !== ".") problems.push(`${display} dependencies lists ${JSON.stringify(item)}: Omega installs only the project itself ("."), from its package.json and lockfile; add it to package.json instead.`);
    } else if (key === "node_version") {
      const major = typeof setting === "number" ? String(setting) : typeof setting === "string" ? setting.trim() : "";
      if (!["20", "22"].includes(major)) problems.push(`${display} node_version ${JSON.stringify(setting)}: the Omega runtime runs Node 22 (langgraph.json may ask for 20 or 22).`);
    } else if (key === "store" && isJsonObject(setting) && Object.hasOwn(setting, "index") &&
        Object.values(graphs).every((spec) => isPythonGraphLocation(graphLocation(spec) ?? ""))) {
      try { langGraphStoreEmbed(setting); } catch (error) { problems.push(`${display}: ${String(error)}`); }
    } else problems.push(langGraphUnsupportedKeyProblem(display, key));
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return Object.entries(graphs).map(([id, spec]): ForeignGraphDescriptor => {
    const invalid = (message: string): never => { throw new Error(`${display} graphs.${id}: ${message}`); };
    if (!STUDIO_ENTRY_ID_PATTERN.test(id)) return invalid("a graph id is 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit.");
    const location = typeof spec === "string" ? spec : isJsonObject(spec) && typeof spec.path === "string" ? spec.path : undefined;
    if (location === undefined || location.trim() === "") return invalid('name the graph as "./path/to/module.ts:export" (or { "path": ... }).');
    if (isJsonObject(spec) && (Object.keys(spec).some((key) => !["path", "description"].includes(key)) || (spec.description !== undefined && typeof spec.description !== "string"))) return invalid("graph objects accept only path and an optional string description.");
    const moduleSpec = langGraphModuleSpec(location);
    if (moduleSpec !== undefined) {
      return { id, language: "python", module: `./${moduleSpec.parts.join("/")}.py`, export: moduleSpec.export,
        ...(isJsonObject(spec) && typeof spec.description === "string" ? { description: spec.description } : {}) };
    }
    const colon = location.lastIndexOf(":");
    const file = colon > 0 ? location.slice(0, colon) : location;
    const exported = colon > 0 ? location.slice(colon + 1) : "default";
    if (exported.trim() === "") return invalid(`${JSON.stringify(location)} names no export after ":".`);
    if (!isStudioForeignSourcePath(file)) return invalid(`${JSON.stringify(file)} is not a path inside the project.`);
    const language = /\.py$/iu.test(file) ? "python" : /\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(file) ? "node" : undefined;
    if (language === undefined) return invalid("name a TypeScript, JavaScript or Python graph module.");
    return { id, language, module: `./${path.posix.normalize(file)}`, export: exported, ...(isJsonObject(spec) && typeof spec.description === "string" ? { description: spec.description } : {}) };
  });
}
