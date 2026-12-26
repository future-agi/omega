/**
 * Whose yes a grant in `.omega/tool-permissions.json` is. The store also reads a plain JSON file, and one key encrypts
 * the stores of every folder, so a folder from elsewhere can bring a grant, and a copy of another project's store, or a
 * link to it, opens here. `omega permissions approve` therefore signs the grant with this machine's key for the one
 * folder it was given in.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { FilePermissionStore, JsonObject, PermissionGrantRecord } from "@omega/core";
import { approvalKey } from "./chat/approval-rules.js";
import { resolveDirectoryKey } from "./chat/directory-trust.js";
import { ownField } from "./own-fields.js";
import { namedProjectOf, projectOfFile } from "./project-data-gate.js";

/** `here`: given in this folder on this computer. `elsewhere`: on this computer for another folder. `unknown`: not signed by this computer. */
export type PermissionYes = "here" | "elsewhere" | "unknown";

const PROTOCOL = "omega-permission-yes/v1";
/** The field of a grant's metadata that holds the signature: the folder's and the grant's, each 64 hex. */
const FIELD = "omegaGivenIn";

const hmac = (key: Buffer, ...parts: readonly string[]): string =>
  createHmac("sha256", key)
    .update(JSON.stringify([PROTOCOL, ...parts]))
    .digest("hex");

/** Everything that decides which calls the grant covers, and with which arguments they run. */
function covered(grant: PermissionGrantRecord): string {
  return JSON.stringify([
    grant.id,
    grant.requestId,
    grant.toolName,
    grant.agentId,
    ownField(grant, "userId") ?? null,
    ownField(grant, "workspaceId") ?? null,
    grant.sessionId,
    grant.duration,
    grant.permissions,
    ownField(grant, "argumentScope") ?? null,
    ownField(grant, "arguments") ?? null,
    ownField(grant, "matchKeys") ?? null,
    ownField(grant, "matchPatterns") ?? null,
    ownField(grant, "approvedArguments") ?? null,
    ownField(grant, "expiresAt") ?? null,
  ]);
}

function signature(key: Buffer, project: string, grant: PermissionGrantRecord): string {
  const folder = hmac(key, "folder", resolveDirectoryKey(project));
  return `${folder}${hmac(key, "grant", folder, covered(grant))}`;
}

const same = (one: string, other: string): boolean =>
  one.length === other.length && timingSafeEqual(Buffer.from(one), Buffer.from(other));

/** Whose yes `grant`, read from the store at `storePath`, is. */
export function permissionYes(
  storePath: string,
  grant: PermissionGrantRecord,
  env: NodeJS.ProcessEnv = process.env,
): PermissionYes {
  const metadata: JsonObject = ownField(grant, "metadata") ?? {};
  const signed = Object.hasOwn(metadata, FIELD) ? metadata[FIELD] : undefined;
  if (typeof signed !== "string" || !/^[0-9a-f]{128}$/u.test(signed)) return "unknown";
  const key = approvalKey(env);
  if (key === undefined) return "unknown";
  const folder = signed.slice(0, 64);
  if (!same(signed.slice(64), hmac(key, "grant", folder, covered(grant)))) return "unknown";
  // Given in this very folder it counts here, also when the folder's link came to share another project's approvals only later (by trust).
  const isGivenIn = (project: string): boolean => same(signed, signature(key, project, grant));
  return isGivenIn(namedProjectOf(storePath)) || isGivenIn(projectOfFile(storePath, env))
    ? "here"
    : "elsewhere";
}

/** Signs `grants`, which a person has just given with the store at `storePath`, for the folder of that store. */
export async function signPermissionYes(
  store: FilePermissionStore,
  storePath: string,
  grants: readonly PermissionGrantRecord[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (grants.length === 0) return;
  const given = new Set(grants.map((grant) => grant.id));
  // As the file holds them: that is what a run reads.
  const saved = (await store.listGrants()).filter((grant) => given.has(grant.id));
  const key = approvalKey(env, "make")!;
  for (const grant of saved)
    await store.updateGrant(grant.id, {
      metadata: { [FIELD]: signature(key, projectOfFile(storePath, env), grant) },
    });
}
