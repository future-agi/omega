import { restrictingField } from "./declared-field.js";
import type { OmegaAppRunOptions } from "./framework.js";
import { ownField } from "./own-fields.js";
import {
  commitActiveAgent,
  versionedStore,
  type SwarmActiveAgentRecord,
  type SwarmActiveAgentSetOptions
} from "./swarm-active-agent-store.js";
import type { AgentId, RunInput, RunOutput } from "./types.js";

/** Host-owned active-agent persistence; get/set receive an opaque, tenant-scoped session key. */
export interface SwarmSessionStore {
  /** Return no id for a new session. Reads and writes may be synchronous or asynchronous. */
  get(sessionId: string): AgentId | null | undefined | Promise<AgentId | null | undefined>;
  /**
   * Optional versioned read (FileSwarmActiveAgentStore and SqliteSwarmActiveAgentStore provide it).
   * When present, the turn starts from this record and writes with its `expectedVersion`.
   */
  getRecord?(sessionId: string): SwarmActiveAgentRecord | undefined | Promise<SwarmActiveAgentRecord | undefined>;
  /** Persist the agent that finished a resolved run. A rejected write rejects the turn. */
  set(sessionId: string, agentId: AgentId, options?: SwarmActiveAgentSetOptions): void | Promise<void>;
}

/** Dependencies for an active-agent session wrapper; the host still owns agent registration and routing. */
export interface SwarmSessionOptions {
  /** Delegate to the registered-agent router, for example `(input, options) => app.run(input, options)`. */
  readonly run: (input: RunInput["input"], options: OmegaAppRunOptions) => Promise<RunOutput>;
  /** Storage shared by every turn of a session, supplied by the host. */
  readonly store: SwarmSessionStore;
  /** Registered agent id used for a new session or an unknown stored target. */
  readonly defaultAgent: AgentId;
  /** Ids registered with `run`; this wrapper does not register agents or grant handoff permissions. */
  readonly agents: readonly AgentId[];
}

/** Ordinary app run controls, with an explicit session id and no caller override of the active agent. */
export interface SwarmSessionRunOptions extends Omit<OmegaAppRunOptions, "agentId" | "sessionId"> {
  /** Conversation id, required as an own property; storage and overlap protection also include the tenant scopes. */
  readonly sessionId: string;
}

/** A reusable active-agent router. It stores no conversation history or harness session schema. */
export interface SwarmSession {
  /**
   * Start at the stored agent (or default), then persist `RunOutput.agentId` if `run` resolves.
   * Rejected runs leave storage untouched. Overlapping turns for one session in this wrapper
   * reject; different sessions can run concurrently. The lock includes the store write.
   */
  run(input: RunInput["input"], options: SwarmSessionRunOptions): Promise<RunOutput>;
}

function activeAgentKey(sessionId: string, scopes: Record<string, string | undefined>): string {
  // Serialize primitives so inherited toJSON cannot collapse tenant keys.
  const parts = ["omega-swarm/v1", ownField(scopes, "orgId") ?? null,
    ownField(scopes, "workspaceId") ?? null, ownField(scopes, "userId") ?? null, sessionId].map((part) => JSON.stringify(part));
  return "[" + parts.join(",") + "]";
}

/**
 * Remember which registered specialist finished the last turn, without replacing native handoffs.
 * Reuse one wrapper for local overlap protection. With a versioned store (`getRecord` plus
 * `set(..., { expectedVersion })`), wrappers in other processes that race on one session cannot both
 * persist: the loser re-reads once and rejects with SwarmActiveAgentConflictError unless the winner
 * saved the same agent. A plain get/set store gets no cross-process protection.
 */
export function createSwarmSession({ run, store, defaultAgent, agents }: SwarmSessionOptions): SwarmSession {
  const registered = new Set(agents);
  if (!registered.has(defaultAgent)) throw new Error("Swarm session defaultAgent must be in agents.");
  const pending = new Set<string>();

  return {
    async run(input, options) {
      // Check ownership before ownField, which also accepts class and base-object declarations.
      const sessionId = options == null || !Object.prototype.hasOwnProperty.call(options, "sessionId")
        ? undefined : ownField(options, "sessionId");
      if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
        throw new Error("Swarm session requires a non-empty sessionId.");
      }
      // Scopes by OmegaApp's rule R: declared getters count, a get-trap-only value is refused (TypeError).
      const scopes: Record<string, string | undefined> = {};
      for (const key of ["userId", "orgId", "workspaceId"] as const) {
        // Include undefined so delegated options cannot acquire a get-trap-only scope.
        scopes[key] = restrictingField(options, key, "The swarm session run options") as string | undefined;
      }
      const key = activeAgentKey(sessionId, scopes);
      if (pending.has(key)) throw new Error("Swarm session turn already in progress.");
      pending.add(key);
      try {
        const versioned = versionedStore(store);
        const record = versioned !== undefined ? await versioned.getRecord(key) : undefined;
        const stored = versioned !== undefined ? record?.agentId : await store.get(key);
        const agentId = stored != null && registered.has(stored) ? stored : defaultAgent;
        // Match OmegaApp's direct reads even for non-enumerable properties and class getters.
        const controls: Record<string, unknown> = {
          signal: options.signal,
          history: options.history,
          metadata: options.metadata,
          maxHandoffs: options.maxHandoffs,
          preserveHandoffHistory: options.preserveHandoffHistory
        };
        // OmegaApp reads these through ownField, not a Proxy's get trap or Object.prototype.
        for (const key of [
          "traceParent", "approveHandoff", "handoffResume",
          "onModelStreamEvent", "onModelResponse", "onModelFailure", "onToolPlan", "onSelectedToolPlan",
          "onToolExecutionStarted", "onToolExecutionSettled", "onToolResult", "onTurnCommitted",
          "maxToolCalls", "toolCallBudget", "completionContract", "journal", "pendingToolTurn",
          "receiptCarry", "onToolApprovalPending"
        ] as const) controls[key] = ownField(options, key);
        // Copy other enumerable own options without re-reading the fields captured above.
        const remaining = Object.create(null) as Record<PropertyKey, unknown>;
        for (const key of Reflect.ownKeys(options)) {
          if (key === "sessionId"
            || Object.prototype.hasOwnProperty.call(scopes, key)
            || Object.prototype.hasOwnProperty.call(controls, key)) continue;
          if (Object.getOwnPropertyDescriptor(options, key)?.enumerable) {
            remaining[key] = Reflect.get(options, key);
          }
        }
        const output = await run(input, { ...remaining, ...controls, ...scopes, sessionId, agentId });
        if (versioned !== undefined) await commitActiveAgent(versioned, key, output.agentId, record, output);
        else await store.set(key, output.agentId);
        return output;
      } finally {
        pending.delete(key);
      }
    }
  };
}
