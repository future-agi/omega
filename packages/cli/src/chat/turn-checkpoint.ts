import {
  type DurableRunStore,
  type MemoryRecord,
  type MemoryStore,
  type Message
} from "@omega/core";
import { assertHeldSecretAdmission, knownSecretValues, stringifyRedacted } from "../connect/known-secret-values.js";
import { persistTranscript } from "./session-controls.js";

export const CHECKPOINT_SOURCE_METADATA_KEY = "checkpointSource";
export const CHECKPOINT_SOURCE_METADATA_VALUE = "omega-chat/turn-checkpoint";

export interface InterruptedTurnCheckpointInput {
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly userContent: string;
  readonly assistantContent: string; readonly userId?: string;
}

export interface FailedTurnCheckpointInput {
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly userContent: string; readonly userId?: string;
}

export interface CompletedTurnCheckpointInput {
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly memory: MemoryStore;
  readonly agentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly transcriptUserContent: string;
  readonly userInputForMemory: string;
  readonly assistantContent: string;
  readonly correction?: unknown;
  /**
   * OME-1160: the chat's `--user`. With it the owner-less workspace project note is skipped: other users of the
   * project would recall it, and an erase by owner would leave it behind.
   */
  readonly userId?: string;
}

export interface CompletedTurnCheckpointResult {
  readonly memoryRecorded: boolean;
  readonly memorySkipped: boolean;
  /**
   * The project note the checkpoint stored, when it stored one. Its write goes through the store's write gate, which
   * masks personal data, so the chat's masked-write line reads it (`withMaskedMemoryWrites`). This is still this
   * turn's own write when cleanup retires it: the notice reports what was written and masked, not what remains.
   */
  readonly record?: MemoryRecord;
}

export async function checkpointInterruptedTurn(input: InterruptedTurnCheckpointInput): Promise<void> {
  input.history.push(
    withChatTurnAuthor({ role: "user", content: input.userContent }, ownField(input, "userId")),
    { role: "assistant", content: input.assistantContent }
  );
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
}

export async function checkpointFailedTurn(input: FailedTurnCheckpointInput): Promise<void> {
  input.history.push(withChatTurnAuthor({ role: "user", content: input.userContent }, ownField(input, "userId")));
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
}

export async function checkpointCompletedTurn(input: CompletedTurnCheckpointInput): Promise<CompletedTurnCheckpointResult> {
  input.history.push(
    withChatTurnAuthor({ role: "user", content: input.transcriptUserContent }, ownField(input, "userId")),
    { role: "assistant", content: input.assistantContent }
  );
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);

  if (input.correction !== undefined || input.userId !== undefined) {
    return { memoryRecorded: false, memorySkipped: true };
  }

  try {
    const entry: Parameters<MemoryStore["put"]>[0] = {
      // Project memory is intentionally session-independent: later sessions in the same workspace
      // should recall the fact, while other workspaces remain isolated by workspaceId matching.
      scope: "workspace",
      agentId: input.agentId,
      workspaceId: input.projectId,
      // Keep the existing text/known-value pass, then sweep JSON-spelled private-key bodies from the
      // original input. Decode only the serializer's outer string so ordinary prose/JSON stays unchanged.
      content: JSON.parse(stringifyRedacted(input.userInputForMemory, await knownSecretValues())) as string,
      tags: ["conversation", "project"],
      importance: 0.4,
      metadata: {
        runId: input.runId,
        sessionId: input.sessionId,
        projectId: input.projectId,
        [CHECKPOINT_SOURCE_METADATA_KEY]: CHECKPOINT_SOURCE_METADATA_VALUE
      }
    };
    assertHeldSecretAdmission();
    const record = await input.memory.put(entry);
    await deleteOlderCheckpointCopies(input.memory, record);
    return { memoryRecorded: true, memorySkipped: false, record };
  } catch {
    return { memoryRecorded: false, memorySkipped: false };
  }
}

const CHECKPOINT_METADATA_KEYS = ["runId", "sessionId", "projectId", CHECKPOINT_SOURCE_METADATA_KEY];
const CHECKPOINT_ABSENT_IDENTITIES = ["sessionId", "ownerId", "orgId"] as const;
// Cleanup reads MemoryRecord fields only when owned (check:no-proto-reads).
// The metadata marker and tag entries have their own guards below.
const own = <K extends keyof MemoryRecord>(record: MemoryRecord, key: K): MemoryRecord[K] | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

function readFreshCheckpoint(record: MemoryRecord) {
  const metadata = own(record, "metadata");
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const marker = Object.hasOwn(metadata, CHECKPOINT_SOURCE_METADATA_KEY)
    ? metadata[CHECKPOINT_SOURCE_METADATA_KEY] : undefined;
  const tags = own(record, "tags");
  const id = own(record, "id");
  const timestamp = own(record, "createdAt");
  if (
    marker !== CHECKPOINT_SOURCE_METADATA_VALUE || own(record, "scope") !== "workspace" ||
    // Missing own tenant ids are ineligible, even when both records lack the same field.
    typeof own(record, "agentId") !== "string" || typeof own(record, "workspaceId") !== "string" ||
    typeof own(record, "content") !== "string" || typeof id !== "string" || typeof timestamp !== "string" ||
    own(record, "kind") !== undefined || own(record, "importance") !== 0.4 ||
    !Array.isArray(tags) || tags.length !== 2 ||
    (Object.hasOwn(tags, 0) ? tags[0] : undefined) !== "conversation" ||
    (Object.hasOwn(tags, 1) ? tags[1] : undefined) !== "project" ||
    CHECKPOINT_ABSENT_IDENTITIES.some((key) => Object.hasOwn(record, key))
  ) return undefined;
  const metadataKeys = Object.keys(metadata);
  // The store's put gate may add memoryGuard for masking/findings. No other extra key is a fresh
  // checkpoint field: an unexpected store stamp must not authorize cleanup of curated history.
  if (!CHECKPOINT_METADATA_KEYS.every((key) => Object.hasOwn(metadata, key)) ||
    !metadataKeys.every((key) => CHECKPOINT_METADATA_KEYS.includes(key) || key === "memoryGuard")) return undefined;
  const createdAt = Date.parse(timestamp);
  return Number.isFinite(createdAt) ? { id, createdAt, metadataKeys } : undefined;
}

async function deleteOlderCheckpointCopies(memory: MemoryStore, record: MemoryRecord): Promise<void> {
  try {
    const reference = readFreshCheckpoint(record);
    if (reference === undefined) return;
    const listed = await memory.list("workspace", { identity: record }); // as the writer of this checkpoint
    // Include our own write, even if list omitted it, but prefer its listed state if it was rewritten.
    const candidates = listed.some((candidate) => own(candidate, "id") === reference.id) ? listed : [...listed, record];
    const eligible: { id: string; createdAt: number }[] = [];
    for (const candidate of candidates) {
      // Both sides must have the fresh stored shape, including own string agent/workspace ids.
      const entry = readFreshCheckpoint(candidate);
      if (
        entry === undefined ||
        own(candidate, "agentId") !== own(record, "agentId") ||
        own(candidate, "workspaceId") !== own(record, "workspaceId") ||
        own(candidate, "content") !== own(record, "content") ||
        entry.metadataKeys.length !== reference.metadataKeys.length ||
        !reference.metadataKeys.every((key) => entry.metadataKeys.includes(key))
      ) continue;
      eligible.push(entry);
    }
    // "Newest" is the maximum (createdAt, id), not publication order. Under clock rollback a later
    // put can lose. Every writer elects the same maximum and may retire its own lower-order write.
    const maximum = eligible.reduce<(typeof eligible)[number] | undefined>((max, entry) =>
      max === undefined || entry.createdAt > max.createdAt ||
        (entry.createdAt === max.createdAt && entry.id > max.id) ? entry : max, undefined);
    if (maximum === undefined) return;
    for (const candidate of eligible) {
      if (candidate.createdAt === maximum.createdAt && candidate.id === maximum.id) continue;
      try {
        await memory.delete(candidate.id, { identity: record });
      } catch {
        // Cleanup is best-effort for each copy; a failed delete must not stop the remaining attempts.
      }
    }
  } catch {
    // Cleanup never changes the successful put's result or its stored, masked record, even if retired.
  }
}

// ---- OME-1300 (creation-time turn author): appended so no line above moves ----
import { ownField } from "../own-fields.js";
import { withChatTurnAuthor } from "./session-controls.js";
