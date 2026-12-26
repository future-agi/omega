/**
 * Non-polluting Git-Shadow `/undo`, silent provider failover, and Dreaming Repo Playbook
 * wiring for interactive `omega chat` / TUI.
 *
 * All heavy dependencies are loaded lazily so `omega --help` startup stays <= 2400 files.
 */
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import {
  type ResilientProviderRouterOptions,
  type ShadowCheckpoint,
  type ShadowUndoManager,
  type ShadowUndoResult,
  createResilientProviderRouter,
  createShadowUndoManager,
} from "@omega/core/framework";
import type { RepoEpisodeReceipt } from "@omega/memory/dreaming";

export interface ChatShadowUndoBridge {
  checkpointBeforeMutation(turnId?: string): Promise<ShadowCheckpoint | undefined>;
  listCheckpoints(): Promise<readonly ShadowCheckpoint[]>;
  undo(turnId?: string): Promise<ShadowUndoResult | undefined>;
  handleUndoCommand(args: string): Promise<{ readonly ok: boolean; readonly text: string }>;
}

export function createChatShadowUndoBridge(workspaceRoot: string): ChatShadowUndoBridge {
  let manager: ShadowUndoManager | undefined;
  const getManager = async (): Promise<ShadowUndoManager> => {
    if (manager === undefined) manager = createShadowUndoManager(workspaceRoot);
    return manager;
  };

  return {
    async checkpointBeforeMutation(turnId?: string): Promise<ShadowCheckpoint | undefined> {
      try {
        const manager = await getManager();
        return await manager.checkpoint(turnId !== undefined ? { turnId } : undefined);
      } catch {
        return undefined;
      }
    },

    async listCheckpoints(): Promise<readonly ShadowCheckpoint[]> {
      try {
        const manager = await getManager();
        return await manager.listCheckpoints();
      } catch {
        return [];
      }
    },

    async undo(turnId?: string): Promise<ShadowUndoResult | undefined> {
      try {
        const manager = await getManager();
        const target =
          turnId !== undefined && turnId.trim().length > 0 && turnId !== "last"
            ? turnId.trim()
            : (await manager.listCheckpoints())[0]?.turnId;
        if (target === undefined) return undefined;
        return await manager.undo(target);
      } catch {
        return undefined;
      }
    },

    async handleUndoCommand(
      args: string,
    ): Promise<{ readonly ok: boolean; readonly text: string }> {
      const token = args.trim();
      if (token === "list") {
        const items = await this.listCheckpoints();
        if (items.length === 0) {
          return { ok: true, text: "undo: no shadow checkpoints recorded in this workspace" };
        }
        const lines = items.slice(0, 10).map((cp) => `  ${cp.turnId} (${cp.createdAtIso})`);
        return {
          ok: true,
          text: `undo: ${items.length} shadow checkpoint(s):\n${lines.join("\n")}`,
        };
      }
      const res = await this.undo(token.length > 0 ? token : "last");
      if (res === undefined) {
        return { ok: false, text: "undo: no shadow checkpoint available to restore" };
      }
      return {
        ok: true,
        text: `undo: restored shadow checkpoint ${res.turnId} (HEAD and git stash untouched)`,
      };
    },
  };
}

export async function wrapProviderWithResilientFailover(
  primary: ModelProvider,
  fallbacks: readonly ModelProvider[],
  options?: ResilientProviderRouterOptions,
): Promise<ModelProvider> {
  if (fallbacks.length === 0) return primary;
  // uses narrow @omega/core/framework import
  return createResilientProviderRouter([primary, ...fallbacks], options);
}

export function resolveDreamingPlaybookDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "memory");
}

export async function loadChatDreamingPlaybookBriefing(
  workspaceRoot: string,
  maxChars = 1200,
): Promise<string | undefined> {
  try {
    const { FileRepoPlaybookStore, renderCompactRepoBriefing } = await import(
      "@omega/memory/dreaming"
    );
    const store = new FileRepoPlaybookStore(resolveDreamingPlaybookDir(workspaceRoot));
    const playbook = await store.load(workspaceRoot);
    if (playbook === undefined) return undefined;
    const briefing = renderCompactRepoBriefing(playbook, { maxChars });
    return briefing.trim().length > 0 ? briefing : undefined;
  } catch {
    return undefined;
  }
}

export async function recordChatDreamingEpisode(
  workspaceRoot: string,
  receipt: RepoEpisodeReceipt,
): Promise<boolean> {
  try {
    const { FileRepoPlaybookStore, createRepoSkillConsolidator } = await import(
      "@omega/memory/dreaming"
    );
    const store = new FileRepoPlaybookStore(resolveDreamingPlaybookDir(workspaceRoot));
    const consolidator = createRepoSkillConsolidator({ store });
    await consolidator.ingest(receipt);
    return true;
  } catch {
    return false;
  }
}
