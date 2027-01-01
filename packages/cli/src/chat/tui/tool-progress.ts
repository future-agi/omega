import { partsOfDiff } from "../diff-lines.js";
import type { TuiTool, TuiToolCard } from "./types.js";
import { isWorkingTreeDiffCard } from "./tool-diff-evidence.js";
import { compactToolActionLabel, isMcpToolName, salientToolDetail, toolDisplayName } from "./tool-format.js";

export type ToolProgressCategory = "explore" | "edit" | "command" | "other";

const EXPLORATION_TOOL_OPERATION =
  /(?:^|[_.:-])(?:fetch|find|get|grep|inspect|list|lookup|navigate|open|query|read|recall|screenshot|search)(?:[_.:-]|$)/u;
const EDIT_TOOL_OPERATION =
  /(?:^|[_.:-])(?:file_write|write_file|create_file|file_edit|edit_file|str_replace|apply_patch|patch|file_delete|delete_file|write|edit)(?:[_.:-]|$)/u;
const COMMAND_TOOL_OPERATION =
  /(?:^|[_.:-])(?:terminal_exec|run_command|shell|bash|exec)(?:[_.:-]|$)/u;
const ACTION_TOOL_OPERATION =
  /(?:^|[_.:-])(?:add|apply|approve|cancel|click|commit|copy|create|delete|disable|dispatch|edit|enable|exec|forget|merge|move|patch|post|push|rebook|remember|remove|rename|reprovision|run|schedule|send|set|shell|spawn|start|stop|submit|tap|toggle|type|upload|write)(?:[_.:-]|$)/u;
const STATUS_TOOL =
  /(?:^|[_.:-])(?:society|workflow|organism|memory|tooling|framework|harness|component|realtime|safety|reality|process)_status$/u;

export function hasDiffPayload(text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false;
  return (
    text.startsWith("---") ||
    text.startsWith("diff ") ||
    text.includes("\n@@ ") ||
    text.includes("@@ -")
  );
}

export function classifyToolProgressCategory(
  tool: Pick<TuiToolCard, "name" | "state" | "output" | "raw">,
): ToolProgressCategory {
  // A group waits for the next step of the reply, and after `/diff` there may be none.
  if (tool.state !== "ok" || isWorkingTreeDiffCard(tool.name)) return "other";
  const normalizedName = tool.name.trim().toLowerCase();
  if (STATUS_TOOL.test(normalizedName)) return "other";
  if (
    EDIT_TOOL_OPERATION.test(normalizedName) ||
    (hasDiffPayload(tool.output ?? tool.raw) && !COMMAND_TOOL_OPERATION.test(normalizedName))
  ) {
    return "edit";
  }
  if (COMMAND_TOOL_OPERATION.test(normalizedName)) {
    return "command";
  }
  if (
    !hasDiffPayload(tool.output) &&
    !ACTION_TOOL_OPERATION.test(normalizedName) &&
    EXPLORATION_TOOL_OPERATION.test(normalizedName)
  ) {
    return "explore";
  }
  return "other";
}

function pluralizeLabel(label: string, count: number): string {
  if (count === 1) return label;
  return /(?:ch|sh|s|x|z)$/u.test(label) ? `${label}es` : `${label}s`;
}

export function summarizeExploreToolRun(tools: readonly { readonly name: string }[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const label = toolDisplayName(tool.name).toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([label, count]) => `${count} ${pluralizeLabel(label, count)}`);
  return parts.length > 2
    ? `${parts.slice(0, 2).join(" · ")} · +${parts.length - 2} more`
    : parts.join(" · ");
}

function parseDiffAddedRemoved(text: string | undefined): {
  readonly added: number;
  readonly removed: number;
} {
  if (!text) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  const lines = text.split("\n");
  for (const [at, part] of partsOfDiff(lines).entries()) {
    const line = lines[at]!;
    if (part === "outside" && (line.startsWith("+++") || line.startsWith("---"))) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

export interface ProgressGroupSummary {
  readonly category: ToolProgressCategory;
  readonly title: string;
  readonly summary: string;
  readonly totalMs: number;
  readonly added: number;
  readonly removed: number;
  readonly fileCount: number;
}

export function summarizeToolProgressGroup(tools: readonly TuiToolCard[]): ProgressGroupSummary {
  const totalMs = tools.reduce((sum, t) => sum + (t.elapsedMs ?? 0), 0);
  const category = tools.length > 0 ? classifyToolProgressCategory(tools[0]!) : "explore";

  if (category === "edit") {
    let added = 0;
    let removed = 0;
    const files = new Set<string>();
    for (const tool of tools) {
      if (tool.diffSummary !== undefined) {
        added += tool.diffSummary.totalAdded;
        removed += tool.diffSummary.totalRemoved;
        for (const f of tool.diffSummary.files) {
          files.add(f.path);
        }
      } else {
        const diffSrc = hasDiffPayload(tool.raw)
          ? tool.raw
          : hasDiffPayload(tool.output)
            ? tool.output
            : undefined;
        const delta = parseDiffAddedRemoved(diffSrc);
        added += delta.added;
        removed += delta.removed;
        const target = salientToolDetail(tool.detail, 120);
        if (target.length > 0) files.add(target);
      }
    }
    const fileCount = files.size > 0 ? files.size : tools.length;
    const deltaPart = added > 0 || removed > 0 ? ` (+${added} / -${removed})` : "";
    return {
      category,
      title: "Edited",
      summary: `${fileCount} file${fileCount === 1 ? "" : "s"}${deltaPart}`,
      totalMs,
      added,
      removed,
      fileCount,
    };
  }

  if (category === "command") {
    return {
      category,
      title: "Ran",
      summary: `${tools.length} command${tools.length === 1 ? "" : "s"}`,
      totalMs,
      added: 0,
      removed: 0,
      fileCount: 0,
    };
  }

  return {
    category: "explore",
    title: "Explored",
    summary: summarizeExploreToolRun(tools),
    totalMs,
    added: 0,
    removed: 0,
    fileCount: tools.length,
  };
}

export type GroupedProgressSegment =
  | {
      readonly kind: "group";
      readonly category: "explore" | "edit" | "command";
      readonly tools: readonly TuiToolCard[];
    }
  | { readonly kind: "single"; readonly tool: TuiToolCard };

export function coalesceProgressSegments(
  tools: readonly TuiToolCard[],
  minGroupSize = 2,
): readonly GroupedProgressSegment[] {
  const out: GroupedProgressSegment[] = [];
  let runCategory: "explore" | "edit" | "command" | undefined;
  let run: TuiToolCard[] = [];

  const flush = (): void => {
    if (run.length === 0) return;
    if (runCategory !== undefined && run.length >= minGroupSize) {
      out.push({ kind: "group", category: runCategory, tools: run });
    } else {
      for (const t of run) out.push({ kind: "single", tool: t });
    }
    runCategory = undefined;
    run = [];
  };

  for (const tool of tools) {
    const cat = classifyToolProgressCategory(tool);
    if (cat === "other") {
      flush();
      out.push({ kind: "single", tool });
      continue;
    }
    if (runCategory === cat) {
      run.push(tool);
    } else {
      flush();
      runCategory = cat;
      run = [tool];
    }
  }
  flush();
  return out;
}


/** Menlo-safe BMP Future AGI 4-pointed star shimmer spinner (`✧✦✶✦`) for live activity & swarm cards. */
export const FUTURE_AGI_STAR_SPINNER = ["✧", "✦", "✶", "✴", "✶", "✦"] as const;
export const FUTURE_AGI_STAR_STILL = "✦" as const;
export const LIVE_DIAMOND_SPINNER = FUTURE_AGI_STAR_SPINNER;

const READ_TOOL_RE = /(?:^|[_.:-])(?:file_read|read_file|read|cat|view)(?:[_.:-]|$)/u;
const SEARCH_TOOL_RE = /(?:^|[_.:-])(?:grep|file_search|find_files|find|glob|search|ripgrep|web_search|web_fetch|fetch)(?:[_.:-]|$)/u;

/** Crisp compact duration for live & settled tool activity cards (`420ms`, `1.2s`, `45s`, `13m 49s`, `1h 05m`). */
export function formatActivityDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 10) return `${totalSec.toFixed(1)}s`;
  const rounded = Math.round(totalSec);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSec = rounded % 60;
  if (mins < 60) return `${mins}m ${String(remSec).padStart(2, "0")}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, "0")}m`;
}

export interface ToolActivityCounts {
  readonly commands: number;
  readonly reads: number;
  readonly edits: number;
  readonly searches: number;
  readonly mcpCalls: number;
  readonly other: number;
  readonly failed: number;
  readonly running: number;
  readonly total: number;
}

export interface ToolActivityStepItem {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly detail: string;
  readonly summary?: string;
  readonly state: "running" | "ok" | "failed" | "pending";
  readonly elapsedMs?: number;
  readonly isMcp: boolean;
  readonly isFailure: boolean;
}

export interface ToolActivityRunSummary {
  readonly counts: ToolActivityCounts;
  readonly elapsedMs: number;
  readonly elapsedLabel: string;
  /** Structured settled breakdown: `19 commands · 1 file read · 4 MCP calls · 13m 49s`. */
  readonly breakdownText: string;
  readonly activeSteps: readonly ToolActivityStepItem[];
  /** Bounded 2-row live trail of most recently settled steps (oldest → newest). */
  readonly liveTrail: readonly ToolActivityStepItem[];
  /** Bounded salient settled steps (failures first, then edits, MCP calls, recent commands). */
  readonly keyActions: readonly ToolActivityStepItem[];
  readonly hasFailure: boolean;
  readonly hiddenCount: number;
}

type ToolLike = TuiToolCard | TuiTool;

function bucketOfTool(tool: Pick<ToolLike, "name" | "output" | "raw">): keyof Pick<
  ToolActivityCounts,
  "commands" | "reads" | "edits" | "searches" | "mcpCalls" | "other"
> {
  if (isMcpToolName(tool.name)) return "mcpCalls";
  const normalized = tool.name.trim().toLowerCase();
  if (COMMAND_TOOL_OPERATION.test(normalized)) return "commands";
  if (
    EDIT_TOOL_OPERATION.test(normalized) ||
    (hasDiffPayload(tool.output ?? tool.raw) && !COMMAND_TOOL_OPERATION.test(normalized))
  ) {
    return "edits";
  }
  if (READ_TOOL_RE.test(normalized)) return "reads";
  if (SEARCH_TOOL_RE.test(normalized)) return "searches";
  return "other";
}

function stepStateOf(state: string): ToolActivityStepItem["state"] {
  if (state === "running") return "running";
  if (state === "ok") return "ok";
  if (state === "queued" || state === "awaiting-approval") return "pending";
  return "failed";
}

function countSegment(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * Format structured breakdown segments: `19 commands · 1 file read · 4 MCP calls · 13m 49s`.
 */
export function formatToolActivityBreakdown(
  counts: Pick<ToolActivityCounts, "commands" | "reads" | "edits" | "searches" | "mcpCalls" | "other" | "failed">,
  elapsedMs?: number,
): string {
  const parts: string[] = [];
  if (counts.commands > 0) parts.push(countSegment(counts.commands, "command"));
  if (counts.reads > 0) parts.push(`${counts.reads} file${counts.reads === 1 ? "" : "s"} read`);
  if (counts.edits > 0) parts.push(`${counts.edits} file${counts.edits === 1 ? "" : "s"} edited`);
  if (counts.searches > 0) parts.push(countSegment(counts.searches, "search", "searches"));
  if (counts.mcpCalls > 0) parts.push(countSegment(counts.mcpCalls, "MCP call"));
  if (counts.other > 0) parts.push(countSegment(counts.other, "tool"));
  if (parts.length === 0) parts.push("0 tools");
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs > 0) {
    parts.push(formatActivityDuration(elapsedMs));
  }
  return parts.join(" · ");
}

/**
 * Summarize a live or settled multi-tool run into a crisp, scannable model:
 * - Structured breakdown replacing opaque `"Ran 19 commands"` lines
 * - Active running steps for the live spinner header
 * - Bounded 2-row live trail of recently settled steps
 * - Bounded salient key actions (prioritizing failures, edits, MCP calls, and latest commands)
 */
export function summarizeToolActivityRun(
  tools: readonly ToolLike[],
  options: {
    readonly elapsedMs?: number;
    readonly maxTrail?: number;
    readonly maxKeyActions?: number;
  } = {},
): ToolActivityRunSummary {
  const maxTrail = Math.max(0, Math.floor(options.maxTrail ?? 2));
  const maxKeyActions = Math.max(1, Math.floor(options.maxKeyActions ?? 4));
  let commands = 0;
  let reads = 0;
  let edits = 0;
  let searches = 0;
  let mcpCalls = 0;
  let other = 0;
  let failed = 0;
  let running = 0;
  let summedMs = 0;

  const items: ToolActivityStepItem[] = [];
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i]!;
    const bucket = bucketOfTool(tool);
    if (bucket === "commands") commands += 1;
    else if (bucket === "reads") reads += 1;
    else if (bucket === "edits") edits += 1;
    else if (bucket === "searches") searches += 1;
    else if (bucket === "mcpCalls") mcpCalls += 1;
    else other += 1;

    const st = stepStateOf(tool.state);
    if (st === "running") running += 1;
    if (st === "failed") failed += 1;
    if (tool.elapsedMs !== undefined && Number.isFinite(tool.elapsedMs)) {
      summedMs += Math.max(0, tool.elapsedMs);
    }

    const detail = salientToolDetail(tool.detail, 72);
    const id = "id" in tool && typeof tool.id === "string" ? tool.id : `step-${i}`;
    items.push({
      id,
      name: tool.name,
      label: compactToolActionLabel(tool.name, detail, 64),
      detail,
      ...(tool.summary !== undefined && tool.summary.length > 0 ? { summary: tool.summary } : {}),
      state: st,
      ...(tool.elapsedMs !== undefined ? { elapsedMs: tool.elapsedMs } : {}),
      isMcp: bucket === "mcpCalls",
      isFailure: st === "failed",
    });
  }

  const elapsedMs = options.elapsedMs ?? summedMs;
  const counts: ToolActivityCounts = {
    commands,
    reads,
    edits,
    searches,
    mcpCalls,
    other,
    failed,
    running,
    total: tools.length,
  };

  const activeSteps = items.filter((item) => item.state === "running");
  const settledItems = items.filter((item) => item.state === "ok" || item.state === "failed");
  const liveTrail = maxTrail > 0 ? settledItems.slice(-maxTrail) : [];

  // Key actions for settled summary: failures first, then edits, then MCP calls, then newest remaining steps.
  const picked: ToolActivityStepItem[] = [];
  const pickedIds = new Set<string>();
  const addPicked = (candidates: readonly ToolActivityStepItem[]): void => {
    for (const item of candidates) {
      if (picked.length >= maxKeyActions) return;
      if (pickedIds.has(item.id)) continue;
      pickedIds.add(item.id);
      picked.push(item);
    }
  };
  addPicked(settledItems.filter((item) => item.isFailure));
  addPicked(settledItems.filter((item) => EDIT_TOOL_OPERATION.test(item.name.toLowerCase())));
  addPicked(settledItems.filter((item) => item.isMcp));
  addPicked([...settledItems].reverse());

  const hiddenCount = Math.max(0, settledItems.length - picked.length);
  return {
    counts,
    elapsedMs,
    elapsedLabel: formatActivityDuration(elapsedMs),
    breakdownText: formatToolActivityBreakdown(counts, elapsedMs),
    activeSteps,
    liveTrail,
    keyActions: picked,
    hasFailure: failed > 0,
    hiddenCount,
  };
}
