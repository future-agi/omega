import {
  listActionEpisodes,
  listProceduralPlaybooks,
  proposeAgentSpecModification,
  runLivingReconciliation,
  type AgentSpec,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationSignals,
  type MemoryStore
} from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { ownField } from "../own-fields.js";
import { chatLivingTenant } from "./living-memory-bridge.js";

export interface EvolveSlashCommandInput {
  readonly memory: MemoryStore;
  readonly getAgentSpec: () => AgentSpec;
  readonly workspaceId: string;
  readonly userId?: string;
  readonly json: boolean;
  readonly io: ChatCommandIo;
}

/**
 * TUI & line-mode `/evolve` slash command:
 *   /evolve              -> dry-run governed living reconciliation & self-improvement preview
 *   /evolve --dry-run    -> explicit preview (zero mutations)
 *   /evolve --apply      -> run governed living reconciliation cycle (distill playbooks & promote)
 *   /evolve status       -> summarize current action episodes & active playbooks
 *   /evolve --json       -> structured JSON receipt
 */
export function createEvolveSlashCommand<Ctx>(input: EvolveSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/evolve",
    summary: "run or preview a governed self-improvement & living memory reconciliation cycle (/evolve [--dry-run|--apply|status])",
    acceptsArgs: true,
    source: "builtin",
    run: async (line: string) => {
      const tokens = line.trim().split(/\s+/).slice(1);
      const inlineJson = input.json || tokens.includes("--json");
      const cleanTokens = tokens.filter((t) => t !== "--json");
      const sub = cleanTokens[0]?.toLowerCase();
      // SC-011 — reject unrecognized arguments or conflicting flags instead of silently running a dry-run preview.
      const validEvolveTokens = new Set(["status", "--dry-run", "--apply"]);
      const invalidToken = cleanTokens.find((tok) => !validEvolveTokens.has(tok.toLowerCase()));
      const hasStatus = cleanTokens.some((tok) => tok.toLowerCase() === "status");
      const hasDryRun = cleanTokens.some((tok) => tok.toLowerCase() === "--dry-run");
      const hasApply = cleanTokens.some((tok) => tok.toLowerCase() === "--apply");
      if (invalidToken !== undefined || (hasStatus && cleanTokens.length > 1) || (hasDryRun && hasApply)) {
        const reason = invalidToken !== undefined
          ? `unrecognized argument "${invalidToken}"`
          : hasDryRun && hasApply
            ? "cannot combine --dry-run and --apply"
            : "status takes no additional arguments";
        if (inlineJson) {
          writeOut(
            input.io,
            `${JSON.stringify({ commandError: { token: "/evolve", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: reason, usage: "/evolve [--dry-run|--apply|status] [--json]" } })}\n`
          );
        } else {
          writeOut(
            input.io,
            `Command not run: /evolve ${reason}. Usage: /evolve [--dry-run|--apply|status] [--json]\n`
          );
        }
        return;
      }
      const spec = input.getAgentSpec();
      const nowIso = new Date().toISOString();
      const tenant = chatLivingTenant({ workspaceId: input.workspaceId, agentId: spec.id, userId: ownField(input, "userId") });

      const episodes = await listActionEpisodes(input.memory, tenant, { limit: 200 });
      const playbooks = await listProceduralPlaybooks(input.memory, tenant);

      if (sub === "status") {
        const activePlaybooks = playbooks.filter((p) => p.playbook.status === "promoted" || p.playbook.status === "verified").length;
        const payload = {
          protocol: "omega-evolve-status/v1",
          agentId: spec.id,
          workspaceId: input.workspaceId,
          episodes: episodes.length,
          playbooks: playbooks.length,
          activePlaybooks
        };
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify(payload, null, 2)}\n`);
        } else {
          writeOut(
            input.io,
            `Evolve status (${spec.id}): ${episodes.length} action episode(s), ${activePlaybooks}/${playbooks.length} active playbook(s). Run \`/evolve --dry-run\` to preview reconciliation.\n`
          );
        }
        return;
      }

      const applyRequested = cleanTokens.includes("--apply") && !cleanTokens.includes("--dry-run");
      const dryRun = !applyRequested;

      const toolFailures: Record<string, number> = {};
      const errorClasses: Record<string, number> = {};
      const durations: number[] = [];
      let totalToolSteps = 0;
      let failedEpisodes = 0;
      for (const ep of episodes) {
        if (ep.outcome === "failure") failedEpisodes += 1;
        if (typeof ep.totalDurationMs === "number" && Number.isFinite(ep.totalDurationMs)) {
          durations.push(ep.totalDurationMs);
        }
        totalToolSteps += ep.actions.length;
        for (const step of ep.actions) {
          if (step.status === "error") {
            toolFailures[step.tool] = (toolFailures[step.tool] ?? 0) + 1;
          }
        }
        for (const err of ep.errors) {
          const cls = err.code ?? "runtime_error";
          errorClasses[cls] = (errorClasses[cls] ?? 0) + 1;
        }
      }
      durations.sort((a, b) => a - b);
      const latencyMsP95 = durations.length > 0 ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : undefined;
      const toolCallsPerTurn = episodes.length > 0 ? totalToolSteps / episodes.length : undefined;

      const signals: AgentSpecModificationSignals = {
        ...(Object.keys(toolFailures).length > 0 ? { toolFailures } : {}),
        ...(Object.keys(errorClasses).length > 0 ? { errorClasses } : {}),
        ...(latencyMsP95 !== undefined ? { latencyMsP95 } : {}),
        ...(toolCallsPerTurn !== undefined ? { toolCallsPerTurn } : {})
      };
      const fallbackTools: Record<string, string> = {};
      for (const failingTool of Object.keys(toolFailures)) {
        fallbackTools[failingTool] = `${failingTool}_fallback`;
      }
      const instructionGuards: Record<string, string> = {};
      for (const errClass of Object.keys(errorClasses)) {
        instructionGuards[errClass] = `Validate inputs and handle ${errClass} deterministically with bounded retry.`;
      }
      const criteria: AgentSpecModificationCriteria = {
        toolFailureThreshold: 1,
        ...(Object.keys(fallbackTools).length > 0 ? { fallbackTools } : {}),
        errorClassThreshold: 1,
        ...(Object.keys(instructionGuards).length > 0 ? { instructionGuards } : {}),
        toolConcurrencyThreshold: 4,
        targetToolConcurrency: 4
      };

      const proposal = proposeAgentSpecModification(spec, signals, criteria, { proposedAt: nowIso });
      const reconciliation = await runLivingReconciliation(input.memory, tenant, {
        dryRun,
        now: () => nowIso
      });

      const payload = {
        protocol: "omega-evolve/v1",
        dryRun,
        agentId: spec.id,
        workspaceId: input.workspaceId,
        episodesAnalyzed: episodes.length,
        failedEpisodes,
        playbooksFound: playbooks.length,
        distilledPlaybooksCount: reconciliation.distilledPlaybooks.length,
        briefEstimatedTokens: reconciliation.brief.estimatedTokens,
        dream: {
          dreamId: reconciliation.dreamReceipt.dreamId,
          status: reconciliation.dreamReceipt.status,
          lessonsCount: reconciliation.dreamReceipt.lessons.length,
          conflictsFlagged: reconciliation.dreamReceipt.flaggedConflicts.length,
          diffCount: reconciliation.dreamReceipt.diff.length
        },
        plannedWrites: reconciliation.plannedWrites,
        proposal: {
          fingerprint: proposal.fingerprint,
          changesCount: proposal.changes.length
        }
      };

      if (inlineJson) {
        writeOut(input.io, `${JSON.stringify(payload, null, 2)}\n`);
        return;
      }

      const header = dryRun
        ? `Evolve preview (${spec.id}) — zero mutations (dry-run):`
        : `Evolve cycle complete (${spec.id}):`;
      const lines = [
        header,
        `  Episodes analyzed:   ${episodes.length} (${failedEpisodes} failures)`,
        `  Playbooks distilled: ${reconciliation.distilledPlaybooks.length} (stored total: ${playbooks.length})`,
        `  Dream consolidation: ${reconciliation.dreamReceipt.lessons.length} lesson(s), ${reconciliation.dreamReceipt.flaggedConflicts.length} conflict(s) flagged, ${reconciliation.dreamReceipt.diff.length} record mutation(s)`,
        `  Living brief tokens: ~${reconciliation.brief.estimatedTokens}`,
        `  Spec proposal:       ${proposal.changes.length > 0 ? `${proposal.changes.length} proposed change(s) (${proposal.fingerprint.slice(0, 12)})` : "no modification needed (healthy)"}`
      ];
      if (reconciliation.plannedWrites.length > 0) {
        lines.push(`  ${dryRun ? "Planned writes" : "Applied writes"} (${reconciliation.plannedWrites.length}):`);
        for (const write of reconciliation.plannedWrites) {
          const previewSuffix = write.contentPreview !== undefined ? ` | ${write.contentPreview}` : "";
          lines.push(`    - [${write.source}:${write.action}] ${write.kind} (${write.scope}) ${write.recordId}: ${write.summary}${previewSuffix}`);
        }
      } else {
        lines.push(`  ${dryRun ? "Planned writes" : "Applied writes"}:      0`);
      }
      if (dryRun) {
        lines.push("  Apply anytime:       /evolve --apply (or `omega evolve --apply` with holdout verification)");
      }
      writeOut(input.io, `${lines.join("\n")}\n`);
    }
  };
}
