// biome-ignore-all format: the lines stand as they stood in live-controller.ts
/**
 * What memory keeps of a turn once its answer is accepted.
 */
import {
  persistAutomaticConversationMemoryRecord, retractAutomaticConversationMemoryRecord, type AgentSpec, type MemoryStore, type MemoryRecord, type TraceSink,
} from "@omega/core";
import { KnownCredentialMemoryWriteRefusedError } from "../known-credential-memory.js";

/** Internal/member and high-risk validation passes must not auto-promote provisional model copy. */
function withoutAutomaticConversationWrites(agentSpec: AgentSpec): AgentSpec {
  if (agentSpec.memory === undefined) return agentSpec;
  return {
    ...agentSpec,
    memory: {
      ...agentSpec.memory,
      writeUserMessages: false,
      writeAssistantMessages: false,
    },
  };
}

/**
 * Tailor one turn's `memory` policy without mutating `chatMemoryPolicy()`:
 * - Trivial greetings/arithmetic on the default `"off"` profile skip redundant JSON memory reads/writes.
 * - Normal turns on `"off"` set `answerTimeSelection: false` so the core runtime does not spend extra
 *   LLM selector round trips when no conversational selector profile was enabled.
 */
function dispatchMemoryForTurn(
  agentSpec: AgentSpec,
  options: { readonly trivialTurn: boolean; readonly defaultProfileOff: boolean; readonly disableAutoWrites: boolean },
): AgentSpec {
  if (agentSpec.memory === undefined) return agentSpec;
  if (options.trivialTurn && options.defaultProfileOff) {
    return {
      ...agentSpec,
      memory: {
        ...agentSpec.memory,
        enabled: false,
        writeUserMessages: false,
        writeAssistantMessages: false,
      },
    };
  }
  let next = options.disableAutoWrites ? withoutAutomaticConversationWrites(agentSpec) : agentSpec;
  if (options.defaultProfileOff && next.memory !== undefined && next.memory.retrieval?.answerTimeSelection === undefined) {
    next = {
      ...next,
      memory: {
        ...next.memory,
        retrieval: {
          ...next.memory.retrieval,
          answerTimeSelection: false,
        },
      },
    };
  }
  return next;
}

/** A write gate can refuse automatic promotion without making an already-presented turn fail. */
function isSkippableAcceptedMemoryWriteError(error: unknown): boolean {
  return error instanceof KnownCredentialMemoryWriteRefusedError
    || (error !== null
      && (typeof error === "object" || typeof error === "function")
      && (error as { readonly code?: unknown }).code === "MEMORY_WRITE_BLOCKED");
}

/** Promote only the host-accepted presentation after provisional high-risk passes have settled. */
export async function persistAcceptedConversationMemory(options: {
  readonly memory: MemoryStore;
  readonly trace: TraceSink;
  readonly agent: AgentSpec;
  readonly sessionId: string;
  /** the chat's `--user`, stamped as `ownerId` like the runtime's automatic writes. */
  readonly ownerId?: string;
  readonly userText: string;
  readonly assistantText?: string;
  readonly runId: string;
  readonly traceId: string;
  readonly isCurrent?: () => boolean;
}): Promise<MemoryRecord[]> {
  const policy = options.agent.memory;
  const persisted: MemoryRecord[] = [];
  const isCurrent = options.isCurrent ?? (() => true);
  const rollback = async (reason: string): Promise<void> => {
    for (const record of [...persisted].reverse()) {
      await retractAutomaticConversationMemoryRecord({
        memory: options.memory,
        trace: options.trace,
        traceId: options.traceId,
        runId: options.runId,
        record,
        reason,
      });
    }
    persisted.length = 0;
  };
  const put = async (
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
  ): Promise<boolean> => {
    if (!isCurrent()) {
      await rollback("acceptance ownership changed before the conversation write");
      return false;
    }
    const saved = await persistAutomaticConversationMemoryRecord({
      memory: options.memory,
      trace: options.trace,
      traceId: options.traceId,
      runId: options.runId,
      record,
      ...(options.agent.memoryConflictPolicy !== undefined
        ? { conflictPolicy: options.agent.memoryConflictPolicy }
        : {}),
      ...(options.isCurrent !== undefined ? { isCurrent: options.isCurrent } : {}),
    });
    if (saved !== undefined) persisted.push(saved);
    if (!isCurrent()) {
      await rollback("acceptance ownership changed before the conversation pair completed");
      return false;
    }
    return true;
  };
  if (!isCurrent()) return persisted;
  if (policy?.writeUserMessages === true) {
    const remainsCurrent = await put({
      scope: "session",
      agentId: options.agent.id,
      sessionId: options.sessionId,
      ...(options.ownerId !== undefined ? { ownerId: options.ownerId } : {}),
      content: options.userText,
      tags: policy.tags ?? ["conversation"],
      importance: 0.3,
      metadata: { runId: options.runId },
    });
    if (!remainsCurrent) return persisted;
  }
  if (policy?.writeAssistantMessages === true && options.assistantText !== undefined) {
    const remainsCurrent = await put({
      scope: "session",
      agentId: options.agent.id,
      sessionId: options.sessionId,
      ...(options.ownerId !== undefined ? { ownerId: options.ownerId } : {}),
      content: options.assistantText,
      tags: policy.tags ?? ["conversation"],
      importance: 0.3,
      metadata: { runId: options.runId },
    });
    if (!remainsCurrent) return persisted;
  }
  if (!isCurrent()) {
    await rollback("acceptance ownership changed before conversation promotion completed");
  }
  return persisted;
}

export { withoutAutomaticConversationWrites, dispatchMemoryForTurn, isSkippableAcceptedMemoryWriteError };
