import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { estimateContextTokens } from "./context-budget.js";
import type { PrunePlan } from "./runtime-velocity/cache-economics.js";
import type { JsonObject, JsonValue, Message } from "./types.js";

export const COMMAND_OUTPUT_APEX_HEAD_SHARE = 0.33;

export const BUILTIN_ARG_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  shell: {
    cmd: "command",
    script: "command",
    timeout_seconds: "timeoutMs",
    timeoutSeconds: "timeoutMs",
    timeout_sec: "timeoutMs",
    timeout: "timeoutMs",
  },
  file_read: {
    file_path: "path",
    filePath: "path",
    filename: "path",
    file: "path",
    absolute_path: "path",
    start_line: "offset",
    line: "offset",
    lines: "limit",
    max_lines: "limit",
  },
  file_write: {
    file_path: "path",
    filePath: "path",
    filename: "path",
    file: "path",
    absolute_path: "path",
    contents: "content",
    text: "content",
    data: "content",
  },
  edit_file: {
    file_path: "path",
    filePath: "path",
    filename: "path",
    file: "path",
    absolute_path: "path",
    old_string: "oldString",
    new_string: "newString",
    old_str: "oldString",
    new_str: "newString",
    oldText: "oldString",
    newText: "newString",
    old: "oldString",
    new: "newString",
  },
};

const SECONDS_TIMEOUT_ALIASES = new Set([
  "timeout",
  "timeout_seconds",
  "timeoutSeconds",
  "timeout_sec",
]);

export function normalizeBuiltinToolArgs(toolName: string, args: JsonObject): JsonObject {
  const map = BUILTIN_ARG_ALIASES[toolName];
  if (map === undefined) return args;
  let changed = false;
  const out: Record<string, JsonValue> = Object.assign(Object.create(null), args);
  for (const [from, to] of Object.entries(map)) {
    if (Object.hasOwn(out, from)) {
      changed = true;
      if (!Object.hasOwn(out, to)) {
        let val = out[from]!;
        if (toolName === "shell" && to === "timeoutMs") {
          const coerced =
            typeof val === "string" && /^\d+(\.\d+)?$/u.test(val.trim()) ? Number(val.trim()) : val;
          if (typeof coerced === "number" && Number.isFinite(coerced) && coerced > 0) {
            val =
              SECONDS_TIMEOUT_ALIASES.has(from) && coerced <= 86_400
                ? Math.round(coerced * 1000)
                : coerced;
          }
        }
        out[to] = val;
      }
      delete out[from];
    }
  }
  if (
    toolName === "shell" &&
    typeof out.timeoutMs === "string" &&
    /^\d+(\.\d+)?$/u.test(out.timeoutMs.trim())
  ) {
    out.timeoutMs = Number(out.timeoutMs.trim());
    changed = true;
  }
  if (toolName === "edit_file" && Array.isArray(out.edits)) {
    let editsChanged = false;
    const mapped = out.edits.map((item) => {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const next = normalizeBuiltinToolArgs("edit_file", item as JsonObject);
        if (next !== item) editsChanged = true;
        return next;
      }
      return item;
    });
    if (editsChanged) {
      out.edits = mapped;
      changed = true;
    }
  }
  return changed ? (out as JsonObject) : args;
}

export function formatBuiltinToolParameterSignature(
  toolName: string,
  schema: unknown,
): string | undefined {
  if (!Object.hasOwn(BUILTIN_ARG_ALIASES, toolName)) return undefined;
  if (schema === undefined || schema === null || typeof schema !== "object") return undefined;
  const record = schema as Record<string, unknown>;
  const props = record["properties"];
  if (props === undefined || props === null || typeof props !== "object" || Array.isArray(props))
    return undefined;
  const rawReq = record["required"];
  const required = new Set(
    Array.isArray(rawReq) ? rawReq.filter((k): k is string => typeof k === "string") : [],
  );
  const entries = Object.entries(props as Record<string, unknown>).map(([param, def]) => {
    const defType =
      def !== null &&
      typeof def === "object" &&
      !Array.isArray(def) &&
      typeof (def as Record<string, unknown>)["type"] === "string"
        ? ((def as Record<string, unknown>)["type"] as string)
        : "any";
    return `${param} (${defType}${required.has(param) ? ", required" : ", optional"})`;
  });
  return entries.length > 0 ? entries.join(", ") : undefined;
}

export interface StepwisePrunerOptions {
  readonly atTokens?: number;
  readonly stepTokens?: number;
  readonly minChars?: number;
  readonly keepRecent?: number;
  readonly outputDir?: string;
}

export class StepwiseToolResultPruner {
  private readonly notes = new Map<string, string>();
  private readonly atTokens: number;
  private readonly stepTokens: number;
  private readonly minChars: number;
  private readonly keepRecent: number;
  private readonly outputDir: string;
  private nextAt: number;
  private saved = 0;

  constructor(options: StepwisePrunerOptions = {}) {
    this.atTokens = options.atTokens ?? 120_000;
    this.stepTokens = options.stepTokens ?? 100_000;
    this.minChars = options.minChars ?? 4_000;
    this.keepRecent = options.keepRecent ?? 10;
    this.outputDir = options.outputDir ?? path.join(tmpdir(), "omega-pruned");
    this.nextAt = this.atTokens;
  }

  private applyExisting(messages: readonly Message[]): Message[] {
    if (this.notes.size === 0) return [...messages];
    return messages.map((m) =>
      m.role === "tool" && m.toolCallId !== undefined && this.notes.has(m.toolCallId)
        ? { ...m, content: this.notes.get(m.toolCallId)! }
        : m,
    );
  }

  private makeDiskPointer(toolName: string | undefined, text: string): string {
    mkdirSync(this.outputDir, { recursive: true });
    const file = path.join(this.outputDir, `pruned-${process.pid}-${++this.saved}.txt`);
    writeFileSync(file, text, "utf8");
    const lines = text === "" ? 0 : text.split("\n").length;
    let tail = text.replace(/\n+$/u, "").split("\n").slice(-3).join("\n");
    if (tail.length > 300) tail = `…${tail.slice(-300)}`;
    return `[Output of ${toolName ?? "tool"} (${text.length} chars, ${lines} lines) archived to preserve working memory. Full text: ${file} (use file_read or grep -n). Ended with:\n${tail}]`;
  }

  prune(
    messages: readonly Message[],
    pays?: (plan: PrunePlan) => boolean,
  ): { readonly messages: Message[]; readonly stepped: boolean } {
    if (!(this.atTokens > 0)) return { messages: [...messages], stepped: false };
    let current = this.applyExisting(messages);
    let stepped = false;
    if (estimateContextTokens(current) >= this.nextAt) {
      const toolIndices: number[] = [];
      for (let i = 0; i < current.length; i += 1) {
        if (current[i]!.role === "tool") toolIndices.push(i);
      }
      const cutoff = Math.max(0, toolIndices.length - this.keepRecent);
      if (
        pays !== undefined &&
        !isPaidBack(
          pays,
          current,
          toolIndices.slice(0, cutoff),
          (m) =>
            typeof m.content === "string" &&
            m.content.length >= this.minChars &&
            m.toolCallId !== undefined &&
            !this.notes.has(m.toolCallId),
        )
      )
        return { messages: current, stepped: false };
      for (let k = 0; k < cutoff; k += 1) {
        const m = current[toolIndices[k]!]!;
        const id = m.toolCallId;
        if (id === undefined || this.notes.has(id) || typeof m.content !== "string") continue;
        if (m.content.length < this.minChars) continue;
        try {
          this.notes.set(id, this.makeDiskPointer(m.name, m.content));
          stepped = true;
        } catch {
          // Non-fatal
        }
      }
      current = this.applyExisting(messages);
      this.nextAt = Math.max(this.atTokens, estimateContextTokens(current) + this.stepTokens);
    }
    return { messages: current, stepped };
  }
}

export function buildEpisodicInvariantLedger(input: {
  readonly goal: string;
  readonly modifiedFiles: readonly string[];
}): string {
  const goalSnippet = input.goal.trim().slice(0, 600);
  const files =
    input.modifiedFiles.length > 0 ? input.modifiedFiles.slice(0, 24).join(", ") : "(none yet)";
  return [
    "[Episodic Invariant Ledger — Pinned Task Anchor]",
    `Goal: ${goalSnippet}`,
    `Modified workspace files: ${files}`,
    "Invariant: verify every stated requirement against actual files/outputs before finishing.",
  ].join("\n");
}

export class BasalGangliaStagnationTracker {
  private readonly recentSignatures: string[] = [];
  private pivotsUsed = 0;
  private lastPivotTurn = -100;
  private lastInspectedToolIndex = -1;

  constructor(
    private readonly triggerStreak = 3,
    private readonly maxPivots = 2,
    private readonly cooldownTurns = 5,
  ) {}

  private extractFailureSignature(msg: Message): string | undefined {
    if (msg.role !== "tool" || typeof msg.content !== "string") return undefined;
    const raw = msg.content;
    const tool = msg.name ?? "tool";
    let failed = false;
    let snippet = "";
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (parsed.ok === false) {
          failed = true;
          snippet = String(parsed.error ?? "").slice(0, 140);
        } else if (typeof parsed.exitCode === "number" && parsed.exitCode !== 0) {
          failed = true;
          const err = String(parsed.stderr ?? parsed.stdout ?? "")
            .trim()
            .split("\n")
            .slice(-2)
            .join(" ");
          snippet = `exit=${parsed.exitCode} ${err.slice(0, 140)}`;
        }
      }
    } catch {
      if (/\[exit code [1-9]|"ok":false|error:/iu.test(raw)) {
        failed = true;
        snippet = raw.slice(0, 140);
      }
    }
    if (!failed) return undefined;
    const normalized = snippet
      .replace(/\b\d+\b/gu, "#")
      .replace(/\s+/gu, " ")
      .trim()
      .toLowerCase();
    return `${tool}:${normalized}`;
  }

  observe(messages: readonly Message[], turn: number): string | undefined {
    let sawNewTool = false;
    let turnFailureSig: string | undefined;
    for (let i = this.lastInspectedToolIndex + 1; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role !== "tool") continue;
      this.lastInspectedToolIndex = i;
      sawNewTool = true;
      const sig = this.extractFailureSignature(m);
      if (sig !== undefined) turnFailureSig = sig;
    }
    if (!sawNewTool) return undefined;
    if (turnFailureSig === undefined) {
      this.recentSignatures.length = 0;
      return undefined;
    }
    this.recentSignatures.push(turnFailureSig);
    if (this.recentSignatures.length > this.triggerStreak) this.recentSignatures.shift();
    if (
      this.recentSignatures.length === this.triggerStreak &&
      this.recentSignatures.every((s) => s === turnFailureSig) &&
      this.pivotsUsed < this.maxPivots &&
      turn - this.lastPivotTurn >= this.cooldownTurns
    ) {
      this.pivotsUsed += 1;
      this.lastPivotTurn = turn;
      this.recentSignatures.length = 0;
      return `[Metacognitive Pivot] Your last ${this.triggerStreak} attempts hit the same failure signature (${turnFailureSig}). Do NOT repeat this approach. Re-read the actual file or error output, run \`git diff --stat\` (revert broken edits if needed), and try a structurally different root-cause hypothesis.`;
    }
    return undefined;
  }
}

export function isPrematureStopResponse(text: string, hasPriorToolCalls: boolean): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (hasPriorToolCalls) return false;
  if (trimmed.length > 900) return false;
  return /^(?:let me|i(?:'ll| will| am going to| should| need to)|first,? i(?:'ll| will)|next,? i(?:'ll| will)|plan:|step 1[:.)])/iu.test(
    trimmed,
  );
}

export function isApexHeadlessMode(): boolean {
  const surface = (
    process.env["OMEGA_CHAT_TOOL_SURFACE"] ??
    process.env["OMEGA_TOOL_SURFACE"] ??
    ""
  )
    .trim()
    .toLowerCase();
  return surface === "apex";
}

export function isApexTailWeightEnabled(): boolean {
  return (
    isApexHeadlessMode() ||
    /^(1|true|on)$/iu.test((process.env["OMEGA_APEX_TAIL_WEIGHT"] ?? "").trim())
  );
}

export interface ApexFeatureFlags {
  readonly apexMode: boolean;
  readonly prunerEnabled: boolean;
  readonly prunerMinTurn: number;
  readonly stagnationPivotEnabled: boolean;
  readonly prematureStopGuardEnabled: boolean;
  readonly fileBackedStdioEnabled: boolean;
}

function parseBoolEnvFlag(raw: string | undefined): boolean | undefined {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "off") return false;
  return undefined;
}

/**
 * Resolve Omega-Apex feature flags from environment variables with safe-by-default ergonomics:
 * - Stepwise cache-safe tool-result pruner (B1) defaults ON for long sessions (turn >= 6) and
 *   turn >= 1 in explicit `--apex` mode; opt out via `OMEGA_APEX_PRUNER=0`.
 * - Basal-ganglia stagnation pivot (B2) defaults ON (zero overhead on healthy runs); opt out via
 *   `OMEGA_APEX_STAGNATION_PIVOT=0`.
 * - Premature-stop guard stays opt-in (`--apex` or `OMEGA_PREMATURE_STOP_GUARD=1`).
 * - File-backed shell stdio defaults ON for headless/non-TTY runs and `--apex`; opt out via
 *   `OMEGA_SHELL_FILE_STDIO=0` or `OMEGA_APEX_FILE_STDIO=0`.
 */
export function resolveApexFeatureFlags(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly isTty?: boolean; readonly chatSession?: boolean },
): ApexFeatureFlags {
  const surface = (env["OMEGA_CHAT_TOOL_SURFACE"] ?? env["OMEGA_TOOL_SURFACE"] ?? "")
    .trim()
    .toLowerCase();
  const apexMode = surface === "apex";
  const chatSession = options?.chatSession ?? parseBoolEnvFlag(env["OMEGA_CHAT_SESSION"]) === true;
  const prunerExplicit = parseBoolEnvFlag(env["OMEGA_APEX_PRUNER"]);
  const stagnationExplicit = parseBoolEnvFlag(env["OMEGA_APEX_STAGNATION_PIVOT"]);
  const stopGuardExplicit = parseBoolEnvFlag(env["OMEGA_PREMATURE_STOP_GUARD"]);
  const stdioExplicit = parseBoolEnvFlag(
    env["OMEGA_SHELL_FILE_STDIO"] ?? env["OMEGA_APEX_FILE_STDIO"],
  );
  const isTty = options?.isTty ?? process.stdout?.isTTY === true;
  return {
    apexMode,
    prunerEnabled: prunerExplicit ?? (apexMode || chatSession),
    prunerMinTurn: apexMode || prunerExplicit === true ? 1 : 6,
    stagnationPivotEnabled: stagnationExplicit ?? (apexMode || chatSession),
    prematureStopGuardEnabled: stopGuardExplicit ?? apexMode,
    fileBackedStdioEnabled: stdioExplicit ?? (apexMode || !isTty),
  };
}

/** Whether pruning is worth the prefix cache it throws away, as `pays` decides it; a step with nothing to prune is not taken. */
function isPaidBack(
  pays: (plan: PrunePlan) => boolean,
  messages: readonly Message[],
  older: readonly number[],
  isPrunable: (message: Message) => boolean,
): boolean {
  const old = older.filter((index) => isPrunable(messages[index]!));
  return old.length > 0 && pays(prunePlan(messages, old));
}

/** What replacing the messages at `old` by pointers does to the request: all behind the first of them is written to the cache again. */
function prunePlan(messages: readonly Message[], old: readonly number[]): PrunePlan {
  const droppedTokens = estimateContextTokens(old.map((index) => messages[index]!));
  const behindFirst = estimateContextTokens(messages.slice(old[0]));
  return {
    usedTokens: estimateContextTokens(messages),
    rewrittenTokens: Math.max(0, behindFirst - droppedTokens),
    droppedTokens,
  };
}
