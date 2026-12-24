import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Sandbox } from "@omega/core";
import { preparePrivateChain } from "./session-store.js";
import { credentialIdentities, identityOf, protectedWorkspacePath, underCredential, WORKSPACE_FILE_BYTES } from "./workspace.js";

/**
 * Staging for the sandboxed shell, ported from the container-verifier staging idea: the command never sees the
 * real workspace. A link-free snapshot of its visible files is copied into a private staging directory and
 * mounted READ-ONLY; one approved output directory is mounted writable, and only changed regular text files
 * under it are copied back through the workspace's own guarded writer. Protected paths (hidden names,
 * credential and receipt names, configured credential files in any path form or by file identity) are never
 * staged, so the command cannot read them.
 */
export const STAGE_LIMITS = { maxFiles: 2_000, maxBytes: 64_000_000, maxFileBytes: 8_000_000, maxCopyBack: 200 } as const;
export const STAGE_MARKER = ".omega-stage";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface Stage {
  readonly dir: string;
  readonly src: string;
  readonly out: string;
  readonly nonce: string;
  readonly staged: number;
  /** The output directory's workspace-relative ON-DISK spelling (copy-back and omissions name real paths). */
  readonly outputDir: string;
  /** Paths left out of the snapshot (protected, links, special or oversized files), for the tool result. */
  readonly omitted: readonly string[];
  /** Digests of the output directory as staged, so only changed files are copied back. */
  readonly before: ReadonlyMap<string, string>;
}

/** Validate an output directory: a plain relative path that names no hidden or protected segment. */
export function resolveOutputDir(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 128 || path.isAbsolute(value) || value.includes("\\") || value.includes("\0")) {
    throw new Error("sandbox.outputDir must be a short relative directory such as out");
  }
  const parts = value.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === "." || part === ".." || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(part)) || protectedWorkspacePath(value)) {
    throw new Error("sandbox.outputDir must not be hidden, protected or contain . or .. segments");
  }
  return parts.join("/");
}

async function readStable(file: string, info: BigIntStats): Promise<Uint8Array> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.ino !== info.ino || opened.dev !== info.dev || !opened.isFile() || opened.nlink > 1) throw new Error("changed while it was staged");
    const buffer = Buffer.alloc(Math.min(Number(opened.size), STAGE_LIMITS.maxFileBytes) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > STAGE_LIMITS.maxFileBytes) throw new Error("grew past the staging limit");
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/**
 * Every form of a configured credential path, as core's anti-leak matcher sees it: the path as given, its realpath,
 * or (when it does not exist) the realpath of its nearest existing ancestor plus the rest, and the realpath of its
 * parent plus its name. Resolved at staging time, so `/tmp/ws/key.json` also protects `/private/tmp/ws/key.json`.
 */
async function protectedForms(files: readonly string[]): Promise<string[]> {
  const forms = new Set<string>();
  for (const file of files) {
    const given = path.resolve(file);
    forms.add(given);
    const rest: string[] = [];
    for (let current = given; ;) {
      const real = await realpath(current).catch(() => undefined);
      if (real !== undefined) { forms.add(path.join(real, ...rest)); break; }
      const parent = path.dirname(current);
      if (parent === current) break;
      rest.unshift(path.basename(current)); current = parent;
    }
    const parent = await realpath(path.dirname(given)).catch(() => undefined);
    if (parent !== undefined) forms.add(path.join(parent, path.basename(given)));
  }
  return [...forms];
}

interface OutputOnDisk { readonly exists: boolean; readonly rel: string; readonly infos: readonly BigIntStats[] }

/**
 * The output directory as it is on disk under the (canonical) workspace root. A link or non-directory in ANY
 * component is refused: following it would stage files from outside the workspace. Each existing component is
 * given its on-disk name: on a case-insensitive filesystem `OUT` names the folder `out`, and protection must be
 * judged on `out`, exactly as the file tools judge it.
 */
async function outputDirOnDisk(workspaceRoot: string, outputDir: string): Promise<OutputOnDisk> {
  const parts = outputDir.split("/"), names: string[] = [], infos: BigIntStats[] = [];
  let current = workspaceRoot;
  for (const [index, part] of parts.entries()) {
    const info = await lstat(path.join(current, part), { bigint: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (!info) return { exists: false, rel: [...names, ...parts.slice(index)].join("/"), infos };
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${outputDir} is not a plain directory in the workspace`);
    const name = await onDiskName(current, part, info);
    if (name === undefined) throw new Error(`the on-disk name of sandbox.outputDir ${outputDir} could not be determined`);
    names.push(name); infos.push(info); current = path.join(current, name);
  }
  return { exists: true, rel: names.join("/"), infos };
}

/** The entry of `parent` that IS `info` (same device and inode): `part` itself, or its other-case spelling. */
async function onDiskName(parent: string, part: string, info: BigIntStats): Promise<string | undefined> {
  const names = await readdir(parent);
  if (names.includes(part)) return part;
  for (const name of names) {
    const other = await lstat(path.join(parent, name), { bigint: true }).catch(() => undefined);
    if (other && other.dev === info.dev && other.ino === info.ino) return name;
  }
  return undefined;
}

/** Walk `root` without following links; call `visit` for each regular, singly-linked file. */
async function walk(root: string, skip: (rel: string, info: BigIntStats) => boolean, visit: (rel: string, info: BigIntStats) => Promise<void>, omitted: string[], signal: AbortSignal): Promise<void> {
  const pending = [""];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const name of (await readdir(path.join(root, dir))).sort()) {
      signal.throwIfAborted();
      const rel = dir ? `${dir}/${name}` : name;
      const info = await lstat(path.join(root, rel), { bigint: true });
      if (skip(rel, info)) { omitted.push(rel); continue; }
      if (info.isDirectory()) pending.push(rel);
      else if (info.isFile() && info.nlink === 1n) await visit(rel, info);
      else omitted.push(rel);
    }
  }
}

/**
 * Copy the workspace's visible files into `<workspace>/.omega/agents/sandbox/<id>/src` (the output directory's
 * current files into `out`). Refuses, rather than staging part of the workspace, when a bound is exceeded.
 */
export async function stageWorkspace(input: { readonly workspaceRoot: string; readonly outputDir: string; readonly protectedFiles: readonly string[]; readonly signal: AbortSignal }): Promise<Stage> {
  const { workspaceRoot, outputDir, signal } = input;
  const omega = path.join(workspaceRoot, ".omega"), base = path.join(omega, "agents", "sandbox");
  // The same private-chain rules as session state: real directories owned by this user, 0700, no links.
  await preparePrivateChain([omega, path.join(omega, "agents"), base], [], (_code, problem) => { throw new Error(`sandbox staging refused: ${problem}`); });
  const dir = path.join(base, randomBytes(8).toString("hex"));
  const src = path.join(dir, "src"), out = path.join(dir, "out");
  await mkdir(dir, { mode: 0o700 });
  try {
    await mkdir(src); await mkdir(out);
    // `rel` is workspace-relative; the walk never descends a link, so the joined path is canonical like the forms.
    const credential = await protectedForms(input.protectedFiles);
    // And by identity, so another spelling of a configured credential (letter case, a firmlink) is still refused.
    // A workspace inside a configured credential directory (under any spelling) stages nothing, like the file tools.
    const identities = await credentialIdentities(input.protectedFiles);
    const everything = await underCredential(workspaceRoot, identities);
    const isProtected = (rel: string, info: BigIntStats) => {
      const absolute = path.join(workspaceRoot, rel);
      return everything || protectedWorkspacePath(rel) || identities.has(identityOf(info)) ||
        credential.some((form) => absolute === form || absolute.startsWith(form + path.sep));
    };
    const omitted: string[] = [];
    let files = 0, bytes = 0;
    const copy = async (fromRoot: string, toRoot: string, rel: string, info: BigIntStats, skipped: string[], digests?: Map<string, string>) => {
      if (++files > STAGE_LIMITS.maxFiles) throw new Error(`the workspace has more than ${STAGE_LIMITS.maxFiles} files to stage; narrow it`);
      if (info.size > STAGE_LIMITS.maxFileBytes) { skipped.push(rel); return; }
      const data = await readStable(path.join(fromRoot, rel), info);
      if ((bytes += data.byteLength) > STAGE_LIMITS.maxBytes) throw new Error(`the workspace has more than ${STAGE_LIMITS.maxBytes} bytes to stage; narrow it`);
      await mkdir(path.dirname(path.join(toRoot, rel)), { recursive: true });
      // The snapshot holds exactly the bytes read from the identity-checked descriptor.
      await writeFile(path.join(toRoot, rel), data, { flag: "wx", mode: 0o644 });
      if (digests) digests.set(rel, sha(data));
    };
    // Refuse a linked output directory before reading any workspace bytes; from here on it has its on-disk name.
    const output = await outputDirOnDisk(workspaceRoot, outputDir);
    const outRel = output.rel, outRoot = path.join(workspaceRoot, outRel);
    await walk(workspaceRoot, (rel, info) => isProtected(rel, info) || rel === outRel, (rel, info) => copy(workspaceRoot, src, rel, info, omitted), omitted, signal);
    const before = new Map<string, string>();
    if (output.exists) {
      // Protection is judged on the on-disk workspace-relative path; the output walk reports omissions the same way.
      // An output directory that is (inside) a configured credential directory stages nothing.
      const inCredential = output.infos.some((info) => identities.has(identityOf(info)));
      const outOmitted: string[] = [];
      await walk(outRoot, (rel, info) => inCredential || isProtected(`${outRel}/${rel}`, info), (rel, info) => copy(outRoot, out, rel, info, outOmitted, before), outOmitted, signal);
      omitted.push(...outOmitted.map((rel) => `${outRel}/${rel}`));
    }
    // The writable mount point (the configured spelling the backend mounts) exists in the read-only snapshot, and a
    // marker proves the runtime sees this copy.
    await mkdir(path.join(src, outputDir), { recursive: true });
    const nonce = randomBytes(16).toString("hex");
    await writeFile(path.join(src, STAGE_MARKER), nonce, { flag: "wx", mode: 0o644 });
    // The output directory is not omitted: it is staged on its own and mounted writable.
    return { dir, src, out, nonce, staged: files, outputDir: outRel, omitted: omitted.filter((rel) => rel !== outRel).slice(0, 200), before };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Copy back changed regular UTF-8 files under the staged output directory, through the workspace's guarded
 * writer (protected names, link checks and the 256000-byte text limit still apply). Deletions are not mirrored.
 */
export async function collectOutputs(stage: Stage, workspace: Sandbox, signal: AbortSignal): Promise<{ copied: string[]; notCopied: { path: string; reason: string }[] }> {
  const copied: string[] = [], notCopied: { path: string; reason: string }[] = [], omitted: string[] = [];
  const { outputDir } = stage;
  await walk(stage.out, () => false, async (rel, info) => {
    const target = `${outputDir}/${rel}`;
    if (copied.length >= STAGE_LIMITS.maxCopyBack) { notCopied.push({ path: target, reason: `more than ${STAGE_LIMITS.maxCopyBack} changed files` }); return; }
    if (info.size > WORKSPACE_FILE_BYTES) { notCopied.push({ path: target, reason: "larger than 256000 bytes" }); return; }
    const data = await readStable(path.join(stage.out, rel), info);
    if (stage.before.get(rel) === sha(data)) return;
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { notCopied.push({ path: target, reason: "not UTF-8 text" }); return; }
    try { await workspace.writeFile(target, content); copied.push(target); } catch (error) {
      notCopied.push({ path: target, reason: error instanceof Error ? error.message : String(error) });
    }
  }, omitted, signal);
  for (const rel of omitted) notCopied.push({ path: `${outputDir}/${rel}`, reason: "not a regular, singly-linked file" });
  return { copied, notCopied: notCopied.slice(0, 100) };
}

export async function removeStage(stage: Stage): Promise<void> {
  await rm(stage.dir, { recursive: true, force: true, maxRetries: 3 });
}
