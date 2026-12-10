/**
 * Where entries come from. By default, the checkout this CLI runs from (or OMEGA_HUB_DIR). With
 * `--from github:<owner>/<repo>@<sha-or-tag>`, a tarball from codeload.github.com, read by a minimal
 * tar reader that keeps only `hub/**` and the folders entries name in `source`, and refuses absolute
 * paths, `..`, symlinks, hard links and more than 2 MB per entry. Nothing is extracted outside a new
 * temp folder, and every entry is validated again before it is used.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { HubCheckout } from "./hub-runner.js";

export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

export interface HubSource {
  /** A repository root whose `hubDir` holds the entries (a checkout, or the extracted tarball). */
  readonly root: string;
  readonly hubDir: string;
  /** What the lock records: "checkout" or "github:<owner>/<repo>@<ref>". */
  readonly label: string;
  readonly commit: string;
}

/** The commit of a checkout, or forty zeros when git cannot say. */
export function checkoutCommit(root: string): string {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "0".repeat(40);
  }
}

export interface TarEntry {
  readonly path: string;
  readonly type: "file" | "dir" | "symlink" | "link" | "other";
  readonly data: Buffer;
}

const field = (block: Buffer, start: number, length: number) => block.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let text = data.toString("utf8");
  while (text.length > 0) {
    const space = text.indexOf(" ");
    const length = Number(text.slice(0, space));
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) out[record.slice(0, equals)] = record.slice(equals + 1);
    text = text.slice(length);
  }
  return out;
}

/** Every member of a tar archive, with pax paths applied; `comment` is the pax global comment (git archive puts the commit there). */
export function readTar(buffer: Buffer): { entries: TarEntry[]; comment?: string } {
  const entries: TarEntry[] = [];
  let comment: string | undefined;
  let pending: Record<string, string> = {};
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const block = buffer.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const size = parseInt(field(block, 124, 12).trim() || "0", 8);
    const flag = String.fromCharCode(block[156] ?? 48);
    const prefix = field(block, 345, 155);
    const name = field(block, 0, 100);
    const data = buffer.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (flag === "g") {
      comment = paxRecords(data).comment ?? comment;
      continue;
    }
    if (flag === "x") {
      pending = paxRecords(data);
      continue;
    }
    const memberPath = pending.path ?? (prefix ? `${prefix}/${name}` : name);
    pending = {};
    const type = flag === "0" || flag === "\0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "2" ? "symlink" : flag === "1" ? "link" : "other";
    entries.push({ path: memberPath, type, data: Buffer.from(data) });
  }
  return comment === undefined ? { entries } : { entries, comment };
}

/** A member path made safe: relative, no `..`, no backslashes; null when it is not. */
export function safeMemberPath(memberPath: string): string | null {
  if (memberPath.startsWith("/") || memberPath.includes("\\") || /^[A-Za-z]:/.test(memberPath)) return null;
  const parts = memberPath.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

/**
 * Extract `hub/**` and every `source` folder the entries name from a tarball into `into`. Throws on an
 * unsafe member inside those trees, or on an entry over 2 MB.
 */
export function extractHub(tarball: Buffer, into: string, hubDirName = "hub"): { commit?: string } {
  const { entries, comment } = readTar(gunzipSync(tarball, { maxOutputLength: 64 * 1024 * 1024 }));
  const members: { rel: string; entry: TarEntry }[] = [];
  for (const entry of entries) {
    const safe = safeMemberPath(entry.path);
    if (safe === null) throw new Error(`the archive holds an unsafe path: ${entry.path}`);
    const rel = safe.split("/").slice(1).join("/");
    if (rel !== "") members.push({ rel, entry });
  }
  const wanted = (prefixes: string[]) => members.filter(({ rel }) => prefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`)));
  const write = (picked: typeof members, budgetKey: (rel: string) => string) => {
    const bytes = new Map<string, number>();
    for (const { rel, entry } of picked) {
      if (entry.type === "symlink" || entry.type === "link") throw new Error(`the archive holds a link at ${rel}; entries may not contain links`);
      if (entry.type !== "file") continue;
      const key = budgetKey(rel);
      const total = (bytes.get(key) ?? 0) + entry.data.length;
      if (total > MAX_ENTRY_BYTES) throw new Error(`${key} is over ${MAX_ENTRY_BYTES} bytes`);
      bytes.set(key, total);
      const target = path.join(into, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, entry.data);
    }
  };
  write(wanted([hubDirName]), (rel) => rel.split("/").slice(0, 2).join("/"));
  const sources = new Set<string>();
  for (const { rel, entry } of members) {
    const parts = rel.split("/");
    if (parts[0] !== hubDirName || parts.length !== 3 || parts[2] !== "omega.hub.json" || entry.type !== "file") continue;
    try {
      const source = JSON.parse(entry.data.toString("utf8")).source;
      if (typeof source === "string" && safeMemberPath(source) === source && !source.startsWith(`${hubDirName}/`)) sources.add(source);
    } catch {
      // The validator reports a manifest that does not parse.
    }
  }
  if (sources.size > 0) write(wanted([...sources]), (rel) => [...sources].find((source) => rel.startsWith(`${source}/`)) ?? rel);
  return comment === undefined ? {} : { commit: comment };
}

/** Parse `github:<owner>/<repo>@<ref>`. */
export function parseGithubFrom(value: string): { owner: string; repo: string; ref: string } | null {
  const match = /^github:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)@([A-Za-z0-9._/-]+)$/.exec(value);
  return match ? { owner: match[1] ?? "", repo: match[2] ?? "", ref: match[3] ?? "" } : null;
}

/** The source `--from` names (or the checkout when it is absent). */
export async function resolveSource(from: string | undefined, checkout: HubCheckout, fetchImpl: typeof fetch = fetch): Promise<HubSource> {
  if (from === undefined || from === "checkout") {
    return { root: checkout.repoRoot, hubDir: path.relative(checkout.repoRoot, checkout.hubDir) || "hub", label: "checkout", commit: checkoutCommit(checkout.repoRoot) };
  }
  const github = parseGithubFrom(from);
  if (!github) throw new Error(`--from takes github:<owner>/<repo>@<sha-or-tag>, not "${from}"`);
  const url = `https://codeload.github.com/${github.owner}/${github.repo}/tar.gz/${github.ref}`;
  const response = await fetchImpl(url);
  if (response.status === 404 || response.status === 401 || response.status === 403) {
    throw new Error(`${github.owner}/${github.repo}@${github.ref} could not be downloaded (HTTP ${response.status}). ${github.owner}/${github.repo === "omega" ? "omega is not public yet; use a checkout" : `${github.repo} is not public, or the ref does not exist`}.`);
  }
  if (!response.ok) throw new Error(`downloading ${url} failed: HTTP ${response.status}`);
  const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-source-"));
  const length = Number(response.headers?.get?.("content-length") ?? 0);
  if (length > 32 * 1024 * 1024) throw new Error(`${url} is ${length} bytes, over the 32 MiB limit for a hub archive`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > 32 * 1024 * 1024) throw new Error(`${url} is over the 32 MiB limit for a hub archive`);
  const { commit } = extractHub(body, into);
  return { root: into, hubDir: "hub", label: from, commit: commit ?? github.ref };
}
