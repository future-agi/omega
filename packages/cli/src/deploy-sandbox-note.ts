import { readFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "./own-fields.js";

/** The init project's omega.agent.json when it asks for a docker sandbox; undefined for any other project or sandbox mode. */
function dockerSandboxSpec(project: { readonly root: string; readonly source: string }): object | undefined {
  if (project.source !== "init") return undefined;
  let spec: unknown;
  try {
    spec = readJsonFileSync(path.join(project.root, "omega.agent.json"));
  } catch {
    return undefined;
  }
  if (spec === null || typeof spec !== "object") return undefined;
  const sandbox = ownField(spec, "sandbox");
  return sandbox !== null && typeof sandbox === "object" && ownField(sandbox, "mode") === "docker" ? spec : undefined;
}

/**
 * The short summary's Sandbox row (deploy-command.ts, an `omega init` project's first local deploy): one short line, only when
 * the docker sandbox omega.agent.json asks for matters there, that is when the agent's tools can run a command. A default init
 * project's tools (tools.ts) run none, so it gets no row; the docs page tells the rest.
 */
export function deployDockerSandboxShortLines(project: { readonly root: string; readonly source: string }): string[] {
  const spec = dockerSandboxSpec(project);
  return spec !== undefined && toolsCanRunCommands(project.root, spec) ? [DEPLOY_DOCKER_SANDBOX_SHORT_LINE] : [];
}

/** The companion modules an init project's JSON entries load (studio/src/project/init-project.ts). */
const COMPANION_FILES = ["tools", "skills"].flatMap((base) => [".ts", ".mts", ".js", ".mjs"].map((extension) => `${base}${extension}`));

/**
 * Whether the agent's tools can run a command in its sandbox: a tools or skills module that names the sandbox, or a tool the spec
 * lists that those modules do not define (a runtime tool, which may run one). Unreadable modules count as able to.
 */
function toolsCanRunCommands(root: string, spec: object): boolean {
  let sources = "";
  for (const file of COMPANION_FILES) {
    try { sources += `${readFileSync(path.join(root, file), "utf8")}\n`; } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return true;
    }
  }
  if (/\bsandbox\b/u.test(sources)) return true;
  const tools = ownField(spec, "tools");
  if (!Array.isArray(tools)) return false;
  return tools.some((tool: unknown) => typeof tool !== "string" || !["\"", "'", "`"].some((quote) => sources.includes(`${quote}${tool}${quote}`)));
}

/** The short summary's row: at most one line, and 80 characters. */
export const DEPLOY_DOCKER_SANDBOX_SHORT_LINE = "  Sandbox         docker cannot run in this container: tool commands are refused";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonFileSync } from "./json-file.js";
