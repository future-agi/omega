/**
 * W3-07 — world import orchestrator. One concern: turn a normalized `WorldImportBundle`
 * (world-import-adapters.ts) into landed, reversible state — foreign chats → RESUMABLE
 * session-store-v2 records; instruction files → a governed project-memory block in
 * `.omega/instructions.md` (a path Omega actually loads into the agent prompt, see
 * project-instructions.ts); MCP servers → the consent/probe path (W2-06). Every landed item is
 * written to a hash-chained receipt journal so the import is REVERSIBLE (`undoWorldImport`). The
 * chain mirrors the W1-05 approval-rules pattern — HMAC-SHA256 over each entry + the previous hash,
 * keyed by a machine-local 0600 secret OUTSIDE the workspace, so a journal shipped inside a cloned
 * repo can never self-verify and drive an undo (core delta: the security kernel's audit store is the
 * eventual home; this is the cli-side mirror). Pure orchestration + injectable SINK ports so unit
 * tests never touch a real store, MCP process, or network; `previewWorldImport` is read-only.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { createPrefixedIdentifier } from "../identifiers.js";
import {
  readWorldImportBundle,
  worldImportHome,
  type ImportToolId,
  type WorldImportBundle,
  type WorldImportFs,
  type WorldImportInstruction,
  type WorldImportServer,
  type WorldImportSession
} from "./world-import-adapters.js";

export const WORLD_IMPORT_JOURNAL_PROTOCOL = "omega-world-import-journal/v1" as const;
export const WORLD_IMPORT_JOURNAL_RELATIVE_PATH = ".omega/world-import-journal.json";
const GENESIS_HASH = "genesis";
const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export type WorldImportItemKind = "session" | "instruction" | "server";

/** One landed thing — `ref` is the handle its sink reverses (record id · block marker · server name). */
export interface WorldImportReceiptItem {
  readonly kind: WorldImportItemKind;
  readonly ref: string;
  readonly label: string;
  readonly note?: string;
  readonly reversed?: boolean;
}

export interface WorldImportReceipt {
  readonly id: string;
  readonly tool: ImportToolId;
  readonly createdAt: string;
  readonly items: readonly WorldImportReceiptItem[];
  readonly prevHash: string;
  readonly hash: string;
}


export interface WorldImportSessionSink {
  /** Land a foreign chat as a resumable session record; returns its durable record + session id. */
  add(session: WorldImportSession): Promise<{ readonly recordId: string; readonly sessionId: string }>;
  /** Reverse a landed session (soft-delete: drop it from the resume picker). */
  remove(recordId: string): Promise<void>;
}

export interface WorldImportInstructionSink {
  add(input: { readonly receiptId: string; readonly tool: ImportToolId; readonly instruction: WorldImportInstruction }): Promise<{ readonly ref: string }>;
  remove(ref: string): Promise<void>;
}

export interface WorldImportServerSink {
  /** Land through the consent/probe path; returns the connect verdict for the receipt. */
  add(server: WorldImportServer): Promise<{ readonly connected: boolean; readonly note: string }>;
  remove(name: string): Promise<void>;
}

export interface WorldImportIo {
  readonly workspaceRoot: string;
  readonly fs?: WorldImportFs;
  /** Override the foreign home (tests) — defaults to the tool's on-disk config home. */
  readonly home?: string;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly newReceiptId?: () => string;
  readonly sessions?: WorldImportSessionSink;
  readonly instructions?: WorldImportInstructionSink;
  readonly servers?: WorldImportServerSink;
}


export interface WorldImportPreview {
  readonly tool: ImportToolId;
  readonly home: string;
  readonly found: boolean;
  readonly sessions: readonly { readonly foreignId: string; readonly title: string; readonly turns: number }[];
  readonly instructions: readonly { readonly name: string; readonly chars: number }[];
  readonly servers: readonly { readonly name: string; readonly transport: "stdio" | "http" }[];
  readonly warnings: readonly string[];
  readonly empty: boolean;
}

export function previewWorldImport(tool: ImportToolId, io: WorldImportIo): WorldImportPreview {
  const bundle = readBundle(tool, io);
  const sessions = bundle.sessions.map((s) => ({ foreignId: s.foreignId, title: s.title ?? s.foreignId, turns: s.messages.filter((m) => m.role === "user").length }));
  const instructions = bundle.instructions.map((i) => ({ name: i.name, chars: i.content.length }));
  const servers = bundle.servers.map((s) => ({ name: s.name, transport: (s.url !== undefined ? "http" : "stdio") as "stdio" | "http" }));
  const empty = sessions.length === 0 && instructions.length === 0 && servers.length === 0;
  return { tool, home: bundle.home, found: bundle.found, sessions, instructions, servers, warnings: bundle.warnings, empty };
}

export interface WorldImportApplyResult {
  readonly receiptId: string;
  readonly tool: ImportToolId;
  readonly landedSessions: number;
  readonly landedInstructions: number;
  readonly landedServers: number;
  readonly items: readonly WorldImportReceiptItem[];
  readonly skipped: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Land every importable item through its sink and append ONE hash-chained receipt. A category with
 * no sink, or a single item's failure, is recorded as a `skipped` note (never silently dropped) so a
 * partial import is still receipted and reversible; this never throws.
 */
export async function applyWorldImport(tool: ImportToolId, io: WorldImportIo): Promise<WorldImportApplyResult> {
  const bundle = readBundle(tool, io);
  const now = io.now ?? (() => new Date());
  const receiptId = (io.newReceiptId ?? (() => createPrefixedIdentifier("wi")))();
  const items: WorldImportReceiptItem[] = [];
  const skipped: string[] = [];
  const land = async (kind: WorldImportItemKind, label: string, run: () => Promise<WorldImportReceiptItem>): Promise<void> => {
    try {
      items.push(await run());
    } catch (error) {
      skipped.push(`${kind} "${label}"${error instanceof NoSinkError ? ` (${error.message})` : ` — ${errText(error)}`}`);
    }
  };

  for (const s of bundle.sessions) {
    const label = s.title ?? s.foreignId;
    await land("session", label, async () => {
      const { recordId } = await requireSink(io.sessions, "no session sink").add(s);
      return { kind: "session", ref: recordId, label };
    });
  }
  for (const instruction of bundle.instructions) {
    await land("instruction", instruction.name, async () => {
      const { ref } = await requireSink(io.instructions, "no instruction sink").add({ receiptId, tool, instruction });
      return { kind: "instruction", ref, label: instruction.name };
    });
  }
  for (const server of bundle.servers) {
    await land("server", server.name, async () => {
      const { connected, note } = await requireSink(io.servers, "no server sink").add(server);
      return { kind: "server", ref: server.name, label: server.name, note: connected ? note : `${note} (saved disabled)` };
    });
  }

  if (items.length > 0) {
    appendReceipt(io.workspaceRoot, { id: receiptId, tool, createdAt: now().toISOString(), items }, io.env ?? process.env);
  }
  const count = (k: WorldImportItemKind): number => items.filter((i) => i.kind === k).length;
  return { receiptId, tool, landedSessions: count("session"), landedInstructions: count("instruction"), landedServers: count("server"), items, skipped, warnings: bundle.warnings };
}

class NoSinkError extends Error {}
function requireSink<T>(sink: T | undefined, message: string): T {
  if (sink === undefined) throw new NoSinkError(message);
  return sink;
}

export interface WorldImportUndoResult {
  readonly ok: boolean;
  readonly receiptId: string;
  readonly reversed: number;
  readonly failed: readonly string[];
  /** Set false when the journal failed chain verification — undo refuses (fail-closed). */
  readonly chainOk: boolean;
}

/**
 * Reverse a receipt's landed items (each via its sink), then re-seal the journal with the reversed
 * items marked. FAIL-CLOSED: a journal whose chain does not verify under this machine's key is never
 * acted on (a forged/hand-edited journal can't drive deletions).
 */
export async function undoWorldImport(receiptId: string, io: WorldImportIo): Promise<WorldImportUndoResult> {
  const env = io.env ?? process.env;
  const snapshot = loadJournal(io.workspaceRoot, env);
  if (!snapshot.chainOk) {
    return { ok: false, receiptId, reversed: 0, failed: ["journal failed integrity check — undo refused"], chainOk: false };
  }
  const receipt = snapshot.receipts.find((r) => r.id === receiptId);
  if (receipt === undefined) {
    return { ok: false, receiptId, reversed: 0, failed: [`no import receipt ${receiptId}`], chainOk: true };
  }
  const failed: string[] = [];
  const failedRefs = new Set<string>();
  let reversed = 0;
  for (const item of [...receipt.items].reverse()) {
    if (item.reversed === true) continue;
    try {
      await removeItem(item, io);
      reversed += 1;
    } catch (error) {
      failed.push(`${item.kind} "${item.label}": ${errText(error)}`);
      failedRefs.add(item.ref);
    }
  }
  const updated = snapshot.receipts.map((r) =>
    r.id === receiptId ? { ...r, items: r.items.map((i) => (failedRefs.has(i.ref) ? i : { ...i, reversed: true })) } : r
  );
  rewriteJournal(io.workspaceRoot, updated, env);
  return { ok: failed.length === 0, receiptId, reversed, failed, chainOk: true };
}

async function removeItem(item: WorldImportReceiptItem, io: WorldImportIo): Promise<void> {
  const sink = item.kind === "session" ? io.sessions : item.kind === "instruction" ? io.instructions : io.servers;
  await requireSink(sink as { remove(ref: string): Promise<void> } | undefined, `no ${item.kind} sink`).remove(item.ref);
}

/** List receipts for `/import undo` discovery (newest first). Unverified journals still list. */
export function listWorldImportReceipts(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): {
  readonly receipts: readonly WorldImportReceipt[];
  readonly chainOk: boolean;
} {
  const snapshot = loadJournal(workspaceRoot, env);
  return { receipts: [...snapshot.receipts].reverse(), chainOk: snapshot.chainOk };
}

// --- hash-chained journal (mirrors the W1-05 approval-rules chain) ---------------------------

function readBundle(tool: ImportToolId, io: WorldImportIo): WorldImportBundle {
  return readWorldImportBundle(tool, io.fs, io.home ?? worldImportHome(tool, io.env ?? process.env));
}

function errText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 120);
}

export function worldImportJournalPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "world-import-journal.json");
}

function keyPath(env: NodeJS.ProcessEnv): string {
  return path.join(connectHomeDir(env), "world-import.key");
}

function readKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  try {
    const raw = readFileSync(keyPath(env), "utf8").trim();
    return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
  } catch {
    return undefined;
  }
}

function loadOrCreateKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readKey(env);
  if (existing !== undefined) return existing;
  const key = randomBytes(32);
  mkdirSync(path.dirname(keyPath(env)), { recursive: true, mode: 0o700 });
  writeFileAtomic(keyPath(env), `${key.toString("hex")}\n`);
  return key;
}

function receiptHash(key: Buffer, entry: Omit<WorldImportReceipt, "hash">): string {
  return createHmac("sha256", key)
    .update([WORLD_IMPORT_JOURNAL_PROTOCOL, entry.id, entry.tool, entry.createdAt, JSON.stringify(entry.items), entry.prevHash].join("\n"))
    .digest("hex");
}

export function verifyWorldImportChain(receipts: readonly WorldImportReceipt[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (receipts.length === 0) return true;
  const key = readKey(env);
  if (key === undefined) return false;
  let prev = GENESIS_HASH;
  for (const r of receipts) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || receiptHash(key, rest) !== hash) return false;
    prev = r.hash;
  }
  return true;
}

interface JournalSnapshot {
  readonly receipts: readonly WorldImportReceipt[];
  readonly chainOk: boolean;
}

function loadJournal(workspaceRoot: string, env: NodeJS.ProcessEnv): JournalSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(worldImportJournalPath(workspaceRoot), "utf8"));
  } catch (error) {
    // Missing file ⇒ empty + trustworthy; unparseable ⇒ fail-closed (chainOk:false).
    return { receipts: [], chainOk: (error as NodeJS.ErrnoException)?.code === "ENOENT" };
  }
  const list = (parsed as { receipts?: unknown })?.receipts;
  const receipts = Array.isArray(list) ? list.filter(isReceiptShape) : [];
  const allValid = Array.isArray(list) && receipts.length === list.length;
  return { receipts, chainOk: allValid && verifyWorldImportChain(receipts, env) };
}

/** Seal `entries` into a fresh valid chain from genesis, preserving payload fields (ids, items). */
function sealChain(key: Buffer, entries: readonly Omit<WorldImportReceipt, "prevHash" | "hash">[]): WorldImportReceipt[] {
  const chained: WorldImportReceipt[] = [];
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    const unhashed = { ...entry, prevHash: prev };
    const sealed: WorldImportReceipt = { ...unhashed, hash: receiptHash(key, unhashed) };
    chained.push(sealed);
    prev = sealed.hash;
  }
  return chained;
}

function appendReceipt(workspaceRoot: string, entry: Omit<WorldImportReceipt, "prevHash" | "hash">, env: NodeJS.ProcessEnv): void {
  const snapshot = loadJournal(workspaceRoot, env);
  const base = snapshot.chainOk ? snapshot.receipts : [];
  writeJournal(workspaceRoot, sealChain(loadOrCreateKey(env), [...base.map(stripSeal), entry]));
}

/** Re-chain the given receipts (used after undo marks items reversed). */
function rewriteJournal(workspaceRoot: string, receipts: readonly WorldImportReceipt[], env: NodeJS.ProcessEnv): void {
  writeJournal(workspaceRoot, sealChain(loadOrCreateKey(env), receipts.map(stripSeal)));
}

function stripSeal(r: WorldImportReceipt): Omit<WorldImportReceipt, "prevHash" | "hash"> {
  const { hash: _hash, prevHash: _prev, ...rest } = r;
  return rest;
}

function writeJournal(workspaceRoot: string, receipts: readonly WorldImportReceipt[]): void {
  const file = worldImportJournalPath(workspaceRoot);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify({ protocol: WORLD_IMPORT_JOURNAL_PROTOCOL, receipts }, null, 2)}\n`);
}

function isReceiptShape(value: unknown): value is WorldImportReceipt {
  const r = value as Partial<WorldImportReceipt> | null;
  return r !== null && typeof r === "object" && typeof r.id === "string" &&
    (r.tool === "hermes" || r.tool === "openclaw") && typeof r.createdAt === "string" &&
    Array.isArray(r.items) && typeof r.prevHash === "string" && typeof r.hash === "string";
}

function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort: the write succeeded; permissions stay whatever the platform allows
  }
  renameSync(tmp, file);
}


const plural = (n: number): string => (n === 1 ? "" : "s");

export function formatWorldImportPreview(p: WorldImportPreview): string {
  if (!p.found) return `no ${p.tool} setup found at ${p.home} — nothing to import.`;
  if (p.empty) return `${p.tool}: found the config at ${p.home}, but no chats, instructions, or servers to import.`;
  const lines = [`import preview — ${p.tool} (${p.home}) · dry run, nothing written yet:`];
  if (p.sessions.length > 0) {
    lines.push(`  chats (${p.sessions.length}) → resumable sessions:`);
    for (const s of p.sessions.slice(0, 8)) lines.push(`    · ${s.title} (${s.turns} turn${plural(s.turns)})`);
    if (p.sessions.length > 8) lines.push(`    …and ${p.sessions.length - 8} more`);
  }
  if (p.instructions.length > 0) {
    lines.push(`  instructions (${p.instructions.length}) → governed project memory (.omega/instructions.md):`);
    for (const i of p.instructions) lines.push(`    · ${i.name} (${i.chars} chars)`);
  }
  if (p.servers.length > 0) {
    lines.push(`  MCP servers (${p.servers.length}) → consent + probe before bridging:`);
    for (const s of p.servers) lines.push(`    · ${s.name} (${s.transport})`);
  }
  for (const w of p.warnings) lines.push(`  ▲ ${w}`);
  lines.push(`  land it: /import ${p.tool} apply — every item is receipted and reversible (/import undo)`);
  return lines.join("\n");
}

export function formatWorldImportApply(r: WorldImportApplyResult): string {
  const parts: string[] = [];
  if (r.landedSessions > 0) parts.push(`${r.landedSessions} chat${plural(r.landedSessions)} → /resume`);
  if (r.landedInstructions > 0) parts.push(`${r.landedInstructions} instruction file${plural(r.landedInstructions)} → project memory`);
  if (r.landedServers > 0) parts.push(`${r.landedServers} MCP server${plural(r.landedServers)}`);
  if (parts.length === 0) {
    return `nothing imported from ${r.tool}${r.skipped.length > 0 ? ` — ${r.skipped.join("; ")}` : ""}`;
  }
  const lines = [`✓ imported from ${r.tool}: ${parts.join(" · ")}`];
  for (const item of r.items.filter((i) => i.kind === "server")) lines.push(`    ${item.label}: ${item.note ?? "saved"}`);
  for (const s of r.skipped) lines.push(`    ▲ skipped ${s}`);
  lines.push(`  receipt ${r.receiptId} — undo the whole import: /import undo ${r.receiptId}`);
  return lines.join("\n");
}

export function formatWorldImportUndo(r: WorldImportUndoResult): string {
  if (!r.chainOk) return `✗ /import undo refused — the import journal failed its integrity check (nothing reversed).`;
  if (r.reversed === 0 && r.failed.length > 0) return `✗ /import undo ${r.receiptId}: ${r.failed.join("; ")}`;
  const tail = r.failed.length > 0 ? ` (${r.failed.length} couldn't be reversed: ${r.failed.join("; ")})` : "";
  return `↩ reversed import ${r.receiptId} — undid ${r.reversed} landed item${plural(r.reversed)}${tail}`;
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { regExpTest } from "../own-fields.js";
