import { defineTool, type JsonObject, type JsonValue, type ToolDefinition } from "@omega/core";
import type { OmegaAgentSandboxBackend, OmegaAgentSandboxOptions } from "./extension-types.js";
import { collectOutputs, removeStage, resolveOutputDir, stageWorkspace } from "./sandbox-stage.js";

export const SANDBOX_SHELL_TOOL = "sandbox_shell";

export interface ResolvedSandbox {
  readonly backend: OmegaAgentSandboxBackend;
  readonly outputDir: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

/** Validate before any provider or workspace work. A backend that is not network-isolated is refused. */
export function resolveSandboxOptions(options: OmegaAgentSandboxOptions | undefined, maxDurationMs: number): ResolvedSandbox | undefined {
  if (options === undefined) return undefined;
  const backend = options?.backend;
  if (!backend || typeof backend.run !== "function" || typeof backend.kind !== "string" || !backend.kind) throw new Error("sandbox.backend must be an isolation backend");
  if (backend.networkDisabled !== true) throw new Error("sandbox.backend must disable the network; Omega Agents has no networked or host shell");
  const timeoutMs = options.timeoutMs ?? Math.min(60_000, maxDurationMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > Math.min(600_000, maxDurationMs)) throw new Error("sandbox.timeoutMs must be an integer in 1000..min(600000, maxDurationMs)");
  const maxOutputBytes = options.maxOutputBytes ?? 64_000;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1_000 || maxOutputBytes > 1_000_000) throw new Error("sandbox.maxOutputBytes must be an integer in 1000..1000000");
  return Object.freeze({ backend, outputDir: resolveOutputDir(options.outputDir), timeoutMs, maxOutputBytes });
}

/**
 * `sandbox_shell`: one `/bin/sh -c` command in the configured isolation backend. Every call needs its own
 * approval. The command sees a read-only staged snapshot (no protected files), no network and no host
 * environment; changed text files under the output directory are copied back after it exits.
 */
export function sandboxShellTool(config: ResolvedSandbox, deps: { readonly workspaceRoot: string; readonly protectedFiles: readonly string[] }): ToolDefinition {
  return defineTool({
    name: SANDBOX_SHELL_TOOL, mutating: true,
    description: `Run one shell command (/bin/sh -c) in an isolated ${config.backend.kind} sandbox with NO network. /workspace is a read-only snapshot of the workspace ` +
      `without hidden or credential files; only ${config.outputDir}/ is writable, and changed text files there are copied back into the workspace. Needs approval every call.`,
    inputSchema: { type: "object", properties: { command: { type: "string", minLength: 1, maxLength: 8000 } }, required: ["command"], additionalProperties: false },
    // Staging and copy-back run on top of the command's own limit.
    annotations: { destructive: true, risk: "high", openWorld: false, approval: { mode: "always", reason: "Runs a command that may write the output directory" },
      timeoutMs: config.timeoutMs + 60_000, metadata: { executionOrder: "serial" } },
    async execute(input: JsonObject, context): Promise<JsonValue> {
      if (typeof input.command !== "string" || !input.command.trim()) throw new Error("command must be a non-empty string");
      const signal = context.signal ?? new AbortController().signal;
      signal.throwIfAborted();
      const stage = await stageWorkspace({ workspaceRoot: deps.workspaceRoot, outputDir: config.outputDir, protectedFiles: deps.protectedFiles, signal });
      try {
        const result = await config.backend.run({ stagedRoot: stage.src, outputHostDir: stage.out, outputDir: config.outputDir, stageNonce: stage.nonce,
          command: input.command, timeoutMs: config.timeoutMs, maxOutputBytes: config.maxOutputBytes, signal });
        signal.throwIfAborted();
        // A timed-out command's outputs are still its outputs; a cancelled one's are discarded.
        const outputs = result.cancelled ? { copied: [], notCopied: [] } : await collectOutputs(stage, context.sandbox, signal);
        return { backend: config.backend.kind, network: "none", exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated,
          stdout: result.stdout, stderr: result.stderr, staged: stage.staged, omitted: [...stage.omitted], copied: outputs.copied, notCopied: outputs.notCopied };
      } finally {
        await removeStage(stage);
      }
    }
  });
}

/** Identity of the configured sandbox for a named session. */
export function sandboxFeature(config: ResolvedSandbox | undefined): JsonObject | undefined {
  return config ? { backend: config.backend.kind, outputDir: config.outputDir } : undefined;
}
