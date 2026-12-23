import { parseJsonText, readTextFile } from "./json-file.js";
import { parseAgentSpec, type AgentSpec, type ModelProvider, type OmegaAgent } from "@omega/core";
import { resolveVertexChatBackend } from "./chat/vertex-backend.js";

/**
 * `omega web --spec <file>`: the agent the GUI serves, in place of the built-in `omega-web-chat`.
 *
 * The spec brings its id, name, instructions, memory, learning and the like. Two things stay the
 * server's, so a spec file cannot widen what the unauthenticated GUI can do:
 *   - the model is the one `--backend` resolved (the spec's own `model` names a provider this server
 *     does not have);
 *   - the tools are the web toolkit's, under the web sandbox and approval gate; a spec's `tools` list
 *     can only narrow them, and a name the toolkit does not hold is dropped, not added. A spec's
 *     `sandbox` and `handoffs` are dropped too: the web sandbox is the server's, and it serves one agent.
 */
export async function loadWebAgentSpec(specPath: string): Promise<AgentSpec> {
  let raw: string;
  try {
    raw = await readTextFile(specPath);
  } catch (error) {
    throw new Error(`omega web --spec could not read ${specPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return parseAgentSpec(parseJsonText(raw));
  } catch (error) {
    throw new Error(`omega web --spec ${specPath} is not a valid agent spec: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The served agent: `spec` on the server's model, with tools narrowed to the web toolkit's. */
export function webAgentFromSpec(base: OmegaAgent, spec: AgentSpec, model: string, toolkitNames: readonly string[]): OmegaAgent {
  const tools = spec.tools === undefined ? [...toolkitNames] : spec.tools.filter((name) => toolkitNames.includes(name));
  const { sandbox: _sandbox, handoffs: _handoffs, handoffPolicies: _handoffPolicies, ...served } = spec;
  return { ...base, spec: { ...served, model, tools } };
}

/** `omega web --backend vertex`: Gemini on Vertex AI from a service-account key, as `omega chat` resolves it. */
export async function resolveWebVertexProvider(env: NodeJS.ProcessEnv, model?: string): Promise<{ provider: ModelProvider; model: string }> {
  const resolution = await resolveVertexChatBackend({ env, ...(model !== undefined ? { model } : {}) });
  if (!resolution.ok) {
    throw new Error(resolution.reason.replace("omega chat --backend vertex", "omega web --backend vertex"));
  }
  // The agent's model is the id the provider is registered under (`vertex:gemini-3.5-flash`), not the bare model name:
  // with the bare name the runtime finds no provider for the agent and every chat turn fails the contract check.
  return { provider: resolution.provider, model: resolution.provider.id };
}

/**
 * `omega web --tools`: which of the web toolkit's tools the served agent is shown. Every tool the
 * model is shown costs input tokens on every turn (about 150 to 270 each). Measured on gpt-4o-mini for
 * a one-line question: all (31 tools) 5,057 input tokens, core (16) 2,251, none 34.
 *   all (default)  every tool the toolkit holds
 *   core           everything except the `browser_*` tools (files, shell, search, fetch)
 *   none           no tools: a plain chat
 *   a,b,c          exactly those names; a name the toolkit does not hold is an error
 */
export function selectWebToolNames(selection: string | undefined, available: readonly string[]): string[] {
  const choice = (selection ?? "all").trim();
  if (choice === "all" || choice === "") return [...available];
  if (choice === "none") return [];
  if (choice === "core") return available.filter((name) => !name.startsWith("browser_"));
  const wanted = choice.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  const unknown = wanted.filter((name) => !available.includes(name));
  if (unknown.length > 0) {
    throw new Error(`omega web --tools: unknown tool ${unknown.join(", ")}. Use all, core, none, or names from: ${available.join(", ")}.`);
  }
  return wanted;
}
