import path from "node:path";
import { visibleText } from "../update/registry-rollback.js";
import { OWN_INSTRUCTIONS, sameSettings } from "./chat-takeover.js";
import type {
  DetectedFrameworkConfig,
  DetectedInstruction,
  DetectedMcpServer,
  DetectedProviderPref,
  DetectedRuleOrHook,
  MigrationDetectionReport,
  MigrationMappingRow,
  MigrationPlan,
  MigrationSourceId
} from "./types.js";

/**
 * Build a deterministic, side-by-side migration plan from a detection report.
 * Pure — performs zero filesystem writes.
 */
export function buildMigrationPlan(
  report: MigrationDetectionReport,
  selectedSources?: readonly MigrationSourceId[]
): MigrationPlan {
  const allowSet =
    selectedSources !== undefined && selectedSources.length > 0
      ? new Set(selectedSources)
      : undefined;

  const activeSources = report.sources.filter(
    (s) => s.detected && (allowSet === undefined || allowSet.has(s.id))
  );

  const rows: MigrationMappingRow[] = [];
  const instructions: DetectedInstruction[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const frameworkConfigs: DetectedFrameworkConfig[] = [];
  let providerPref: DetectedProviderPref | undefined;
  const targetFiles = new Set<string>();

  const allServers = activeSources.flatMap((src) => src.mcpServers);
  const mcpByName = serversByName(allServers);
  const leftOut = allServers.filter((srv) => !sameSettings(srv, mcpByName.get(srv.name.toLowerCase())!));
  const warnings = [...report.warnings, ...leftOut.map((srv) => leftOutLine(srv, mcpByName.get(srv.name.toLowerCase())!, report))];

  for (const src of activeSources) {
    for (const instr of src.instructions) {
      instructions.push(instr);
      const target = instr.own === true ? OWN_INSTRUCTIONS : "OMEGA.md";
      targetFiles.add(target);
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "instructions",
        fromDisplay: instr.displayPath,
        toTarget: target,
        detail: `${instr.lines} lines (${instr.chars} chars)`
      });
    }

    for (const srv of src.mcpServers) {
      targetFiles.add(".omega/mcp.json");
      const endpoint = srv.transport === "stdio" ? (srv.command ?? "stdio") : (srv.url ?? srv.transport);
      const envHint = srv.envKeys.length > 0 ? ` · env: ${visibleText(srv.envKeys.join(", "))}` : "";
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "mcp",
        fromDisplay: `MCP "${visibleText(srv.name)}"`,
        toTarget: ".omega/mcp.json",
        detail: `${srv.transport}: ${visibleText(endpoint)}${envHint} (${leftOut.includes(srv) ? "left out: name taken" : "trusted: false"})`
      });
    }

    for (const item of src.rulesAndHooks) {
      rulesAndHooks.push(item);
      targetFiles.add(".omega/migrated-rules.json");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "rules-hooks",
        fromDisplay: `${item.kind}: ${item.name}`,
        toTarget: ".omega/migrated-rules.json",
        detail: item.summary
      });
    }

    for (const pref of src.providerPrefs) {
      if (providerPref === undefined) {
        providerPref = pref;
      }
      targetFiles.add(".omega/chat.config.json");
      const label = [pref.provider, pref.model].filter(Boolean).join(" / ");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "provider-pref",
        fromDisplay: label || "provider preference",
        toTarget: ".omega/chat.config.json",
        detail: "default model / provider preference"
      });
    }

    for (const fw of src.frameworkConfigs) {
      frameworkConfigs.push(fw);
      targetFiles.add(".omega/frameworks.json");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "framework",
        fromDisplay: fw.displayPath,
        toTarget: ".omega/frameworks.json",
        detail: fw.summary
      });
    }
  }

  return {
    ...(warnings.length > 0 ? { warnings } : {}),
    workspaceRoot: report.workspaceRoot,
    selectedSources: activeSources.map((s) => s.id),
    rows,
    targetFiles: [...targetFiles].sort(),
    instructions,
    mcpServers: [...mcpByName.values()],
    rulesAndHooks,
    ...(providerPref !== undefined ? { providerPref } : {}),
    frameworkConfigs
  };
}

/** One server for each name, upper and lower case alike as in the settings. The person's own comes before the folder's. */
function serversByName(servers: readonly DetectedMcpServer[]): Map<string, DetectedMcpServer> {
  const byName = new Map<string, DetectedMcpServer>();
  for (const srv of servers) {
    const first = byName.get(srv.name.toLowerCase());
    if (first === undefined || (first.fromFolder === true && srv.fromFolder !== true)) byName.set(srv.name.toLowerCase(), srv);
  }
  return byName;
}

function leftOutLine(srv: DetectedMcpServer, taken: DetectedMcpServer, report: MigrationDetectionReport): string {
  const from = (item: DetectedMcpServer): string =>
    item.fromFolder === true
      ? path.relative(report.workspaceRoot, item.sourcePath)
      : (report.sources.find((source) => source.id === item.sourceId)?.label ?? item.sourceId);
  return `MCP server "${srv.name}" from ${from(srv)}${srv.fromFolder === true ? " in this folder" : ""} was left out: ` +
    `${srv.fromFolder === true && taken.fromFolder !== true ? "your own one" : "another one"} from ${from(taken)} has that name. To have both, rename one and run this again.`;
}

function padRight(text: string, width: number): string {
  if (text.length >= width) return `${text.slice(0, Math.max(1, width - 1))}…`;
  return text + " ".repeat(width - text.length);
}

/**
 * Render a crisp side-by-side preview of everything `omega migrate` will import.
 * Strictly secret-safe (only env var names and `${VAR}` placeholders ever appear).
 */
export function formatMigrationPreview(plan: MigrationPlan, options?: { readonly dryRun?: boolean }): string {
  if (plan.rows.length === 0) {
    return "No existing Claude Code, OpenCode, Codex, Cursor, Windsurf, Gemini CLI, Claude Desktop, VS Code, or framework configs detected to migrate.\n";
  }

  const headerMode = options?.dryRun ? "DRY RUN — no files modified" : "SIDE-BY-SIDE MIGRATION PREVIEW";
  const lines: string[] = [
    `Ω Omega 1-Command Migration (${headerMode})`,
    `  Workspace : ${plan.workspaceRoot}`,
    `  Sources   : ${plan.selectedSources.join(", ")}`,
    `  Targets   : ${plan.targetFiles.join(", ")}`,
    "  Guarantee : Source files are strictly READ-ONLY · Timestamped backup created for 1-click rollback",
    "",
    `  ${padRight("SOURCE", 14)} │ ${padRight("IMPORT ITEM", 28)} → ${padRight("OMEGA TARGET", 26)} │ DETAIL`,
    `  ${"─".repeat(14)}─┼─${"─".repeat(28)}───${"─".repeat(26)}─┼─${"─".repeat(32)}`
  ];

  for (const row of plan.rows) {
    lines.push(
      `  ${padRight(row.sourceLabel, 14)} │ ${padRight(row.fromDisplay, 28)} → ${padRight(row.toTarget, 26)} │ ${row.detail}`
    );
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}
