import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { approvalFollowUpsOf } from "./approval-follow-up.js";
import { createOmega, type OmegaApp, type OmegaAppOptions } from "./framework.js";
import { withFileLock } from "./file-lock.js";
import { ownField } from "./own-fields.js";
import {
  checkActiveAgentWrite,
  commitActiveAgent,
  SwarmActiveAgentConflictError,
  versionedStore,
  type SwarmActiveAgentRecord,
  type SwarmActiveAgentSetOptions
} from "./swarm-active-agent-store.js";
import type { AgentId, AgentSpec, Message, RunInput, RunOutput } from "./types.js";
import { AGENT_SPEC_GUARDRAIL_CHECKS } from "./workflow-guardrails.js";

/** Persists the last successful agent; get/set receive an opaque, tenant-scoped session key. */
export interface OmegaSwarmActiveAgentStore {
  /** Returns the saved agent, or undefined for a new session. */
  get(sessionId: string): Promise<AgentId | undefined>;
  /**
   * Optional versioned read. When present, the swarm writes with `expectedVersion` set to the version
   * read at the start of the run, so a concurrent writer surfaces as SwarmActiveAgentConflictError.
   */
  getRecord?(sessionId: string): Promise<SwarmActiveAgentRecord | undefined>;
  /** Saves the agent only after the routed run has resolved successfully. */
  set(sessionId: string, agentId: AgentId, options?: SwarmActiveAgentSetOptions): Promise<void>;
}

/** Configuration for a named swarm backed by the existing app handoff router. */
export interface OmegaSwarmOptions {
  /** At least two uniquely identified agents; absent handoffs become a mesh excluding self. */
  readonly agents: readonly AgentSpec[];
  /** Registered agent to start new sessions and runs without a session id. */
  readonly defaultAgent: AgentId;
  /** Providers, tools and runtime options forwarded to the underlying app. */
  readonly app?: Omit<OmegaAppOptions, "agents" | "defaultAgent">;
  /** Defaults to an in-memory store private to this swarm instance. */
  readonly activeAgentStore?: OmegaSwarmActiveAgentStore;
  /** Carried hop history only; "last-turn" keeps the latest user turn and following messages. Defaults to "full". */
  readonly handoffHistory?: "full" | "last-turn" | ((messages: Message[]) => Message[]);
}

/** The unchanged app result plus the agent that produced its final answer. */
export interface OmegaSwarmRunOutput extends RunOutput {
  /** Final routed agent, not a requested target that never ran. */
  readonly activeAgent: AgentId;
}

/** A swarm delegates routing to OmegaApp and remembers the active agent by session. */
export interface OmegaSwarm {
  /** Underlying app; direct calls to it do not update this swarm's active-agent store. */
  readonly app: OmegaApp;
  /** Runs from the saved agent, or the default; a rejected run does not save a new agent. */
  run(input: RunInput): Promise<OmegaSwarmRunOutput>;
}

function activeAgentKey(input: RunInput, sessionId: string): string {
  // Serialize primitives so inherited toJSON cannot collapse tenant keys.
  const parts = ["omega-swarm/v1", ownField(input, "orgId") ?? null,
    ownField(input, "workspaceId") ?? null, ownField(input, "userId") ?? null, sessionId].map((part) => JSON.stringify(part));
  return "[" + parts.join(",") + "]";
}

/**
 * Creates a swarm with automatic handoff routing and session-local active-agent continuity.
 * Explicit handoff lists and their policies are preserved. Each run permits at most as many
 * handoffs as there are swarm agents, so cyclic requests cannot route indefinitely.
 * Runs without a sessionId always start at defaultAgent and never access the active-agent store.
 */
export function createSwarm(options: OmegaSwarmOptions): OmegaSwarm {
  const { defaultAgent } = options;
  const handoffHistory = ownField(options, "handoffHistory");
  const ids = options.agents.map((agent) => agent.id);
  if (ids.length < 2) throw new RangeError("A swarm requires at least two agents.");
  if (new Set(ids).size !== ids.length) throw new TypeError("Swarm agent ids must be unique.");
  if (!ids.includes(defaultAgent)) throw new TypeError("defaultAgent must belong to the swarm.");
  const agents = options.agents.map((agent) => {
    if (agent.handoffs !== undefined) return agent;
    const spec = { ...agent, handoffs: ids.filter((id) => id !== agent.id) };
    const checks = AGENT_SPEC_GUARDRAIL_CHECKS.get(agent);
    if (checks !== undefined) AGENT_SPEC_GUARDRAIL_CHECKS.set(spec, checks);
    return spec;
  });
  const historyFilter = handoffHistory === "last-turn"
    ? (messages: Message[]) => {
      const followUps = approvalFollowUpsOf(messages);
      let index = messages.length - 1;
      while (index >= 0 && (
        messages[index]?.role !== "user" || messages[index]?.metadata?.runtimeContinuation !== undefined || followUps.has(messages[index]!)
      )) index -= 1;
      return index < 0 ? [] : messages.slice(index);
    }
    : typeof handoffHistory === "function" ? handoffHistory : undefined;
  const app = createOmega({ ...options.app, agents, defaultAgent });
  const activeAgents = new Map<string, AgentId>();
  const store = options.activeAgentStore ?? {
    async get(sessionId: string) { return activeAgents.get(sessionId); },
    async set(sessionId: string, agentId: AgentId) { activeAgents.set(sessionId, agentId); }
  };
  return {
    app,
    async run(input) {
      const sessionId = ownField(input, "sessionId");
      const key = sessionId === undefined ? undefined : activeAgentKey(input, sessionId);
      const versioned = versionedStore(store);
      const record = key !== undefined && versioned !== undefined ? await versioned.getRecord(key) : undefined;
      const start = key === undefined ? defaultAgent
        : (versioned !== undefined ? record?.agentId : await store.get(key)) ?? defaultAgent;
      const output = await app.run(start, input, {
        maxHandoffs: agents.length,
        ...(historyFilter === undefined ? {} : { handoffHistory: historyFilter })
      });
      const chain = output.metadata?.handoffChain;
      const last = Array.isArray(chain) ? chain.at(-1) : undefined;
      // A non-routed run may carry caller metadata; only trust a hop matching the actual responder.
      const activeAgent = typeof last === "string" && last === output.agentId ? last : output.agentId;
      const result = { ...output, activeAgent };
      if (key !== undefined) {
        if (versioned !== undefined) await commitActiveAgent(versioned, key, activeAgent, record, result);
        else await store.set(key, activeAgent);
      }
      return result;
    }
  };
}

/**
 * Stores active agents in private, atomically replaced JSON files named by the session id's SHA-256.
 * Each record carries a version; writes compare and bump it under a per-record lock file, so store
 * instances in different processes sharing the directory cannot both win a versioned write. Each write
 * fsyncs the new record before renaming it into place, then fsyncs the directory.
 *
 * A record written before versions reads as version 1. A legacy (unversioned) writer that still runs
 * against the directory keeps writing records without a version, which always read as version 1, so it
 * defeats the version fence. Drain and upgrade every legacy writer before relying on the fence.
 */
export class FileSwarmActiveAgentStore implements OmegaSwarmActiveAgentStore {
  private readonly directory: string;
  /** Uses directory for persistence, creating it on the first write. */
  constructor({ directory }: { directory: string }) { this.directory = directory; }

  /** Returns undefined for missing, unreadable or corrupt session records; never throws on reads. */
  async get(sessionId: string): Promise<AgentId | undefined> {
    try {
      return (await this.getRecord(sessionId))?.agentId;
    } catch {
      return undefined;
    }
  }

  /**
   * Returns the agent and its version (1 for a record written before versions). A missing file or
   * unparseable content is undefined; any other read error (EACCES, EIO, EISDIR) rejects, so a swarm turn
   * is refused before it runs instead of starting from a reset version.
   */
  async getRecord(sessionId: string): Promise<SwarmActiveAgentRecord | undefined> {
    const text = await readRecordFile(this.path(sessionId));
    return text === undefined ? undefined : parseActiveAgentRecord(text);
  }

  /**
   * Atomically replaces a mode-0600 record in a mode-0700 directory; write failures reject. With
   * `expectedVersion`, throws SwarmActiveAgentConflictError if another writer moved the record.
   */
  async set(sessionId: string, agentId: AgentId, options?: SwarmActiveAgentSetOptions): Promise<void> {
    const expected = checkActiveAgentWrite(agentId, options);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const file = this.path(sessionId);
    await withFileLock(`${file}.lock`, async () => {
      const actual = (await this.lockedVersion(file)) ?? 0;
      if (expected !== undefined && actual !== expected) throw new SwarmActiveAgentConflictError(expected, actual);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        // Durable replace: flush the new record before it becomes visible, then flush the rename itself.
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ activeAgent: agentId, version: actual + 1 }), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
      await syncDirectory(this.directory);
    });
  }

  /**
   * The version a locked write compares against. Only a missing file is version 0. Other read errors
   * reject, because treating an unreadable record as absent would reset its version and let a stale
   * writer win. Content that cannot be parsed counts as absent, so set can still repair a corrupt record.
   */
  private async lockedVersion(file: string): Promise<number | undefined> {
    const text = await readRecordFile(file);
    return text === undefined ? undefined : parseActiveAgentRecord(text)?.version;
  }

  private path(sessionId: string): string {
    return join(this.directory, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
  }
}

/** Read a record file; only a missing file is undefined, every other read error rejects. */
async function readRecordFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Flush a directory entry change (the rename) to disk, best effort. Windows cannot open a directory for fsync. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  // Best effort: the rename has already committed the record. Rejecting now would fail a write that
  // landed, and some filesystems (network, FUSE) refuse fsync on a directory.
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* The record is written; only its durability across a crash is not guaranteed here. */
  }
}

/** Parse a file record; corrupt or malformed content is undefined, and a record without a version is version 1. */
function parseActiveAgentRecord(text: string): SwarmActiveAgentRecord | undefined {
  let record: unknown;
  try { record = JSON.parse(text); } catch { return undefined; }
  if (typeof record !== "object" || record === null || !Object.hasOwn(record, "activeAgent")) return undefined;
  const activeAgent = (record as { activeAgent: unknown }).activeAgent;
  if (typeof activeAgent !== "string" || activeAgent.length === 0) return undefined;
  const version = Object.hasOwn(record, "version") ? (record as { version: unknown }).version : 1;
  return typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? { agentId: activeAgent, version } : undefined;
}
