/**
 * @module traject-hook
 *
 * Ultra-lightweight, fail-open `TrajectDB` capture hook for computer-use / desktop UI agent actions.
 * Hashes screen frame bytes / window title into `domOrScreenHash` (never duplicating heavy PNG
 * buffers in checkpoints) and redacts raw typed text before checkpointing.
 */

import {
  computeDomOrScreenHash,
  type TrajectDB,
  type TrajectStepCheckpoint,
  type ToolDefinition
} from "@omega/core";

export interface ComputerUseTrajectHookOptions {
  readonly trajectDb: TrajectDB;
  readonly trajectoryId: string | (() => string);
  /** Optional getter returning the current screen frame bytes or window title to hash. */
  readonly readScreenState?: () => { readonly frameBytes?: Uint8Array; readonly windowTitle?: string };
  readonly readMemoryIds?: () => readonly string[];
  readonly readPcaeReceiptId?: () => string | undefined;
}

function redactTypedArgs(args?: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
  if (args === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if ((k === "text" || k === "password" || k === "secret") && typeof v === "string") {
      out[k] = `[REDACTED_TYPED_LEN_${v.length}]`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Record a single lightweight computer-use UI action checkpoint into `TrajectDB` (fail-open).
 */
export function recordComputerUseActionCheckpoint(
  db: TrajectDB,
  trajectoryId: string,
  params: {
    readonly toolName: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly frameBytes?: Uint8Array;
    readonly windowTitle?: string;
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
        agentId: "computer-use-agent",
        surface: "computer_use"
      });
    }
    const domOrScreenHash =
      params.frameBytes !== undefined
        ? computeDomOrScreenHash(params.frameBytes)
        : params.windowTitle !== undefined
          ? computeDomOrScreenHash(params.windowTitle)
          : undefined;
    const safeArgs = redactTypedArgs(params.args);
    const cowStateSnapshot: Record<string, string> = {
      surface: "computer_use",
      last_computer_tool: params.toolName,
      ...(params.windowTitle !== undefined ? { windowTitle: params.windowTitle } : {})
    };
    const { checkpoint } = db.recordStep(trajectoryId, {
      action: {
        kind: "computer_use",
        name: params.toolName,
        ...(safeArgs !== undefined ? { args: safeArgs } : {})
      },
      cowStateSnapshot,
      ...(domOrScreenHash !== undefined ? { domOrScreenHash } : {}),
      ...(params.memoryIdsRead !== undefined ? { memoryIdsRead: params.memoryIdsRead } : {}),
      ...(params.pcaeReceiptId !== undefined ? { pcaeReceiptId: params.pcaeReceiptId } : {}),
      vcrCalls: [
        {
          callIndex: 0,
          toolName: params.toolName,
          request: safeArgs ?? {},
          response: typeof params.output === "string" ? params.output.slice(0, 128) : params.output ?? null,
          status: params.ok ? "ok" : "error",
          latencyMs: params.latencyMs
        }
      ],
      outcome: {
        ok: params.ok,
        reward: params.reward ?? (params.ok ? 1 : 0),
        latencyMs: params.latencyMs,
        ...(params.error !== undefined ? { error: params.error } : {})
      }
    });
    return checkpoint;
  } catch {
    return undefined;
  }
}

/**
 * Wrap computer-use `ToolDefinition`s with non-blocking, fail-open `TrajectDB` capture.
 */
export function wrapComputerUseToolsWithTrajectDB<T extends ToolDefinition>(
  tools: readonly T[],
  options: ComputerUseTrajectHookOptions
): readonly T[] {
  return tools.map((tool) => {
    const originalExecute = tool.execute;
    const wrapped: ToolDefinition = {
      ...tool,
      execute: async (input, ctx) => {
        const startHr = process.hrtime.bigint();
        const trajectoryId =
          typeof options.trajectoryId === "function" ? options.trajectoryId() : options.trajectoryId;
        const args =
          input !== null && typeof input === "object" && !Array.isArray(input)
            ? (input as Readonly<Record<string, unknown>>)
            : undefined;
        try {
          const result = await originalExecute(input, ctx);
          const latencyMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
          const screen = options.readScreenState?.();
          const receiptId = options.readPcaeReceiptId?.();
          recordComputerUseActionCheckpoint(options.trajectDb, trajectoryId, {
            toolName: tool.name,
            ...(args !== undefined ? { args } : {}),
            ...(screen?.frameBytes !== undefined ? { frameBytes: screen.frameBytes } : {}),
            ...(screen?.windowTitle !== undefined ? { windowTitle: screen.windowTitle } : {}),
            ...(options.readMemoryIds !== undefined ? { memoryIdsRead: options.readMemoryIds() } : {}),
            ...(receiptId !== undefined ? { pcaeReceiptId: receiptId } : {}),
            ok: true,
            latencyMs,
            output: result
          });
          return result;
        } catch (err) {
          const latencyMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
          const screen = options.readScreenState?.();
          const receiptId = options.readPcaeReceiptId?.();
          recordComputerUseActionCheckpoint(options.trajectDb, trajectoryId, {
            toolName: tool.name,
            ...(args !== undefined ? { args } : {}),
            ...(screen?.frameBytes !== undefined ? { frameBytes: screen.frameBytes } : {}),
            ...(screen?.windowTitle !== undefined ? { windowTitle: screen.windowTitle } : {}),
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
