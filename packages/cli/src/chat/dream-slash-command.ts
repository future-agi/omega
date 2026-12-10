import {
  DreamingEngine,
  DreamScheduler,
  type DreamReceipt,
  type MemoryStore
} from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface DreamSlashCommandInput {
  readonly memory: MemoryStore;
  readonly json: boolean;
  readonly io: ChatCommandIo;
  readonly stateDir?: string;
  /** Optional callback invoked after a completed (non-dry-run) dream cycle for Living Memory & TrajectDB synergy. */
  readonly onDreamComplete?: (receipt: DreamReceipt) => void | Promise<void>;
}

function renderDreamSummary(receipt: DreamReceipt): string {
  const m = receipt.metrics;
  const header = receipt.dryRun
    ? `Dream preview (${receipt.dreamId}) — zero mutations:`
    : `Dream cycle complete (${receipt.dreamId}):`;
  const lines = [
    header,
    `  Episodes merged:     ${m.episodesMerged} -> ${m.abstractionsCreated} semantic abstractions`,
    `  Conflicts resolved:  ${m.conflictsResolved} (${m.conflictsFlagged} flagged for review, ${m.echoesDemoted} echoes demoted)`,
    `  Lessons synthesized: ${m.lessonsSynthesized}`,
    `  Noise pruned:        ${m.recordsPruned} (${m.tokensReclaimed} tokens reclaimed)`,
    `  Cost:                $${m.costUsd.toFixed(6)} (${m.tokensUsed} tokens)`
  ];
  if (receipt.reversible) {
    lines.push(`  Undo anytime:        /dream rollback ${receipt.dreamId}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * TUI & line-mode `/dream` slash command:
 *   /dream              -> run a 4-phase dream cycle
 *   /dream --dry-run    -> preview all 4 phases with zero mutations
 *   /dream preview      -> alias for --dry-run
 *   /dream status       -> show scheduler + last dream summary
 *   /dream history      -> list recent dream receipts
 *   /dream rollback <id> -> restore pre-dream snapshot
 */
export function createDreamSlashCommand<Ctx>(input: DreamSlashCommandInput): ChatSlashCommand<Ctx> {
  const engine = new DreamingEngine({
    store: input.memory,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {})
  });
  const scheduler = new DreamScheduler({ engine });

  return {
    name: "/dream",
    summary: "run or preview a 4-phase memory sleep consolidation cycle (/dream [--dry-run|status|history|rollback <id>])",
    acceptsArgs: true,
    source: "builtin",
    run: async (line: string) => {
      const tokens = line.trim().split(/\s+/).slice(1);
      const inlineJson = input.json || tokens.includes("--json");
      const cleanTokens = tokens.filter((t) => t !== "--json");
      const sub = cleanTokens[0]?.toLowerCase();

      if (sub === "status") {
        await scheduler.loadConfig();
        const status = await scheduler.status();
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify(status, null, 2)}\n`);
        } else {
          const s = status.schedule;
          writeOut(
            input.io,
            `Memory Dreaming: ${status.running ? "running" : "idle"} | schedule ${s.enabled ? `on (${s.cron})` : "off"} | ${status.totalDreams} cycle(s)\n`
          );
        }
        return;
      }

      if (sub === "history") {
        const items = await engine.history({ limit: 10, includeUndo: false });
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({ items, total: items.length }, null, 2)}\n`);
        } else if (items.length === 0) {
          writeOut(input.io, "No dream cycles yet. Run `/dream --dry-run` to preview.\n");
        } else {
          const lines = ["Recent dream cycles:"];
          for (const item of items) {
            lines.push(
              `  ${item.dreamId} [${item.status}] merged=${item.metrics.episodesMerged} conflicts=${item.metrics.conflictsResolved} lessons=${item.metrics.lessonsSynthesized} pruned=${item.metrics.recordsPruned}`
            );
          }
          writeOut(input.io, `${lines.join("\n")}\n`);
        }
        return;
      }

      if (sub === "rollback") {
        const dreamId = cleanTokens[1];
        if (!dreamId) {
          writeOut(input.io, "Usage: /dream rollback <dreamId>\n");
          return;
        }
        const result = await engine.rollbackDreamCycle(dreamId);
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify(result, null, 2)}\n`);
        } else {
          writeOut(
            input.io,
            `Rolled back dream ${result.dreamId} (restored ${result.restoredRecordCount} records, byte-exact=${result.byteExact}).\n`
          );
        }
        return;
      }

      const dryRun = cleanTokens.includes("--dry-run") || sub === "preview";
      let maxCostUsd: number | undefined;
      for (let i = 0; i < cleanTokens.length; i += 1) {
        const tok = cleanTokens[i];
        if (tok === "--max-cost" && cleanTokens[i + 1] !== undefined) {
          const parsed = Number(cleanTokens[i + 1]);
          if (Number.isFinite(parsed) && parsed >= 0) maxCostUsd = parsed;
        } else if (tok?.startsWith("--max-cost=")) {
          const parsed = Number(tok.slice("--max-cost=".length));
          if (Number.isFinite(parsed) && parsed >= 0) maxCostUsd = parsed;
        }
      }

      const receipt = await engine.runDreamCycle({
        dryRun,
        trigger: "tui",
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {})
      });
      if (!dryRun && input.onDreamComplete !== undefined) {
        try {
          await input.onDreamComplete(receipt);
        } catch {
          // Dream telemetry hook is best-effort and must never break /dream output.
        }
      }
      const { undo: _undo, ...printable } = receipt;
      if (inlineJson) {
        writeOut(input.io, `${JSON.stringify(printable, null, 2)}\n`);
      } else {
        writeOut(input.io, renderDreamSummary(receipt));
      }
    }
  };
}
