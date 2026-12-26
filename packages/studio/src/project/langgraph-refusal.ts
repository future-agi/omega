// Why a root langgraph.json that no manifest names was skipped, and how to fix it. The reasons are the wording
// `nodeLangGraphSelection` refuses with; the fixes come from the fixed table below. Both carry only the langgraph.json key
// name, or the graph module string, the user wrote: never a path outside the project, an env value or file contents.

import type { StudioSkippedConfig } from "@omega/studio-protocol";

const IMAGE_FIX = "remove it; Omega builds the image itself";
const ENV_FIX = "move environment variables to the deployment's settings or a .env the platform loads";

export type LangGraphRefusalKind = "setting" | "env_input" | "env_shape" | "node_version" | "dependencies" | "graphs" | "export" | "module" | "syntax" | "other";

/** A JavaScript langgraph.json Omega cannot run: the refusal, in Core's wording, with what to change. */
export class LangGraphRefusal extends Error {
  constructor(readonly kind: LangGraphRefusalKind, message: string, readonly fix: string) {
    super(message);
    this.name = "LangGraphRefusal";
  }
}

/** A key or module string is echoed only when it is plain text of a sane length; anything else is not repeated. */
function plain(value: string, fallback: string): string {
  return /^[\w./@$:-]{1,120}$/.test(value) ? value : fallback;
}

export function unsupportedSetting(key: string): LangGraphRefusal {
  const fix = key === "env" ? ENV_FIX
    : ["node_version", "dockerfile_lines", "api_version", "image_distro"].includes(key) ? IMAGE_FIX
      : "remove it; for JavaScript, omega serve reads graphs, $schema, dependencies, http and the root settings env and node_version";
  return new LangGraphRefusal("setting", `Unsupported LangGraph execution setting: ${plain(key, "a key with an unsupported name")}.`, fix);
}

export function unsupportedNodeVersion(major: string): LangGraphRefusal {
  const setting = /^[0-9]{1,6}$/.test(major) ? `node_version ${major} is not supported` : "node_version must be 20 or 22";
  return new LangGraphRefusal("node_version", `${setting}; the runtime image runs Node 22.`, "set node_version to 22 or remove it");
}

export function invalidLangGraphEnv(): LangGraphRefusal {
  return new LangGraphRefusal("env_shape", "langgraph.json env must be a dotenv file name or a map of permitted names to strings.",
    "set env to a regular dotenv file inside the project or to a map of valid variable names and string values");
}

export function langGraphEnvInputRefusal(error: unknown, file: boolean): LangGraphRefusal {
  const reason = error instanceof Error ? error.message : "langgraph.json env could not be read.";
  const fix = file ? "point env at a valid dotenv file inside the project, or replace env with a map of valid names to strings"
    : "remove the rejected variable from langgraph.json env";
  return new LangGraphRefusal("env_input", reason, fix);
}

export const unsupportedDependencies = (): LangGraphRefusal =>
  new LangGraphRefusal("dependencies", "Unsupported LangGraph dependencies; only [\".\"] at the project root is supported.", "use [\".\"]");
export const mixedLanguageGraphs = (): LangGraphRefusal =>
  new LangGraphRefusal("graphs", "LangGraph execution does not support mixed-language graphs (Python and JavaScript in one langgraph.json).",
    "put the Python graphs and the JavaScript graphs in separate projects");
export const explicitExportRequired = (module: string | undefined): LangGraphRefusal =>
  new LangGraphRefusal("export", "LangGraph execution requires an explicit public export.",
    `name the export: ${module !== undefined && /^[\w./-]{1,120}$/.test(module) ? module.replace(/:.*$/, "") : "./agent.mjs"}:graph`);
export const notRunnableModule = (module: string): LangGraphRefusal =>
  new LangGraphRefusal("module", `${plain(module, "The graph module")} is not a file type Omega can run for LangGraph execution.`,
    "point langgraph.json at a .js, .mjs, .ts, .mts or .cts file");
/** `line` is esbuild's: the compiler's own words can hold a piece of the source, so the place is all that is taken of them. */
export const typeScriptInvalid = (module: string, line: number | undefined): LangGraphRefusal => {
  const shown = plain(module, "The graph module"), place = line === undefined ? shown : shown === module ? `${shown}:${line}` : `${shown}, line ${line},`;
  return new LangGraphRefusal("syntax", `${place} does not compile as TypeScript.`,
    line === undefined ? "fix the syntax error it reports when you run tsc --noEmit" : `correct line ${line}${shown === module ? ` of ${shown}` : ""} and save the file`);
};

/** A refusal that has no fixed table entry (a graph that is not a regular file, an unreadable description): a generic fix, no echo. */
export function unreadableConfig(): LangGraphRefusal {
  return new LangGraphRefusal("other", "langgraph.json could not be used to run a graph.",
    "check that each graph is \"./file.mjs:export\" naming a regular file inside the project");
}

/** The record a skipped config leaves on the project; fixes end with a full stop. */
export function skippedConfig(error: unknown): StudioSkippedConfig {
  const refusal = error instanceof LangGraphRefusal ? error : unreadableConfig();
  return { file: "langgraph.json", reason: refusal.message, fix: `${refusal.fix}.` };
}

/** The one line every surface prints for a skipped config: `omega serve`, `omega dev` and `omega deploy` use this wording. */
export function skippedConfigLine(skipped: StudioSkippedConfig): string {
  return `${skipped.file} was not loaded: ${skipped.reason} Fix: ${skipped.fix}`;
}

/** langgraph.json exists but is not JSON, not an object, or not a regular file inside the project. */
export const unreadableFile = (reason: string, fix: string): LangGraphRefusal => new LangGraphRefusal("other", reason, fix);
/** What is wrong with one Python graph of a langgraph.json: its name, its export, its path or its object. */
export type UnusableGraph = "name" | "export" | "path" | "object";
const UNUSABLE_GRAPH: Readonly<Record<UnusableGraph, readonly [reason: string, fix: string]>> = {
  name: ["its name is not one Omega can use", "name it with 1 to 64 letters, digits, dots, dashes or underscores, beginning with a letter or a digit"],
  export: ["it does not name a graph of its file", 'write the file, a colon and the name of the graph, for example "./agent.py:graph"; the name may not begin with an underscore'],
  path: ["its path does not name a Python file of this project", 'write the path from the folder of langgraph.json, for example "./agents/tutor.py:graph"'],
  object: ["it has more than a path and a description", "keep only path and description, with a description of 1 to 4096 characters"]
};
/** A Python graph that cannot run as it is written: which one, and what to change. */
export function unusableGraph(id: string, kind: UnusableGraph): LangGraphRefusal {
  const [reason, fix] = UNUSABLE_GRAPH[kind];
  return new LangGraphRefusal("graphs", `Graph ${plain(id, "with an unusual name")}: ${reason}.`, fix);
}
/** A langgraph.json that names no graph Omega can run, for a refusal that has no table entry of its own. */
export const noRunnableGraph = (): LangGraphRefusal => new LangGraphRefusal("other", "langgraph.json names no graph Omega can run.",
  "name one built JavaScript graph (./agent.mjs:graph) or Python graphs (./file.py:graph), with no setting Omega does not apply");
