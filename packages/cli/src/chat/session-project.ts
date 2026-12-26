/**
 * Which project a saved chat session belongs to. The store masks every string it writes, so the name of a folder that looks
 * like a key is on disk as `[redacted]`, a name many folders share. For such a record the store writes a hash of the real
 * project id beside it, and only that hash says whose session it is. A record an earlier version saved has no hash: it can
 * be found and opened ({@link sessionMayBeOfProject}), and nothing that picks sessions by their project removes it.
 */
import { createHash } from "node:crypto";
import { redactSecretsInText, type DurableRunRecord } from "@omega/core";
import { environmentSecretValues } from "../connect/known-secret-values.js";
import { ownField } from "../own-fields.js";

/** The metadata key of the hash; a record whose project id is stored as it is has none. */
const CHAT_SESSION_PROJECT_KEY_METADATA_KEY = "projectKey";
const PREFIX = "project-key:";

export function sessionProjectKey(projectId: string): string {
  return `${PREFIX}${createHash("sha256").update(projectId).digest("hex")}`;
}

/** What of a session's record says which project it is of. */
type ProjectFields = Pick<DurableRunRecord, "input" | "metadata">;

/** The hash of the project `ref` names: a project id, or a {@link sessionProjectRef} that is the hash already. */
export function projectKeyOfRef(ref: string): string {
  return ref.startsWith(PREFIX) ? ref : sessionProjectKey(ref);
}

/** `record` with the hash of its project id, when `mask` changes the id. A hash that is there stays: it was made from the real id. */
export function withSessionProjectKey(
  record: DurableRunRecord,
  mask: (text: string) => string,
): DurableRunRecord {
  const projectId = storedText(record, "projectId");
  if (
    projectId === undefined ||
    storedProjectKey(record) !== undefined ||
    mask(projectId) === projectId
  )
    return record;
  return {
    ...record,
    metadata: {
      ...record.metadata,
      [CHAT_SESSION_PROJECT_KEY_METADATA_KEY]: sessionProjectKey(projectId),
    },
  };
}

/**
 * What names the project of `record`: the hash, or the project id as it is stored. Undefined when it names none, or two.
 * Either can stand for the project id in {@link sessionIsOfProject}.
 */
export function sessionProjectRef(record: ProjectFields): string | undefined {
  const refs = sessionProjectRefs(record);
  return refs.length === 1 ? refs[0] : undefined;
}

/** {@link sessionProjectRef} for a record that can name two projects: its metadata one, the input of its run another. */
export function sessionProjectRefs(record: ProjectFields): string[] {
  const key = storedProjectKey(record);
  return key !== undefined ? [key] : storedProjectIds(record);
}

/** Whether `record` is a session of the project `projectId`. */
export function sessionIsOfProject(record: DurableRunRecord, projectId: string): boolean {
  const wanted =
    storedProjectKey(record) === undefined || projectId.startsWith(PREFIX)
      ? projectId
      : sessionProjectKey(projectId);
  const refs = sessionProjectRefs(record);
  return refs.length > 0 && refs.every((ref) => ref === wanted);
}

/** Whether `record` was saved by an earlier version under the masked name of `projectId`: it is this project's, or that of another folder named like a key. */
export function sessionProjectIsUnclear(record: DurableRunRecord, projectId: string): boolean {
  const ids = storedProjectIds(record);
  if (storedProjectKey(record) !== undefined || ids.length !== 1 || ids[0] === projectId)
    return false;
  const masked = redactSecretsInText(projectId, { values: environmentSecretValues() });
  // In a store several folders share, a project id ends in a hash of its folder. Without it the name can be any folder's.
  const folderHash = /-[0-9a-f]{12}$/u.exec(projectId)?.[0] ?? "";
  return masked !== projectId && ids[0] === masked && masked.endsWith(folderHash);
}

/** What a row of the session index says about its session's project, as a record. */
export function indexedSession(row: {
  readonly projectId?: string;
  readonly projectKey?: string;
}): DurableRunRecord {
  const { projectId, projectKey } = row;
  return {
    metadata: {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(projectKey !== undefined ? { [CHAT_SESSION_PROJECT_KEY_METADATA_KEY]: projectKey } : {}),
    },
  } as unknown as DurableRunRecord;
}

/** Whether a chat of `projectId` lists and opens `record`. */
export function sessionMayBeOfProject(record: DurableRunRecord, projectId: string): boolean {
  return sessionIsOfProject(record, projectId) || sessionProjectIsUnclear(record, projectId);
}

/**
 * The folder the chat of `record` was started in, as Omega's own part of the instructions names it (`renderOperatingEnvironment`), before
 * any text of the project. A name in it that looks like a key is masked.
 */
export function sessionStartFolder(record: DurableRunRecord): string | undefined {
  const instructions = ownField(
    (record.agent as DurableRunRecord["agent"] | undefined) ?? {},
    "instructions",
  );
  if (typeof instructions !== "string") return undefined;
  return /^- Working directory: (.+)$/mu.exec(instructions)?.[1];
}

/** The project ids a record names: the chat's metadata, and the input of its run. */
function storedProjectIds(record: ProjectFields): string[] {
  const workspaceId = ownField(
    (record.input as DurableRunRecord["input"] | undefined) ?? {},
    "workspaceId",
  ); // a caller's own store can leave it out
  return [
    ...new Set(
      [storedText(record, "projectId"), workspaceId].filter(
        (value): value is string => typeof value === "string",
      ),
    ),
  ];
}

function storedProjectKey(record: ProjectFields): string | undefined {
  return storedText(record, CHAT_SESSION_PROJECT_KEY_METADATA_KEY);
}

function storedText(record: ProjectFields, key: string): string | undefined {
  const value = ownField(record.metadata ?? {}, key);
  return typeof value === "string" ? value : undefined;
}
