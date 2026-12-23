import {
  DreamingEngine,
  DreamScheduler,
  type DreamReceipt,
  type MemoryStore
} from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { unfilteredChatMemory } from "./chat-user-memory.js";
import { dreamChangedAnotherUsersMemory, dreamReceiptsForChatUser } from "./dream-receipt-texts.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js"; import { memoryFileRefusal } from "../memory-file-problem.js"; import { dreamState, leftAsTheyAre, NO_UNDO_LINE, WITHOUT_UNDO_FLAG, withoutUndoAdvice } from "../memory-dream-usage.js";

export interface DreamSlashCommandInput {
  readonly memory: MemoryStore;
  /** The chat's `--user`. */
  readonly userId?: string | undefined;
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
  } else if (!receipt.dryRun) lines.push(`  ${NO_UNDO_LINE}`);
  return `${lines.join("\n")}\n`;
}

/**
 * TUI & line-mode `/dream` slash command:
 *   /dream              -> run a 4-phase dream cycle
 *   /dream --dry-run    -> preview all 4 phases with zero mutations
 *   /dream preview      -> alias for --dry-run
 *   /dream --without-undo -> run also when one undo cannot hold what it changes
 *   /dream status       -> show scheduler + last dream summary
 *   /dream history      -> list recent dream receipts
 *   /dream rollback <id> -> restore pre-dream snapshot
 */
export function createDreamSlashCommand<Ctx>(input: DreamSlashCommandInput): ChatSlashCommand<Ctx> {
  const engine = new DreamingEngine({
    store: input.memory,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {})
  });
  // A dream reads only what this chat may use. What dreams there were, and an undo, are about the store as a whole: one that does not see another user's
  // memories takes them for removed, leaves them as they are and then drops the notes that could bring them back.
  const whole = unfilteredChatMemory(input.memory), userId = ownField(input, "userId");
  const dreams = whole === input.memory ? engine : new DreamingEngine({
    store: whole,
    receiptStore: engine.receiptStore,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {})
  });
  const forThisUser = (receipts: readonly DreamReceipt[]) =>
    dreamReceiptsForChatUser(receipts, { memory: input.memory, userId }, () => dreams.history({ limit: 50, includeUndo: true }));
  const scheduler = new DreamScheduler({ engine: dreams });

  // A dream and its rollback write files of their own beside the store, so a file that is not used is refused before either starts.
  const requireMemory = (use: "read" | "write"): void => { const refusal = memoryFileRefusal(input.memory, use); if (refusal !== undefined) throw refusal; };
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
        if (cleanTokens.length > 1) {
          writeOut(
            input.io,
            inlineJson
              ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), usage: "/dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]" } })}\n`
              : `Command not run: /dream status takes no extra arguments. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]\n`
          );
          return;
        }
        requireMemory("read"); await scheduler.loadConfig();
        const active = engine.activeDreamId(), known = await scheduler.status();
        const status = active === undefined ? known : { ...known, running: true, activeDreamId: active };
        if (inlineJson) {
          const [lastReceipt] = status.lastReceipt === undefined ? [] : await forThisUser([status.lastReceipt]);
          writeOut(input.io, `${JSON.stringify({ ...status, ...(lastReceipt !== undefined ? { lastReceipt } : {}) }, null, 2)}\n`);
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
        if (cleanTokens.length > 1) {
          writeOut(
            input.io,
            inlineJson
              ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), usage: "/dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]" } })}\n`
              : `Command not run: /dream history takes no extra arguments. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]\n`
          );
          return;
        }
        requireMemory("read"); const items = await dreams.history({ limit: 10, includeUndo: false });
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({ items: await forThisUser(items), total: items.length }, null, 2)}\n`);
        } else if (items.length === 0) {
          writeOut(input.io, "No dream cycles yet. Run `/dream --dry-run` to preview.\n");
        } else {
          const lines = ["Recent dream cycles:"];
          for (const item of items) {
            lines.push(
              `  ${item.dreamId} [${dreamState(item)}] merged=${item.metrics.episodesMerged} conflicts=${item.metrics.conflictsResolved} lessons=${item.metrics.lessonsSynthesized} pruned=${item.metrics.recordsPruned}`
            );
          }
          writeOut(input.io, `${lines.join("\n")}\n`);
        }
        return;
      }

      if (sub === "rollback") {
        const dreamId = cleanTokens[1];
        if (!dreamId || cleanTokens.length > 2) {
          writeOut(
            input.io,
            inlineJson
              ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), usage: "/dream rollback <dreamId>" } })}\n`
              : "Usage: /dream rollback <dreamId>\n"
          );
          return;
        }
        requireMemory("write");
        const undone = (await dreams.receiptStore.get(dreamId)) ?? (await dreams.history({ limit: 1000, includeUndo: true })).find((receipt) => receipt.dreamId === dreamId);
        if (undone !== undefined && await dreamChangedAnotherUsersMemory(undone, { memory: input.memory, userId })) {
          const command = `omega memory dream rollback ${dreamId}${dreams.storeFilePath !== undefined ? ` --store ${JSON.stringify(dreams.storeFilePath)}` : ""}`;
          const detail = `This dream changed memories of another user, so it is not undone from this chat. To undo it for every user, run: ${command}`;
          writeOut(input.io, inlineJson ? `${JSON.stringify({ commandError: { token: "/dream", reason: "another-user", args: cleanTokens.join(" "), detail } })}\n` : `Command not run. ${detail}\n`);
          return;
        }
        const result = await dreams.rollbackDreamCycle(dreamId);
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify(result, null, 2)}\n`);
        } else {
          const left = leftAsTheyAre(result.skippedRecordIds);
          writeOut(
            input.io,
            `Rolled back dream ${result.dreamId} (restored ${result.restoredRecordCount} records, byte-exact=${result.byteExact}).\n${left !== undefined ? `${left}\n` : ""}`
          );
        }
        return;
      }

      // SC-006 — validate all remaining arguments before running a live dream cycle so an unrecognized
      // token like `/dream totally-bogus-arg` is rejected cleanly instead of mutating state.
      let dryRun = false, requireUndo = true;
      let maxCostUsd: number | undefined;
      for (let i = 0; i < cleanTokens.length; i += 1) {
        const tok = cleanTokens[i]!;
        const lower = tok.toLowerCase();
        if (lower === "--dry-run" || (i === 0 && lower === "preview")) {
          dryRun = true;
          continue;
        }
        if (lower === WITHOUT_UNDO_FLAG) { requireUndo = false; continue; }
        if (lower === "--max-cost") {
          const nextTok = cleanTokens[i + 1];
          const parsed = nextTok !== undefined ? Number(nextTok) : Number.NaN;
          if (!Number.isFinite(parsed) || parsed < 0) {
            writeOut(
              input.io,
              inlineJson
                ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: "--max-cost expects a non-negative number" } })}\n`
                : "Command not run: /dream --max-cost expects a non-negative number. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]\n"
            );
            return;
          }
          maxCostUsd = parsed;
          i += 1;
          continue;
        }
        if (lower.startsWith("--max-cost=")) {
          const parsed = Number(tok.slice("--max-cost=".length));
          if (!Number.isFinite(parsed) || parsed < 0) {
            writeOut(
              input.io,
              inlineJson
                ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: "--max-cost expects a non-negative number" } })}\n`
                : "Command not run: /dream --max-cost expects a non-negative number. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]\n"
            );
            return;
          }
          maxCostUsd = parsed;
          continue;
        }
        writeOut(
          input.io,
          inlineJson
            ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: `unrecognized argument "${tok}"`, usage: "/dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]" } })}\n`
            : `Command not run: /dream does not recognize "${tok}". Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--without-undo] [--json]\n`
        );
        return;
      }

      requireMemory(dryRun ? "read" : "write"); const receipt = await engine.runDreamCycle({
        dryRun,
        trigger: "tui", requireUndo,
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {})
      }).catch(withoutUndoAdvice);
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
