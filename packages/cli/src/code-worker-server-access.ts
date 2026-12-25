import {
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type CreateAgentMailboxDeliveryInput,
  type CreateAgentMailboxSessionInput,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import {
  appendRemoteAgentMailboxDelivery as appendRemoteAgentMailboxDeliveryFromServer,
  ensureRemoteAgentMailboxSession as ensureRemoteAgentMailboxSessionFromServer,
  saveRemoteDelegatedWorkArtifactRecord as saveRemoteDelegatedWorkArtifactRecordFromServer,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { codeWorkerServerApiKeyEnvMessage } from "./code-worker-refusal-names.js";

export type CodeWorkerServerAuth = OmegaCliServerAuth;

export interface CodeWorkerServerAuthIo {
  readonly env?: NodeJS.ProcessEnv;
}

export function codeWorkerServerUrlFromArgs(args: readonly string[]): string | undefined {
  const serverUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  return serverUrl !== undefined ? normalizeCodeWorkerServerUrl(serverUrl) : undefined;
}

export function codeWorkerServerAuthFromArgs(
  args: readonly string[],
  io?: CodeWorkerServerAuthIo
): CodeWorkerServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = (io?.env ?? process.env)[envName]?.trim();
  if (!apiKey) {
    throw new Error(codeWorkerServerApiKeyEnvMessage(envName));
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

export function normalizeCodeWorkerServerUrl(value: string): string {
  return withoutTrailingSlashes(value);
}

export async function ensureRemoteAgentMailboxSession(
  serverUrl: string,
  auth: CodeWorkerServerAuth,
  sessionId: string,
  input: CreateAgentMailboxSessionInput
): Promise<AgentMailboxSession> {
  return ensureRemoteAgentMailboxSessionFromServer(serverUrl, auth, sessionId, toJsonObject(input));
}

export async function appendRemoteAgentMailboxDelivery(
  serverUrl: string,
  auth: CodeWorkerServerAuth,
  sessionId: string,
  input: CreateAgentMailboxDeliveryInput
): Promise<AgentMailboxDelivery> {
  return appendRemoteAgentMailboxDeliveryFromServer(serverUrl, auth, sessionId, toJsonObject(input));
}

export async function saveRemoteDelegatedWorkArtifactRecord(
  serverUrl: string,
  auth: CodeWorkerServerAuth,
  body: unknown
): Promise<OmegaDelegatedWorkArtifactRecord> {
  return saveRemoteDelegatedWorkArtifactRecordFromServer(serverUrl, auth, toJsonObject(body));
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function toJsonObject(value: unknown): JsonObject {
  const parsed = JSON.parse(JSON.stringify(value)) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Imported last (hoisted) so the lines above keep their numbers (docs cite them).
import { withoutTrailingSlashes } from "./edge-runs.js";
