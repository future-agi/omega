/**
 * Code-Mode Batched Tool Executor, Virtual Tool Output Filter, and Living Swarm Memory.
 *
 * Cuts multi-agent turn overhead and context noise dramatically:
 *   - `SwarmCodeModeExecutor`: runs batched tool pipelines in 1 model turn instead of N round-trips.
 *   - `VirtualToolOutputFilter`: strips repetitive logs while keeping errors, assertions, and stack frames.
 *   - `SwarmMemory`: cross-run episodic/semantic/procedural learning with credit tracking so PR #50
 *     avoids the failures and redundant turns of PR #1.
 */

import { randomUUID } from "node:crypto";
import { ownField } from "./internal/own.js";

/** One tool call inside a batched Code-Mode execution plan. */
export interface CodeModeStep {
  readonly stepId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly stopOnError?: boolean | undefined;
}

/** Per-step receipt produced by `SwarmCodeModeExecutor`. */
export interface CodeModeStepResult {
  readonly stepId: string;
  readonly toolName: string;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string | undefined;
  readonly durationMs: number;
  readonly filteredBytesSaved: number;
}

/** Aggregate result for one batched Code-Mode turn. */
export interface CodeModeBatchResult {
  readonly batchId: string;
  readonly stepsExecuted: number;
  readonly turnsUsed: 1;
  readonly naiveBaselineTurns: number;
  readonly turnReductionRatio: number;
  readonly totalBytesSaved: number;
  readonly allSucceeded: boolean;
  readonly results: readonly CodeModeStepResult[];
}

/** Registered tool handler invoked inside a Code-Mode batch. */
export type CodeModeToolHandler = (
  input: Readonly<Record<string, unknown>>,
) => Promise<unknown> | unknown;

/** Filtered output summary emitted by `VirtualToolOutputFilter`. */
export interface FilteredToolOutput {
  readonly filteredText: string;
  readonly originalBytes: number;
  readonly filteredBytes: number;
  readonly reductionRatio: number;
  readonly keptLines: number;
  readonly droppedLines: number;
}

/** Configuration for `VirtualToolOutputFilter`. */
export interface OutputFilterOptions {
  readonly maxOutputLines?: number | undefined;
  readonly headLines?: number | undefined;
  readonly tailLines?: number | undefined;
}

const SIGNAL_LINE_PATTERN =
  /\b(?:error|fail(?:ed|ure)?|exception|assert(?:ion)?|panic|fatal|traceback|expected|received|warning|PASS|FAIL|✗|×)\b|^\s+at\s+/i;

/** Deterministic noise filter that preserves high-signal diagnostics and collapses repetitive chatter. */
export class VirtualToolOutputFilter {
  private readonly maxOutputLines: number;
  private readonly headLines: number;
  private readonly tailLines: number;

  constructor(options?: OutputFilterOptions) {
    this.maxOutputLines = ownField(options, "maxOutputLines") ?? 40;
    this.headLines = ownField(options, "headLines") ?? 6;
    this.tailLines = ownField(options, "tailLines") ?? 8;
  }

  /** Filter raw stdout/stderr text and return exact compression metrics. */
  filter(rawText: string): FilteredToolOutput {
    const originalBytes = Buffer.byteLength(rawText, "utf8");
    const lines = rawText.split(/\r?\n/);
    if (lines.length <= this.maxOutputLines) {
      return {
        filteredText: rawText,
        originalBytes,
        filteredBytes: originalBytes,
        reductionRatio: 0,
        keptLines: lines.length,
        droppedLines: 0,
      };
    }

    const keptIndices = new Set<number>();
    for (let i = 0; i < Math.min(this.headLines, lines.length); i += 1) {
      keptIndices.add(i);
    }
    for (let i = Math.max(0, lines.length - this.tailLines); i < lines.length; i += 1) {
      keptIndices.add(i);
    }

    const seenSignals = new Set<string>();
    for (let i = 0; i < lines.length; i += 1) {
      if (keptIndices.size >= this.maxOutputLines) break;
      const line = lines[i];
      if (line === undefined) continue;
      if (SIGNAL_LINE_PATTERN.test(line)) {
        const normalized = line.trim();
        if (!seenSignals.has(normalized)) {
          seenSignals.add(normalized);
          keptIndices.add(i);
        }
      }
    }

    const sorted = [...keptIndices].sort((a, b) => a - b);
    const out: string[] = [];
    let last = -1;
    let dropped = 0;
    for (const idx of sorted) {
      if (last !== -1 && idx > last + 1) {
        const gap = idx - last - 1;
        dropped += gap;
        out.push(`... [${gap} repetitive lines omitted] ...`);
      }
      const line = lines[idx];
      if (line !== undefined) {
        out.push(line);
      }
      last = idx;
    }

    const filteredText = out.join("\n");
    const filteredBytes = Buffer.byteLength(filteredText, "utf8");
    const reductionRatio =
      originalBytes > 0 ? Math.max(0, (originalBytes - filteredBytes) / originalBytes) : 0;

    return {
      filteredText,
      originalBytes,
      filteredBytes,
      reductionRatio: Number(reductionRatio.toFixed(4)),
      keptLines: sorted.length,
      droppedLines: dropped,
    };
  }
}

/** Batched Code-Mode tool executor with integrated virtual output filtering. */
export class SwarmCodeModeExecutor {
  private readonly handlers = new Map<string, CodeModeToolHandler>();
  private readonly outputFilter: VirtualToolOutputFilter;

  constructor(outputFilter = new VirtualToolOutputFilter()) {
    this.outputFilter = outputFilter;
  }

  /** Register a named tool callable inside Code-Mode batches. */
  registerTool(toolName: string, handler: CodeModeToolHandler): void {
    this.handlers.set(toolName, handler);
  }

  /** List all registered tool names. */
  listTools(): readonly string[] {
    return [...this.handlers.keys()].sort();
  }

  /** Execute a multi-step tool batch in a single orchestrated turn. */
  async executeBatch(steps: readonly CodeModeStep[]): Promise<CodeModeBatchResult> {
    const results: CodeModeStepResult[] = [];
    let totalBytesSaved = 0;
    let allSucceeded = true;

    for (const step of steps) {
      const start = performance.now();
      const handler = this.handlers.get(step.toolName);
      if (handler === undefined) {
        allSucceeded = false;
        results.push({
          stepId: step.stepId,
          toolName: step.toolName,
          ok: false,
          error: `Unknown tool: ${step.toolName}`,
          durationMs: Number((performance.now() - start).toFixed(3)),
          filteredBytesSaved: 0,
        });
        if (ownField(step, "stopOnError") !== false) break;
        continue;
      }

      try {
        let output = await handler(step.input);
        let filteredBytesSaved = 0;
        if (typeof output === "string") {
          const filtered = this.outputFilter.filter(output);
          output = filtered.filteredText;
          filteredBytesSaved = Math.max(0, filtered.originalBytes - filtered.filteredBytes);
          totalBytesSaved += filteredBytesSaved;
        }
        results.push({
          stepId: step.stepId,
          toolName: step.toolName,
          ok: true,
          output,
          durationMs: Number((performance.now() - start).toFixed(3)),
          filteredBytesSaved,
        });
      } catch (err) {
        allSucceeded = false;
        results.push({
          stepId: step.stepId,
          toolName: step.toolName,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Number((performance.now() - start).toFixed(3)),
          filteredBytesSaved: 0,
        });
        if (ownField(step, "stopOnError") !== false) break;
      }
    }

    const naiveBaselineTurns = Math.max(1, steps.length);
    const turnReductionRatio =
      naiveBaselineTurns > 1
        ? Number(((naiveBaselineTurns - 1) / naiveBaselineTurns).toFixed(4))
        : 0;

    return {
      batchId: `batch_${randomUUID()}`,
      stepsExecuted: results.length,
      turnsUsed: 1,
      naiveBaselineTurns,
      turnReductionRatio,
      totalBytesSaved,
      allSucceeded,
      results,
    };
  }
}

/** Category of learned cross-run swarm knowledge. */
export type SwarmMemoryKind = "episodic" | "semantic" | "procedural" | "taste";

/** Single learned lesson stored inside `SwarmMemory`. */
export interface SwarmMemoryEntry {
  readonly entryId: string;
  readonly memoryScope: string;
  readonly kind: SwarmMemoryKind;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly confidence: number;
  readonly uses: number;
  readonly successes: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Optional external memory backend adapter (e.g. `@omega/memory` bridge). */
export interface SwarmMemoryBackingStore {
  put(entry: SwarmMemoryEntry): Promise<void> | void;
  query(
    memoryScope: string,
    queryText: string,
    limit: number,
  ): Promise<readonly SwarmMemoryEntry[]> | readonly SwarmMemoryEntry[];
}

/** Input for recording a cross-run swarm lesson. */
export interface RememberLessonInput {
  readonly memoryScope: string;
  readonly kind: SwarmMemoryKind;
  readonly summary: string;
  readonly tags?: readonly string[] | undefined;
  readonly confidence?: number | undefined;
}

function tokenize(text: string): Set<string> {
  const parts = text.toLowerCase().split(/[^a-z0-9_/-]+/);
  const out = new Set<string>();
  for (const part of parts) {
    if (part.length >= 2) out.add(part);
  }
  return out;
}

/** Living cross-run swarm memory for repo patterns, CI gotchas, and reviewer taste. */
export class SwarmMemory {
  private readonly entries = new Map<string, SwarmMemoryEntry>();
  private readonly backing?: SwarmMemoryBackingStore | undefined;

  constructor(backing?: SwarmMemoryBackingStore) {
    this.backing = backing;
  }

  /** Record a new learned lesson and optionally persist to a connected backing store. */
  async remember(input: RememberLessonInput): Promise<SwarmMemoryEntry> {
    const now = Date.now();
    const entry: SwarmMemoryEntry = {
      entryId: `mem_${randomUUID()}`,
      memoryScope: input.memoryScope,
      kind: input.kind,
      summary: input.summary,
      tags: [...(ownField(input, "tags") ?? [])],
      confidence: Math.min(1, Math.max(0, ownField(input, "confidence") ?? 0.8)),
      uses: 0,
      successes: 0,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.entries.set(entry.entryId, entry);
    if (this.backing !== undefined) {
      await this.backing.put(entry);
    }
    return entry;
  }

  /** Record whether applying a recalled lesson succeeded or failed to update causal credit. */
  recordOutcome(entryId: string, succeeded: boolean): SwarmMemoryEntry | undefined {
    const existing = this.entries.get(entryId);
    if (existing === undefined) return undefined;
    const uses = existing.uses + 1;
    const successes = existing.successes + (succeeded ? 1 : 0);
    const updatedConfidence = Number(
      Math.min(0.99, Math.max(0.05, (existing.confidence * 2 + successes / uses) / 3)).toFixed(4),
    );
    const updated: SwarmMemoryEntry = {
      ...existing,
      uses,
      successes,
      confidence: updatedConfidence,
      updatedAtMs: Date.now(),
    };
    this.entries.set(entryId, updated);
    return updated;
  }

  /** Retrieve highest-relevance memories for a scope and query text. */
  async recall(
    memoryScope: string,
    queryText: string,
    limit = 8,
  ): Promise<readonly SwarmMemoryEntry[]> {
    const queryTokens = tokenize(queryText);
    const candidates: SwarmMemoryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.memoryScope === memoryScope || entry.memoryScope === "global") {
        candidates.push(entry);
      }
    }
    if (this.backing !== undefined) {
      const external = await this.backing.query(memoryScope, queryText, limit);
      const seen = new Set(candidates.map((c) => c.entryId));
      for (const item of external) {
        if (!seen.has(item.entryId)) {
          candidates.push(item);
        }
      }
    }

    const scored = candidates.map((entry) => {
      const docTokens = tokenize(`${entry.summary} ${entry.tags.join(" ")}`);
      let overlap = 0;
      for (const tok of queryTokens) {
        if (docTokens.has(tok)) overlap += 1;
      }
      const lexical = queryTokens.size > 0 ? overlap / queryTokens.size : 0.5;
      const score = lexical * 0.7 + entry.confidence * 0.3;
      return { entry, score };
    });

    scored.sort((a, b) => b.score - a.score || b.entry.updatedAtMs - a.entry.updatedAtMs);
    return scored.slice(0, limit).map((s) => s.entry);
  }

  /** Count total stored lessons in local memory. */
  size(): number {
    return this.entries.size;
  }
}
