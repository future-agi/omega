/**
 * @module traject-hook
 *
 * Ultra-lightweight, fail-open `TrajectDB` capture hook for browser UI agent actions.
 * Wraps any `ToolDefinition` produced by `@omega/browser-tools-provider` so every live
 * browser turn records an immutable Step-t checkpoint (action, DOM/URL hash, memory IDs,
 * PCAE receipt ID, outcome reward & latency) without blocking or failing agent execution.
 */

import {
  computeDomOrScreenHash,
  type TrajectDB,
  type TrajectStepCheckpoint,
  type ToolDefinition
} from "@omega/core";

export interface BrowserTrajectHookOptions {
  readonly trajectDb: TrajectDB;
  /** Resolve or lazily create the active trajectoryId for the current browser session/run. */
  readonly trajectoryId: string | (() => string);
  /** Optional getter returning the current page URL / DOM text to hash into `domOrScreenHash`. */
  readonly readPageState?: () => { readonly url?: string; readonly domText?: string; readonly title?: string };
  /** Optional getter returning active `@omega/memory` IDs consulted in the current turn. */
  readonly readMemoryIds?: () => readonly string[];
  /** Optional getter returning a PCAE receipt ID if the browser action was PCAE-verified. */
  readonly readPcaeReceiptId?: () => string | undefined;
}

/**
 * Record a single lightweight browser action checkpoint into `TrajectDB` (fail-open, `< 0.2 ms`).
 */
export function recordBrowserActionCheckpoint(
  db: TrajectDB,
  trajectoryId: string,
  params: {
    readonly toolName: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly url?: string;
    readonly domSnapshot?: string;
    readonly title?: string;
    readonly memoryIdsRead?: readonly string[];
    readonly pcaeReceiptId?: string;
    readonly ok: boolean;
    readonly reward?: number;
    readonly latencyMs: number;
    readonly error?: string;
    readonly output?: unknown;
  }
): TrajectStepCheckpoint | undefined {
  try {
    if (db.getTrajectory(trajectoryId) === undefined) {
      db.beginTrajectory({
        trajectoryId,
        runId: trajectoryId,
        agentId: "browser-agent",
        surface: "browser"
      });
    }
    const domMaterial =
      params.domSnapshot !== undefined
        ? `${params.url ?? ""}\n${params.domSnapshot}`
        : params.url !== undefined
          ? `${params.url}\n${params.title ?? ""}`
          : undefined;
    const cowStateSnapshot: Record<string, string> = {
      surface: "browser",
      last_browser_tool: params.toolName,
      ...(params.url !== undefined ? { url: params.url } : {}),
      ...(params.title !== undefined ? { title: params.title } : {})
    };
    const { checkpoint } = db.recordStep(trajectoryId, {
      action: {
        kind: "browser",
        name: params.toolName,
        ...(params.args !== undefined ? { args: params.args } : {})
      },
      cowStateSnapshot,
      ...(domMaterial !== undefined ? { domOrScreenHash: computeDomOrScreenHash(domMaterial) } : {}),
      ...(params.memoryIdsRead !== undefined ? { memoryIdsRead: params.memoryIdsRead } : {}),
      ...(params.pcaeReceiptId !== undefined ? { pcaeReceiptId: params.pcaeReceiptId } : {}),
      vcrCalls: [
        {
          callIndex: 0,
          toolName: params.toolName,
          request: params.args ?? {},
          response: params.output ?? null,
          status: params.ok ? "ok" : "error",
          latencyMs: params.latencyMs
        }
      ],
      outcome: {
        ok: params.ok,
        reward: params.reward ?? (params.ok ? 1 : 0),
        latencyMs: params.latencyMs,
        ...(params.error !== undefined ? { error: params.error } : {}),
        ...(params.output !== undefined ? { output: params.output } : {})
      }
    });
    return checkpoint;
  } catch {
    return undefined;
  }
}

/**
 * Wrap a set of browser `ToolDefinition`s with non-blocking, fail-open `TrajectDB`
 * Step-t checkpoint capture.
 */
export function wrapBrowserToolsWithTrajectDB<T extends ToolDefinition>(
  tools: readonly T[],
  options: BrowserTrajectHookOptions
): readonly T[] {
  return tools.map((tool) => {
    const originalExecute = tool.execute;
    const wrapped: ToolDefinition = {
      ...tool,
      execute: async (input, ctx) => {
        const startHr = process.hrtime.bigint();
        const trajectoryId =
          typeof options.trajectoryId === "function" ? options.trajectoryId() : options.trajectoryId;
        const pageBefore = options.readPageState?.();
        const args =
          input !== null && typeof input === "object" && !Array.isArray(input)
            ? (input as Readonly<Record<string, unknown>>)
            : undefined;
        try {
          const result = await originalExecute(input, ctx);
          const latencyMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
          const pageAfter = options.readPageState?.() ?? pageBefore;
          const receiptId = options.readPcaeReceiptId?.();
          recordBrowserActionCheckpoint(options.trajectDb, trajectoryId, {
            toolName: tool.name,
            ...(args !== undefined ? { args } : {}),
            ...(pageAfter?.url !== undefined ? { url: pageAfter.url } : {}),
            ...(pageAfter?.domText !== undefined ? { domSnapshot: pageAfter.domText } : {}),
            ...(pageAfter?.title !== undefined ? { title: pageAfter.title } : {}),
            ...(options.readMemoryIds !== undefined ? { memoryIdsRead: options.readMemoryIds() } : {}),
            ...(receiptId !== undefined ? { pcaeReceiptId: receiptId } : {}),
            ok: true,
            latencyMs,
            output: result
          });
          return result;
        } catch (err) {
          const latencyMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
          const pageAfter = options.readPageState?.() ?? pageBefore;
          const receiptId = options.readPcaeReceiptId?.();
          recordBrowserActionCheckpoint(options.trajectDb, trajectoryId, {
            toolName: tool.name,
            ...(args !== undefined ? { args } : {}),
            ...(pageAfter?.url !== undefined ? { url: pageAfter.url } : {}),
            ...(pageAfter?.domText !== undefined ? { domSnapshot: pageAfter.domText } : {}),
            ...(pageAfter?.title !== undefined ? { title: pageAfter.title } : {}),
            ...(options.readMemoryIds !== undefined ? { memoryIdsRead: options.readMemoryIds() } : {}),
            ...(receiptId !== undefined ? { pcaeReceiptId: receiptId } : {}),
            ok: false,
            reward: 0,
            latencyMs,
            error: err instanceof Error ? err.message : String(err)
          });
          throw err;
        }
      }
    };
    return wrapped as T;
  });
}
