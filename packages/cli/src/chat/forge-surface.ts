import type { ToolDefinition } from "@omega/core"; import { ownField } from "../own-fields.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import {
  CHAT_FORGE_REDUCED_REFUSAL,
  chatForgeStatusOf,
  readChatForgedToolNames,
  resolveChatForgedToolStorePath,
  type ChatForgeDirectoryPosture,
  type ChatForgeStatus,
  type ChatForgedToolRow
} from "./chat-forge-wiring.js";
import type { ChatCommandIo } from "./types.js"; import { formatUnexpectedArgumentsError } from "./command-argument-error.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

/**
 * `/forge` — discoverability for the runtime tool-forge. Forging is real and wired (the model can call
 * `forge_tool` to write+test+adopt a new tool that becomes callable the same session), but it is gated
 * behind the `--forge-tools` flag and otherwise invisible — a user cannot find the capability. This
 * command surfaces its status and how to use/enable it. It does NOT itself forge; it reports posture:
 * with the flag on, the store the tools are kept in between sessions, each forged or restored tool with its
 * version and its recorded call health, the directory's approval rule and the governed ledger
 * (chat-forge-wiring.ts); with it off, `forge_tool: off; N saved tools loaded (names)` (the team-written tools
 * the full-screen terminal loads) and the tools the forge saved in this workspace. This module also gives the
 * `forge_tool` / `improve_tool` transcript card its summary (`forgeToolCardSummary`) and `/tools` its forge rows
 * (`forgeToolInventoryRows`).
 */

export const CHAT_FORGE_PROTOCOL = "omega-chat-forge/v0";

/** The parts of the chat's `OmegaApp` `/forge` reads: the forge engine and the runtime's tools. */
export interface ForgeStatusApp {
  readonly runtime: {
    readonly toolForgeEngine?: unknown;
    readonly tools: { list(): readonly ToolDefinition[] };
  };
}

export interface ForgeSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** Whether `--forge-tools` enabled the runtime tool-forge for this session. */
  readonly forgeEnabled: boolean;
  /** The forge controls the runtime registered (`forgeControls`): `improve_tool` only when its forge can repair. */
  readonly forgeTools?: readonly string[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** The session's app: the forge's status (chat-forge-wiring.ts) and, with the flag off, the saved tools it loaded. */
  readonly app?: ForgeStatusApp;
  /** The workspace whose `.omega/forged-tools.json` holds the forge's saved tools (listed when the flag is off). */
  readonly workspaceRoot?: string;
}

const SANDBOX_SAFETY = "forged tools run as node subprocesses without the chat process's environment (--forge-tools-in-process runs plain JavaScript tools in-process); they can still read files and reach the network, so use with trusted models/tasks";
const IN_PROCESS_SAFETY = "forged tools run inside the chat process, in a context with no host environment or code generation from strings (--forge-tools-in-process, or --forge-governed, whose probe runs a body here); use with trusted models/tasks";

const DIRECTORY_RULE: Readonly<Record<ChatForgeDirectoryPosture, string>> = {
  trusted: "this directory is trusted: forge_tool, improve_tool and every call of a forged tool ask first, except in full-access mode",
  reduced: "this directory is reduced: forge_tool, improve_tool and every call of a forged or saved tool ask first; nobody to answer refuses, and full-access mode approves"
};

export function isForgedTool(tool: ToolDefinition): boolean {
  const metadata = ownField(tool, "annotations")?.metadata;
  return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) && (metadata as Record<string, unknown>)["forged"] === true;
}

/** The runtime's tools, or none for an app without a runtime registry (a host's stub). */
function runtimeTools(app: ForgeStatusApp | undefined): readonly ToolDefinition[] {
  const tools = app?.runtime?.tools;
  return typeof tools?.list === "function" ? tools.list() : [];
}

/** The names of the forged tools the session holds without the forge (the full-screen terminal's team-written ones). */
function loadedForgedToolNames(app: ForgeStatusApp | undefined): readonly string[] {
  return runtimeTools(app).filter(isForgedTool).map((tool) => tool.name).sort();
}

function healthText(row: ChatForgedToolRow): string {
  const h = row.health;
  if (h === undefined || h.calls === 0) return "no calls yet";
  return `${h.calls} call${h.calls === 1 ? "" : "s"}, ${h.errorCalls} failed, ${h.emptyCalls} empty (${row.healthState})`;
}

export function runForgeStatus(input: ForgeSlashCommandInput, line = ""): void {
  const wantsJson = input.json || /(^|\s)--json(\s|$)/.test(line); const refusal = forgeArgumentRefusal(line, wantsJson); if (refusal !== undefined) { writeOut(input.io, refusal); return; }
  const workflow = input.getLastWorkflowReceipt !== undefined
    ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
    : undefined;
  const status = input.forgeEnabled ? chatForgeStatusOf(input.app?.runtime?.toolForgeEngine) : undefined;
  const registered = runtimeTools(input.app).map((tool) => tool.name).filter((name) => name === "forge_tool" || name === "improve_tool");
  const controls = registered.length > 0 ? registered : forgeControls(input);
  const loaded = input.forgeEnabled ? [] : loadedForgedToolNames(input.app);
  const saved = !input.forgeEnabled && input.workspaceRoot !== undefined
    ? readChatForgedToolNames(resolveChatForgedToolStorePath([], input.workspaceRoot).path)
    : [];
  const safety = status?.inProcess === true ? IN_PROCESS_SAFETY : SANDBOX_SAFETY;
  if (wantsJson) {
    writeOut(input.io, `${JSON.stringify({
      forge: {
        protocol: CHAT_FORGE_PROTOCOL,
        enabled: input.forgeEnabled,
        tools: input.forgeEnabled ? controls : [],
        howToEnable: input.forgeEnabled ? null : "restart with: omega chat --forge-tools",
        adoptionModel: "test-gated: a forged tool is adopted only if its self-tests pass, then it is callable the same session",
        safety,
        modelTurn: false,
        ...(status !== undefined
          ? {
              store: status.storePath ?? null,
              healthStore: status.healthPath ?? null,
              directory: status.directory,
              governed: { enabled: status.governed, ...(status.ledgerPath !== undefined ? { ledgerPath: status.ledgerPath } : {}) },
              forgedTools: status.tools.map((row) => ({
                name: row.name,
                version: row.version,
                origin: row.origin,
                retired: row.retired,
                healthState: row.healthState,
                ...(row.health !== undefined ? { health: { calls: row.health.calls, errorCalls: row.health.errorCalls, emptyCalls: row.health.emptyCalls, repairAttempts: row.health.repairAttempts } } : {})
              }))
            }
          : {}),
        ...(!input.forgeEnabled ? { loadedTools: loaded, savedTools: saved } : {}),
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
    return;
  }
  if (input.forgeEnabled) {
    writeOut(input.io, [
      "",
      "  Tool forge: ENABLED",
      ...formatForgeWorkflowLines(workflow),
      "  The agent can forge new tools mid-task when its toolbox lacks a capability:",
      "    forge_tool   — write + self-test + adopt a new tool (callable this session if its tests pass)",
      ...(controls.includes("improve_tool") ? ["    improve_tool — repair forged tools whose recorded calls mostly fail (saved as a new version)"] : []),
      "  Adoption is test-gated (a tool that fails its self-tests is NOT adopted).",
      ...(status !== undefined ? formatForgeStoreLines(status) : []),
      `  Safety: ${safety}.`,
      ""
    ].join("\n"));
    return;
  }
  writeOut(input.io, [
    "",
    `  forge_tool: off; ${loaded.length} saved tool${loaded.length === 1 ? "" : "s"} loaded${loaded.length > 0 ? ` (${loaded.join(", ")})` : ""}`,
    ...formatForgeWorkflowLines(workflow),
    "  Forge lets the agent create + test + adopt NEW tools mid-task for capabilities it lacks,",
    "  then call them the same session (test-gated adoption).",
    ...(saved.length > 0 ? [`  Saved by the forge in .omega/forged-tools.json: ${saved.join(", ")}; they load with --forge-tools.`] : []),
    "  Enable it by restarting:  omega chat --forge-tools",
    "  Safety: forged code runs as a node subprocess without this process's environment, but can",
    "  read files and reach the network; enable only with trusted models/tasks.",
    ""
  ].join("\n"));
}

function formatForgeStoreLines(status: ChatForgeStatus): readonly string[] {
  return [
    status.storePath !== undefined
      ? `  Kept between sessions in ${status.storePath}; call health in ${status.healthPath ?? "(none)"}.`
      : "  Kept for this session only: this surface names no workspace for a store (--forged-tool-store <path> names one).",
    status.tools.length === 0 ? "  Forged tools: none yet." : `  Forged tools (${status.tools.length}):`,
    ...status.tools.map((row) => `    ${row.name}  v${row.version} · ${row.origin === "restored" ? "restored" : "forged this session"}${row.retired ? " · retired" : ""} · ${healthText(row)}`),
    `  Approval: ${DIRECTORY_RULE[status.directory]}.`,
    ...(status.governed ? [`  Governed: adoption is decided by the promotion kernel; ledger ${status.ledgerPath ?? "(none)"}.`] : [])
  ];
}

/**
 * The compact result of a `forge_tool` or `improve_tool` call for the transcript card, or undefined for any other
 * tool: `adopted <name>`, `not adopted: <reason>` (the forge's reason; a forge that adopted nothing is not "ok"), or
 * improve_tool's own summary (`repaired [..], retired [..]`).
 */
export function forgeToolCardSummary(name: string, content: unknown): string | undefined {
  if (typeof content !== "object" || content === null || Array.isArray(content)) return undefined;
  const record = content as Record<string, unknown>;
  if (name === "forge_tool" && typeof record["adopted"] === "boolean") {
    if (record["adopted"] === true) {
      const tool = /new tool "([^"]+)"/.exec(typeof record["hint"] === "string" ? record["hint"] : "")?.[1];
      return tool !== undefined ? `adopted ${tool}` : "adopted";
    }
    const message = typeof record["message"] === "string" ? record["message"] : "";
    const reason = typeof record["reason"] === "string"
      ? record["reason"]
      : message.replace(/^forge_tool: ran for ".*" but did not adopt a tool: /s, "").replace(/^forge_tool( failed)?: /, "");
    return `not adopted: ${(reason.length > 0 ? reason : "the forge gave no reason").replace(/\.$/, "")}`;
  }
  if (name === "improve_tool" && typeof record["message"] === "string") {
    return record["message"].replace(/^improve_tool:\s*/, "").replace(/\.$/, "");
  }
  return undefined;
}

/**
 * `tools` with the forge's tools the inventory rows would otherwise miss: `forge_tool`, `improve_tool` and every
 * forged tool the session's runtime or forge holds (restored, or adopted since the list was built). `/tools` reads it.
 */
export function forgeToolInventoryRows(tools: readonly ToolDefinition[], app: ForgeStatusApp | undefined): readonly ToolDefinition[] {
  if (app === undefined) return tools;
  const names = new Set(tools.map((tool) => tool.name));
  const engine = app.runtime?.toolForgeEngine as { registeredTools?: () => readonly ToolDefinition[] } | undefined;
  const extra: ToolDefinition[] = [];
  for (const tool of [...runtimeTools(app), ...(typeof engine?.registeredTools === "function" ? engine.registeredTools() : [])]) {
    if (names.has(tool.name)) continue;
    if (tool.name !== "forge_tool" && tool.name !== "improve_tool" && !isForgedTool(tool)) continue;
    names.add(tool.name);
    extra.push(tool);
  }
  return extra.length === 0 ? tools : [...tools, ...extra];
}

function formatForgeWorkflowLines(workflow: ChatWorkflowCockpitSummary | undefined): readonly string[] {
  return workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : [];
}

export function createForgeSlashCommands<Ctx>(input: ForgeSlashCommandInput): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/forge",
      summary: "show runtime tool-forge status + how to enable it (--forge-tools)",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runForgeStatus(input, line)
    }
  ];
}

/**
 * The forge controls `/forge` lists: the ones the session's runtime registered (`forgeTools`), or `forge_tool` alone when
 * not told, the control every forge gets. `improve_tool` is registered only with a forge that can repair
 * (`RuntimeToolForge.canRepair()`: a health ledger, a store and `selfHeal`), as chat has with a workspace store.
 */
function forgeControls(input: ForgeSlashCommandInput): string[] {
  return [...(input.forgeTools ?? ["forge_tool"])];
}

/** `/forge` takes only `--json`; any other word is refused instead of printing the status. */
function forgeArgumentRefusal(line: string, json: boolean): string | undefined {
  const extras = line.trim().split(/\s+/).slice(1).filter((arg) => arg !== "--json");
  if (extras.length === 0) return undefined;
  return formatUnexpectedArgumentsError({
    line, token: "/forge", args: extras.join(" "), json,
    accepts: "--json", valid: ["--json"], examples: ["/forge", "/forge --json"]
  });
}
