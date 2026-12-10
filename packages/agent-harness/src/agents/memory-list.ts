import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isMemoryOperation, isMemoryRecord, type MemoryRecord } from "@omega/core";
import { checkName, memoryScopePaths } from "./memory.js";
import { workspaceIdentity } from "./session-store.js";
import { wrapAgentText } from "./terminal-layout.js";

const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const refuse = (why: string): never => { throw new Error(`Memory list refused: ${why}; nothing was changed`); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;

/** No lock, chmod, mkdir or store initialization: listing is a pure bounded snapshot read. */
async function readPure(file: string, cap: number): Promise<unknown> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    return refuse("storage cannot be read safely");
  });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || uid !== undefined && info.uid !== uid) refuse("not an owned, single-link regular file");
    if (info.size > cap) refuse("stored data exceeds the inspection size bound");
    const buffer = Buffer.alloc(Math.min(info.size, cap) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > cap) refuse("stored data exceeds the inspection size bound");
    try { return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); }
    catch { return refuse("invalid JSON"); }
  } finally { await handle.close(); }
}

export async function listOmegaAgentMemory(workspaceRoot: string, scope = "default"): Promise<{
  scope: string; notes: Array<Pick<MemoryRecord, "id" | "createdAt" | "content" | "tags" | "metadata">>;
}> {
  try { checkName(scope, "scope"); } catch { refuse("scope must be 1-64 of A-Z, a-z, 0-9, '_' or '-', starting with a letter or digit"); }
  const root = await realpath(workspaceRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return refuse("workspace must be an existing directory");
    throw error;
  });
  if (!(await lstat(root)).isDirectory()) refuse("workspace must be an existing directory");
  const paths = memoryScopePaths(root, scope);
  for (const dir of paths.chain) {
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));
    if (!info) return { scope, notes: [] };
    if (!info.isDirectory() || info.isSymbolicLink() || uid !== undefined && info.uid !== uid) refuse("scope is not an owned directory chain");
  }
  const identity = await readPure(paths.identity, 4_096);
  const document = await readPure(paths.records, 256_000_000);
  if (identity === undefined && document === undefined) return { scope, notes: [] };
  if (!object(identity) || own(identity, "protocol") !== "omega-agents-memory-scope/v1" || own(identity, "scope") !== scope || Object.keys(identity).length !== 3) refuse("invalid scope identity");
  const storedWorkspace = own(identity as Record<string, unknown>, "workspace");
  const expected = await workspaceIdentity(root);
  if (!object(storedWorkspace) || own(storedWorkspace, "root") !== expected.root || own(storedWorkspace, "device") !== expected.device || own(storedWorkspace, "inode") !== expected.inode) refuse("scope belongs to another workspace");
  if (document === undefined) return { scope, notes: [] };
  if (!object(document)) return refuse("not a memory document");
  const keys = ["version", "records", "blocks", "links", "operations"];
  if (Object.keys(document).length && !keys.some((key) => Object.hasOwn(document, key))) refuse("not a memory document");
  const list = (key: string): unknown[] => {
    const value = own(document, key);
    return value === undefined ? [] : Array.isArray(value) ? value : refuse("invalid memory collection");
  };
  const records = list("records"), operations = list("operations");
  if (list("blocks").length || list("links").length || !records.every(isMemoryRecord) || !operations.every(isMemoryOperation)) refuse("unreadable memory records");
  const valid = records as MemoryRecord[];
  if (new Set(valid.map((r) => r.id)).size !== valid.length) refuse("duplicate record ids");
  return { scope, notes: valid.filter((r) => r.scope === "workspace" && Object.hasOwn(r, "workspaceId") && r.workspaceId === `omega-agents:${scope}`)
    .map(({ id, createdAt, content, tags, metadata }) => ({ id, createdAt, content, tags, metadata: metadata ?? {} })) };
}

// Sanitize before layout; the preview stays bounded and JSON retains the original stored bytes.
export function memoryListLine(note: Pick<MemoryRecord, "id" | "createdAt" | "content" | "metadata">): string {
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replaceAll(String.fromCharCode(0x2028), " ").replaceAll(String.fromCharCode(0x2029), " ");
  const metadata = note.metadata;
  const provenance = metadata && Object.hasOwn(metadata, "omegaAgents") ? metadata.omegaAgents : undefined;
  const values = object(provenance) ? own(provenance, "contentSources") : undefined;
  const sources = Array.isArray(values) ? [...new Set(values.filter((v): v is string => typeof v === "string" && ["workspace-file", "external", "none"].includes(v)))].sort() : undefined;
  const preview = wrapAgentText(clean(note.content.slice(0, 80)));
  const omitted = note.content.length > 80
    ? `\n${wrapAgentText(`[… ${note.content.length - 80} chars elided (${clean(note.id)}) …]`)}` : "";
  const identity = wrapAgentText(`${clean(note.id)}  ${clean(note.createdAt)}  sources: ${sources ? sources.join(", ") || "none" : "-"}`);
  return `${preview}${omitted}\n${identity}`;
}
