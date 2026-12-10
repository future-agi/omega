/**
 * The harvest's baseline, kept beside the executor's other private state so a resumed drive compares
 * against the picture the previous drive left, not against a fresh one that would hide the files created
 * in between.
 *
 * It lives under `<hostStateDir>/.omega/` (the tool journal and transcript checkpoint's home), never in the
 * workspace proper, and it is bound to ONE task and ONE workspace: a manifest written for another task or
 * another workspace is ignored, so a later task in a shared workspace never inherits an earlier task's
 * picture. It holds identity keys only — paths and `lstat` tuples — never file contents.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const WORKSPACE_ARTIFACT_MANIFEST_PROTOCOL = "omega-workspace-artifact-manifest/v1" as const;
export const WORKSPACE_ARTIFACT_MANIFEST_RELATIVE = path.join(".omega", "agent-loop.workspace-artifacts.v1.json");

export interface ManifestBinding {
  readonly taskId: string;
  readonly workspaceId: string;
  /** The canonical workspace root the keys were taken under. */
  readonly realRoot: string;
}

interface ManifestFile extends ManifestBinding {
  readonly protocol: typeof WORKSPACE_ARTIFACT_MANIFEST_PROTOCOL;
  readonly entries: Readonly<Record<string, string>>;
}

export function manifestPath(hostStateDir: string): string {
  return path.join(hostStateDir, WORKSPACE_ARTIFACT_MANIFEST_RELATIVE);
}

/** The baseline a previous drive of THIS task left, or `undefined` (absent, foreign, malformed, oversized). */
export async function loadManifest(
  hostStateDir: string,
  binding: ManifestBinding,
  maxEntries: number
): Promise<Map<string, string> | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath(hostStateDir), "utf8"));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const file = parsed as Partial<ManifestFile>;
  if (
    file.protocol !== WORKSPACE_ARTIFACT_MANIFEST_PROTOCOL ||
    file.taskId !== binding.taskId ||
    file.workspaceId !== binding.workspaceId ||
    file.realRoot !== binding.realRoot ||
    file.entries === null || typeof file.entries !== "object" || Array.isArray(file.entries)
  ) {
    return undefined;
  }
  const entries = Object.entries(file.entries);
  if (entries.length > maxEntries || entries.some(([key, value]) => typeof key !== "string" || typeof value !== "string")) {
    return undefined;
  }
  return new Map(entries as [string, string][]);
}

/** Atomically replace this task's baseline (temp sibling + rename). */
export async function saveManifest(
  hostStateDir: string,
  binding: ManifestBinding,
  entries: ReadonlyMap<string, string>
): Promise<void> {
  const target = manifestPath(hostStateDir);
  await mkdir(path.dirname(target), { recursive: true });
  const body: ManifestFile = {
    protocol: WORKSPACE_ARTIFACT_MANIFEST_PROTOCOL,
    taskId: binding.taskId,
    workspaceId: binding.workspaceId,
    realRoot: binding.realRoot,
    entries: Object.fromEntries(entries)
  };
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(body), { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
