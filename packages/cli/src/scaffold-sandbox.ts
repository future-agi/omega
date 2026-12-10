/**
 * The sandbox `omega init` writes into a scaffold, and the folder it needs on disk.
 *
 * - Model credentials stay with the runtime. A sandboxed command never needs one, and `secretEnv` copies
 *   a variable into every command a model writes, so a scaffold's `secretEnv` never names one.
 * - A docker scaffold mounts a HOST directory inside the project (`.omega/workspace`) at
 *   `containerWorkspaceRoot` (`/workspace`). `root` is the host side of the mount; the container path
 *   as `root` named a host directory that does not exist.
 * - The root exists before the first command: `omega init` creates it, owner-only.
 * - The spec file carries exactly the sandbox the scaffold chose, not the blueprint compiler's version.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { OMEGA_BUILDER_TEMPLATES, type AgentBuilderBriefCategory, type AgentSpec, type SandboxPolicy } from "@omega/core";

/** The host directory a local or docker scaffold uses as its sandbox root, relative to the project. */
export const SCAFFOLD_SANDBOX_ROOT = ".omega/workspace";

/** Variables that hold a model credential. */
const MODEL_KEY_ENV =
  /^(?:OMEGA_MODEL_API_KEY|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|GOOGLE_GENERATIVE_AI|MISTRAL|GROQ|XAI|DEEPSEEK|OPENROUTER|COHERE|TOGETHER|FIREWORKS|PERPLEXITY|AZURE_OPENAI)_API_KEY)$/u;

/** `secretEnv` without model credentials, spread into a policy: absent when nothing is left. */
export function toolSecretEnv(names: readonly string[] | undefined): { readonly secretEnv?: string[] } {
  const kept = (names ?? []).filter((name) => !regExpTest(MODEL_KEY_ENV, name));
  return kept.length > 0 ? { secretEnv: kept } : {};
}

/** `--sandbox auto`: the brief plan's sandbox as planned, with any model credential taken out of `secretEnv`. */
export function autoSandbox(planned: SandboxPolicy | undefined): SandboxPolicy | undefined {
  if (planned === undefined) {
    return undefined;
  }
  const { secretEnv, ...rest } = planned;
  return { ...rest, ...toolSecretEnv(secretEnv) };
}

/**
 * The brief `omega init` compiles when `--brief` is not given: the chosen category's template, or the
 * generic brief when no category is given.
 */
export function defaultBrief(name: string, category: AgentBuilderBriefCategory | undefined): string {
  const template = category === undefined ? undefined : OMEGA_BUILDER_TEMPLATES.find((entry) => entry.category === category);
  return template === undefined ? `Build a reliable local agent for ${name}.` : `Build a ${template.name} for ${name}: ${template.summary}`;
}

/** The spec with `sandbox` replaced by the scaffold's own policy, or removed when there is none. */
export function withExactSandbox(agent: AgentSpec, sandbox: SandboxPolicy | undefined): AgentSpec {
  const { sandbox: _compiled, ...rest } = agent;
  return sandbox === undefined ? rest : { ...rest, sandbox };
}

/** Creates a relative local or docker sandbox root that lies inside `targetDir` (mode 0700). */
export async function createSandboxRoot(targetDir: string, sandbox: SandboxPolicy | undefined): Promise<void> {
  if (sandbox === undefined || (sandbox.mode !== "local" && sandbox.mode !== "docker") || sandbox.root === undefined || path.isAbsolute(sandbox.root)) {
    return;
  }
  const root = path.resolve(targetDir, sandbox.root);
  if (!root.startsWith(`${path.resolve(targetDir)}${path.sep}`)) {
    return;
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "./own-fields.js";
