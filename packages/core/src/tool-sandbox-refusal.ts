import { builtInToolCallName } from "./built-in-tool-identity.js";
import { ownField, regExpTest } from "./own-fields.js";
import type { JsonObject, ToolDefinition } from "./types.js";

/** The sandbox's refusals before a command starts or a file is opened, as `sandbox.ts` words them. */
const BEFORE_IT_RAN =
  /^Sandbox (?:anti-leak policy forbids\b|path escapes root\b|command is denied by policy\b|command is not in commandAllowlist\b|command-approval\b|network '(?:none|egress)' cannot be enforced\b)/u;

/** The sandbox's objections to a command that already ran (`SandboxProtectedPathMutationError`). */
const AFTER_IT_RAN =
  /^Sandbox anti-leak policy (?:detected command mutation of protected path\b|cannot confirm that every process the command started has ended\b)/u;

/**
 * @internal What a failed result's metadata says about the sandbox: `sandboxRefusal: "before_run"` when a rule stopped the
 * call before it did anything, `"after_run"` when the sandbox objected to a command that already ran. Only for Omega's own
 * tools, by identity: any other tool (an MCP server's, a plugin's) can put these words in its own error after it did its
 * work, so its text says nothing about whether it ran.
 */
export function toolSandboxRefusal(tool: ToolDefinition, error: string | undefined): JsonObject {
  if (error === undefined) return {};
  const annotations = ownField(tool, "annotations");
  if (builtInToolCallName({ toolName: tool.name, annotations }) === undefined) return {};
  if (regExpTest(AFTER_IT_RAN, error)) return { sandboxRefusal: "after_run" };
  return regExpTest(BEFORE_IT_RAN, error) ? { sandboxRefusal: "before_run" } : {};
}
