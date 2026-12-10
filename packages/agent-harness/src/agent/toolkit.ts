// Toolkit assembly — one concern: the tool DEFINITIONS a harness task runs with.
//
// Composition facts this module encodes (audited):
//   - The app (createOmega) registers tool DEFINITIONS into its own live ToolRegistry; the toolkit's
//     internal ReversibleToolRegistry is NOT that registry. Tools forged into the toolkit registry
//     would be invisible to the model — so the toolkit's own `forge_tool`/`compose_tool` are DISABLED
//     here (they would be theater), and in-run forging goes through the runtime's `toolForgeEngine`
//     organ, which registers + syncs into the LIVE registry (runtime.ts toolForgeEngine notes).
//     This also avoids the forge_tool name collision (both would register "forge_tool" → throw).
//   - Workdir confinement is a SANDBOX concern, not a toolkit option: every file/shell tool resolves
//     paths through context.sandbox. The composer roots the task via sandboxFactory; this module only
//     assembles definitions.
//   - Web search comes from CORE (web-search-providers.ts — the CLI file is a re-export shim), with
//     the keyless DuckDuckGo fallback so the harness works zero-config.

import {
  createDefaultWebSearchTool,
  createFullAccessAgentToolkit,
  type ToolDefinition
} from "@omega/core";

export interface BuildToolkitOptions {
  /** Register core's `web_search` (keyless fallback ⇒ always works). */
  readonly webSearch: boolean;
  /** Task-owned execution tool; replacement also removes the old tools from discovery. */
  readonly pythonSession?: { readonly mode: "alongside" | "replace"; readonly tool: ToolDefinition };
  /**
   * Full-access tools carry NO approval gates (`fullAccess: true` in core strips them) — right for
   * the unattended auto-approve posture. A deny-high governance arm MUST pass `false` here so tools
   * keep their on-risk approval annotations and the deny handler actually bites (otherwise the
   * "safety arm" silently measures nothing). Default true.
   */
  readonly fullAccess?: boolean;
  /** Additional capability tools (browser, MCP, bench stubs) injected by the caller. */
  readonly extraTools?: readonly ToolDefinition[];
  /** Env for search-provider key resolution. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Inline characters of one command's output (the profile's `toolOutputChars`). Unset keeps core's defaults. */
  readonly toolOutputChars?: number; /** Offer background shell jobs: `shell` takes `background`, and `shell_output` and `shell_kill` join the tools. */ readonly backgroundJobs?: boolean;
}

export interface HarnessToolkit {
  /** The full tool definition set for the task (the composer passes these to the agent definition). */
  readonly tools: readonly ToolDefinition[];
}

/**
 * Assemble the full-power tool set: core personal tools (file_read/write/list/delete, terminal_exec)
 * + baseline bash tools (shell, grep, find_files, edit_file, fetch_url) + `tool_search` + optional
 * `web_search` + caller extras. Fresh per task — tool state never leaks across bench attempts.
 */
export function buildHarnessToolkit(options: BuildToolkitOptions): HarnessToolkit {
  const env = options.env ?? process.env;
  const extraTools: ToolDefinition[] = [...(options.extraTools ?? [])];
  if (options.pythonSession !== undefined) extraTools.push(options.pythonSession.tool);
  if (options.webSearch) {
    extraTools.push(createDefaultWebSearchTool({ env: env as Record<string, string | undefined> }));
  }
  const toolkit = createFullAccessAgentToolkit({
    fullAccess: options.fullAccess ?? true,
    enableForge: false, // in-run forging is the runtime organ's job (live registry), see header
    enableCompose: false, // would attach to the wrong registry — uncallable tools are theater
    enableToolSearch: true, ...(options.backgroundJobs === true ? { backgroundJobs: true } : {}),
    ...(options.toolOutputChars !== undefined
      ? {
          maxOutputChars: options.toolOutputChars,
          maxStdoutChars: options.toolOutputChars,
          maxStderrChars: options.toolOutputChars
        }
      : {}),
    extraTools
  });
  if (options.pythonSession?.mode === "replace") {
    for (const name of ["terminal_exec", "shell", "file_read", "file_write", "file_list", "file_delete", "file_move", "edit_file", "grep", "find_files"]) {
      toolkit.registry.unregister(name);
    }
  }
  return { tools: toolkit.tools };
}

/**
 * Narrow a tool set to an allowlist (bench `AgentTaskInput.allowedTools`). Unknown names throw —
 * a bench asking for a tool the toolkit doesn't have is a task-definition bug, not a silent skip.
 */
export function narrowTools(tools: readonly ToolDefinition[], allowed: readonly string[]): readonly ToolDefinition[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return allowed.map((name) => {
    const tool = byName.get(name);
    if (tool === undefined) {
      throw new Error(`allowedTools names unknown tool "${name}" (toolkit has: ${[...byName.keys()].join(", ")})`);
    }
    return tool;
  });
}

/** The profiles whose tasks get background shell jobs: `full`, `long-horizon-v1` and `long-horizon-v2`, with or without `~no-<organ>` ablations. */
const BACKGROUND_JOB_PROFILES: ReadonlySet<string> = new Set(["full", "long-horizon-v1", "long-horizon-v2"]);

/** Whether a task of the profile `profileId` gets background shell jobs (`shell` with `background`, `shell_output`, `shell_kill`). */
export function harnessProfileRunsBackgroundJobs(profileId: string): boolean {
  return BACKGROUND_JOB_PROFILES.has(profileId.split("~")[0] ?? "");
}
