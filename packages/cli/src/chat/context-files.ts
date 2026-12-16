import { realpathSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";

const FILE_MENTION_MAX_LINES = 400;
const DIR_MENTION_MAX_ENTRIES = 60;
const WORKSPACE_MAP_MAX_ENTRIES = 160;
const WORKSPACE_MAP_COLLECT_LIMIT = 240;
const WORKSPACE_MAP_MAX_SYMBOL_FILES = 80;
const WORKSPACE_MAP_MAX_SYMBOLS = 240;
const WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS = 200_000;
export const LOAD_PROMPT_MAX_LINES = 2_000;
export const LOAD_PROMPT_MAX_CHARS = 120_000;

interface ChatContextIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
}

export interface ChatPinnedContext {
  readonly path: string;
  readonly mode: "editable" | "read-only";
  readonly addedAt: string;
}

export interface ChatPinContextResult {
  readonly added: Array<{ path: string; mode: ChatPinnedContext["mode"]; readonly readOnlyFallback?: boolean }>;
  readonly failed: Array<{ path: string; error: string }>;
  readonly total: number;
}

export interface ChatWorkspaceMap {
  readonly protocol: "omega-chat-workspace-map/v0";
  readonly entries: readonly string[];
  readonly symbols: readonly ChatWorkspaceSymbol[];
  readonly impact?: ReturnType<typeof workspaceSymbolImpact>;
  readonly query?: ChatWorkspaceMapQuery;
  readonly omitted: readonly ChatWorkspaceMapOmission[];
  readonly repairLinks: readonly ChatWorkspaceMapRepairLink[];
  readonly generatedAt: string;
  readonly truncated: boolean;
}

export interface ChatWorkspaceMapQuery {
  readonly input: string;
  readonly normalized: string;
  readonly totalEntries: number;
  readonly totalSymbols: number;
  readonly matchedEntries: number;
  readonly matchedSymbols: number;
}

export interface ChatWorkspaceSymbol {
  readonly path: string;
  readonly language: string;
  readonly kind: "class" | "function" | "method" | "type" | "interface" | "const";
  readonly name: string;
  readonly line: number;
  readonly signature: string;
}

export interface ChatWorkspaceMapOmission {
  readonly kind: "entry-limit" | "symbol-file-limit" | "symbol-limit" | "large-file";
  readonly reason: string;
  readonly count: number;
}

export interface ChatWorkspaceMapRepairLink {
  readonly id: string;
  readonly effect: "refresh" | "inspect" | "pin" | "narrow";
  readonly command: string;
  readonly reason: string;
  readonly path?: string;
}

export function isWorkspaceMapAutoContextPath(
  candidate: string,
  options: { readonly rejectWhitespace?: boolean } = {}
): boolean {
  if (candidate.trim().length === 0 || candidate.includes("\0")) {
    return false;
  }
  if (options.rejectWhitespace === true && /\s/u.test(candidate)) {
    return false;
  }
  const segments = candidate.replace(/\\/g, "/").toLowerCase().split("/");
  return !segments.some((segment) => isUnsafeWorkspaceMapAutoContextSegment(segment));
}

function isUnsafeWorkspaceMapAutoContextSegment(segment: string): boolean {
  if (segment.length === 0 || segment === "..") {
    return true;
  }
  if (segment.startsWith(".")) {
    return true;
  }
  if (segment.endsWith(".egg-info") || segment.endsWith(".dist-info")) {
    return true;
  }
  return segment === "node_modules" ||
    segment === "bower_components" ||
    segment === "site-packages" ||
    segment === "dist-packages" ||
    segment === "__pycache__" ||
    segment === "venv" ||
    segment === "env" ||
    segment === "virtualenv" ||
    segment === "dist" ||
    segment === "build" ||
    segment === "coverage" ||
    segment === "target" ||
    segment === "out" ||
    segment === "vendor" ||
    segment === "third_party" ||
    segment === "generated" ||
    segment === "__generated__" ||
    segment === "gen" ||
    segment === "secrets";
}

type LoadedPromptResult =
  | { readonly ok: true; readonly prompt: string; readonly chars: number; readonly lines: number }
  | {
      readonly ok: false;
      readonly error: string;
      readonly reason?: "prompt_too_large";
      readonly chars?: number;
      readonly lines?: number;
      readonly limits?: {
        readonly maxChars: typeof LOAD_PROMPT_MAX_CHARS;
        readonly maxLines: typeof LOAD_PROMPT_MAX_LINES;
      };
    };

export async function handlePinCommand(
  paths: readonly string[],
  mode: ChatPinnedContext["mode"],
  pins: ChatPinnedContext[],
  sandbox: LocalSandbox,
  io: ChatContextIo,
  json: boolean,
  options: { readonly workflow?: ChatWorkflowCockpitSummary } = {}
): Promise<void> {
  const metadata = options.workflow !== undefined ? { workflow: options.workflow } : {};
  const workflow = options.workflow !== undefined
    ? `\n    workflow ${formatWorkflowCockpitSummary(options.workflow)}`
    : "";
  if (paths.length === 0) {
    writeOut(io, json
      ? `${JSON.stringify({ pin: { ok: false, reason: "missing_path", ...metadata } })}\n`
      : `\n  /${mode === "read-only" ? "read-only" : "add"} <path...> — pin files or directories into future turns.${workflow}\n`);
    return;
  }
  const result = await pinContextPaths(paths, mode, pins, sandbox);
  if (json) {
    writeOut(io, `${JSON.stringify({ pin: { ...result, ...metadata } })}\n`);
    return;
  }
  const ok = result.added.map((pin) => `    ✓ ${pin.mode.padEnd(9)} ${pin.path}${pin.readOnlyFallback === true ? " (read-only: /add-dir grants read access only)" : ""}`).join("\n");
  const bad = result.failed.map((item) => `    ⚠ ${item.path}: ${item.error}`).join("\n");
  writeOut(io, `\n  pinned context (${result.total} total):\n${[ok, bad, workflow].filter(Boolean).join("\n")}\n`);
}

function resolveRealPathBestEffort(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isPinnedPathWritable(rel: string, sandbox: LocalSandbox): boolean {
  const describeConfinement = (sandbox as Partial<LocalSandbox>).describeConfinement;
  if (typeof describeConfinement !== "function") {
    return true;
  }
  const confinement = describeConfinement.call(sandbox).fileTools;
  const baseRoot = confinement.writableRoots[0];
  if (baseRoot === undefined) {
    return false;
  }
  const target = resolveRealPathBestEffort(path.resolve(baseRoot, rel));
  return confinement.writableRoots.some((root) => {
    const resolvedRoot = resolveRealPathBestEffort(root);
    return target === resolvedRoot || target.startsWith(`${resolvedRoot}${path.sep}`);
  });
}

export async function pinContextPaths(
  paths: readonly string[],
  mode: ChatPinnedContext["mode"],
  pins: ChatPinnedContext[],
  sandbox: LocalSandbox
): Promise<ChatPinContextResult> {
  const added: Array<{ path: string; mode: ChatPinnedContext["mode"]; readonly readOnlyFallback?: boolean }> = [];
  const failed: Array<{ path: string; error: string }> = [];
  for (const rel of paths) {
    try {
      await validateContextPath(rel, sandbox);
      const downgraded = mode === "editable" && !isPinnedPathWritable(rel, sandbox);
      const effectiveMode: ChatPinnedContext["mode"] = downgraded ? "read-only" : mode;
      const existingIndex = pins.findIndex((pin) => pin.path === rel);
      const pin: ChatPinnedContext = { path: rel, mode: effectiveMode, addedAt: new Date().toISOString() };
      if (existingIndex >= 0) {
        pins.splice(existingIndex, 1, pin);
      } else {
        pins.push(pin);
      }
      added.push({ path: rel, mode: effectiveMode, ...(downgraded ? { readOnlyFallback: true } : {}) });
    } catch (error) {
      failed.push({ path: rel, error: (error instanceof Error ? error.message : String(error)).slice(0, 120) });
    }
  }
  return { added, failed, total: pins.length };
}

export function handleDropPinnedContext(
  target: string,
  pins: ChatPinnedContext[],
  json: boolean,
  options: { readonly workflow?: ChatWorkflowCockpitSummary } = {}
): string {
  const metadata = options.workflow !== undefined ? { workflow: options.workflow } : {};
  const workflow = options.workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`
    : "";
  const trimmed = target.trim();
  if (trimmed.length === 0) {
    return json
      ? `${JSON.stringify({ drop: { ok: false, reason: "missing_target", ...metadata } })}\n`
      : `\n  /drop <path|all> — remove pinned context.${workflow}\n`;
  }
  if (trimmed === "all") {
    const removed = pins.length;
    pins.length = 0;
    return json
      ? `${JSON.stringify({ drop: { removed, remaining: 0, ...metadata } })}\n`
      : `\n  Dropped all pinned context (${removed} item${removed === 1 ? "" : "s"}).${workflow}\n`;
  }
  const before = pins.length;
  for (let index = pins.length - 1; index >= 0; index -= 1) {
    if (pins[index]?.path === trimmed) {
      pins.splice(index, 1);
    }
  }
  const removed = before - pins.length;
  return json
    ? `${JSON.stringify({ drop: { path: trimmed, removed, remaining: pins.length, ...metadata } })}\n`
    : removed > 0
      ? `\n  Dropped ${trimmed} from pinned context. ${pins.length} item(s) remain.${workflow}\n`
      : `\n  ${trimmed} was not pinned.${workflow}\n`;
}

export async function applyPinnedContext(
  input: string,
  pins: readonly ChatPinnedContext[],
  sandbox: LocalSandbox
): Promise<{ readonly input: string; readonly notices: readonly string[] }> {
  if (pins.length === 0) {
    return { input, notices: [] };
  }
  const blocks: string[] = [];
  const notices: string[] = [];
  for (const pin of pins) {
    try {
      blocks.push(await renderPinnedContextBlock(pin, sandbox));
    } catch (error) {
      blocks.push(`<pinned-error path="${pin.path}" mode="${pin.mode}">${(error instanceof Error ? error.message : String(error)).slice(0, 160)}</pinned-error>`);
    }
  }
  notices.push(`  ↳ pinned context: ${pins.length} item${pins.length === 1 ? "" : "s"}`);
  return {
    input: `${input}\n\nPinned context:\n${blocks.join("\n\n")}`,
    notices
  };
}

export async function handleListCommand(
  rel: string,
  sandbox: LocalSandbox,
  io: ChatContextIo,
  json: boolean
): Promise<void> {
  try {
    const entries = await sandbox.listFiles(rel);
    if (json) {
      writeOut(io, `${JSON.stringify({ ls: { path: rel, entries } })}\n`);
      return;
    }
    const shown = entries.slice(0, 80);
    const more = entries.length > shown.length ? `\n    … ${entries.length - shown.length} more` : "";
    writeOut(io, `\n  ${rel} (${entries.length} ${entries.length === 1 ? "entry" : "entries"}):\n    ${shown.join("\n    ")}${more}\n`);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 120);
    writeOut(io, json
      ? `${JSON.stringify({ ls: { path: rel, error: detail } })}\n`
      : `\n  ⚠ could not list ${rel}: ${detail}\n`);
  }
}

export async function buildWorkspaceMap(
  sandbox: LocalSandbox,
  queryInput?: string
): Promise<ChatWorkspaceMap> {
  const entries = await collectWorkspaceMapEntries(sandbox, ".", 0, []);
  const filtered = entries.slice(0, WORKSPACE_MAP_MAX_ENTRIES);
  const sources = new Map<string, string>();
  const { symbols, omitted } = await collectWorkspaceSymbols(sandbox, filtered, queryInput?.trim() ? sources : undefined);
  const query = normalizeWorkspaceMapQuery(queryInput);
  const matchedEntries = query !== undefined
    ? rankWorkspaceMapEntries(filtered, query).slice(0, WORKSPACE_MAP_MAX_ENTRIES)
    : filtered;
  const matchedSymbols = query !== undefined
    ? rankWorkspaceMapSymbols(symbols, query).slice(0, WORKSPACE_MAP_MAX_SYMBOLS)
    : symbols;
  const entryOmitted = entries.length > filtered.length
    ? [{
        kind: "entry-limit" as const,
        reason: "workspace map entry list capped; use /ls <dir> for details",
        count: entries.length - filtered.length
      }]
    : [];
  const allOmitted = [...entryOmitted, ...omitted];
  return {
    protocol: "omega-chat-workspace-map/v0",
    entries: matchedEntries,
    symbols: matchedSymbols,
    ...(query !== undefined ? { impact: workspaceSymbolImpact(symbols, sources, query.input) } : {}),
    ...(query !== undefined
      ? {
          query: {
            input: query.input,
            normalized: query.normalized,
            totalEntries: filtered.length,
            totalSymbols: symbols.length,
            matchedEntries: matchedEntries.length,
            matchedSymbols: matchedSymbols.length
          }
        }
      : {}),
    omitted: allOmitted,
    repairLinks: workspaceMapRepairLinks(matchedEntries, matchedSymbols, allOmitted, query?.input),
    generatedAt: new Date().toISOString(),
    truncated: entries.length > filtered.length
  };
}

export function formatWorkspaceMap(
  map: ChatWorkspaceMap,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (json) {
    return `${JSON.stringify({ map: { ...map, ...(workflow !== undefined ? { workflow } : {}) } })}\n`;
  }
  const rows = map.entries.slice(0, 80).map((entry) => `    ${entry}`).join("\n");
  const more = map.entries.length > 80 ? `\n    … ${map.entries.length - 80} more` : "";
  const symbolRows = map.symbols.slice(0, 32).map((symbol) => `    ${symbol.path}:${symbol.line}  ${symbol.kind} ${symbol.name}`).join("\n");
  const symbolMore = map.symbols.length > 32 ? `\n    … ${map.symbols.length - 32} more symbols` : "";
  const truncated = map.truncated ? "\n    (workspace map capped; use /ls <dir> for details)" : "";
  const query = map.query !== undefined
    ? `\n  query: ${map.query.input} (${map.query.matchedEntries}/${map.query.totalEntries} entries · ${map.query.matchedSymbols}/${map.query.totalSymbols} symbols matched)`
    : "";
  const omitted = map.omitted.length > 0
    ? `\n    (${map.omitted.map((item) => `${item.count} ${item.kind}`).join(", ")} omitted)`
    : "";
  const repairs = map.repairLinks.slice(0, 5).map((link) => `    ${link.command.padEnd(24)} ${link.reason}`).join("\n");
  const workflowLine = workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(workflow)}`
    : "";
  return `\n  workspace map (${map.entries.length} entries · ${map.symbols.length} symbols · ${map.generatedAt.slice(0, 10)}):${query}${workflowLine}\n${rows}${more}${truncated}${symbolRows.length > 0 ? `\n  symbols:\n${symbolRows}${symbolMore}` : ""}${omitted}${repairs.length > 0 ? `\n  repair links:\n${repairs}` : ""}\n`;
}

export async function loadPromptFromFile(rel: string, sandbox: LocalSandbox): Promise<LoadedPromptResult> {
  if (rel.length === 0) {
    return { ok: false, error: "/load <path> — load a workspace file as the next prompt." };
  }
  try {
    const raw = await sandbox.readFile(rel);
    const lines = countTextLines(raw);
    if (raw.length > LOAD_PROMPT_MAX_CHARS || lines > LOAD_PROMPT_MAX_LINES) {
      return {
        ok: false,
        reason: "prompt_too_large",
        error: `file exceeds prompt load limit: ${raw.length} chars / ${lines} lines (max ${LOAD_PROMPT_MAX_CHARS} chars / ${LOAD_PROMPT_MAX_LINES} lines)`,
        chars: raw.length,
        lines,
        limits: {
          maxChars: LOAD_PROMPT_MAX_CHARS,
          maxLines: LOAD_PROMPT_MAX_LINES
        }
      };
    }
    return { ok: true, prompt: raw, chars: raw.length, lines };
  } catch (error) {
    return { ok: false, error: `could not load ${rel}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}` };
  }
}

export async function handleSaveLatestAssistant(
  rel: string,
  latestAssistantMessage: string,
  sandbox: LocalSandbox,
  io: ChatContextIo,
  json: boolean,
  options: {
    readonly workflow?: ChatWorkflowCockpitSummary;
    readonly force?: boolean;
    readonly recordUndo?: (delta: { readonly path: string; readonly before: string | null; readonly after: string }) => void;
  } = {}
): Promise<void> {
  const metadata = options.workflow !== undefined ? { workflow: options.workflow } : {};
  const workflow = options.workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`
    : "";
  if (rel.length === 0) {
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, reason: "missing_path", ...metadata } })}\n`
      : `\n  /save <path> [--force] — save the latest assistant reply inside the workspace.${workflow}\n`);
    return;
  }
  if (latestAssistantMessage.length === 0) {
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, reason: "no_assistant_reply", ...metadata } })}\n`
      : `\n  Nothing to save yet (no completed assistant reply).${workflow}\n`);
    return;
  }
  let previousContent: string | undefined;
  try {
    previousContent = await sandbox.readFile(rel);
  } catch {
    previousContent = undefined;
  }
  if (previousContent !== undefined && options.force !== true) {
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, path: rel, reason: "file_exists", error: `${rel} already exists; pass --force to overwrite.`, ...metadata } })}\n`
      : `\n  Refused to overwrite existing file ${rel}. Pass \`/save ${rel} --force\` to replace it.${workflow}\n`);
    return;
  }
  try {
    await sandbox.writeFile(rel, latestAssistantMessage);
    if (previousContent !== undefined) {
      options.recordUndo?.({ path: rel, before: previousContent, after: latestAssistantMessage });
    }
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: true, path: rel, chars: latestAssistantMessage.length, ...(previousContent !== undefined ? { replaced: true, undoAvailable: options.recordUndo !== undefined } : {}), ...metadata } })}\n`
      : `\n  Saved latest assistant reply to ${rel} (${latestAssistantMessage.length} chars).${previousContent !== undefined && options.recordUndo !== undefined ? " Run /undo to restore the previous file." : ""}${workflow}\n`);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 160);
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, path: rel, error: detail, ...metadata } })}\n`
      : `\n  ⚠ could not save ${rel}: ${detail}${workflow}\n`);
  }
}

async function validateContextPath(rel: string, sandbox: LocalSandbox): Promise<void> {
  try {
    await sandbox.readFile(rel);
    return;
  } catch (error) {
    if (!isDirectoryError(error)) {
      throw error;
    }
  }
  await sandbox.listFiles(rel);
}

async function renderPinnedContextBlock(pin: ChatPinnedContext, sandbox: LocalSandbox): Promise<string> {
  try {
    const raw = await sandbox.readFile(pin.path);
    const lines = raw.split("\n");
    const truncated = lines.length > FILE_MENTION_MAX_LINES;
    const shown = truncated ? lines.slice(0, FILE_MENTION_MAX_LINES).join("\n") : raw;
    return `<pinned-file path="${pin.path}" mode="${pin.mode}"${truncated ? ` truncated="first-${FILE_MENTION_MAX_LINES}-lines"` : ""}>\n${shown}\n</pinned-file>`;
  } catch (error) {
    if (!isDirectoryError(error)) {
      throw error;
    }
  }
  const entries = await sandbox.listFiles(pin.path);
  const shown = entries.slice(0, DIR_MENTION_MAX_ENTRIES);
  const more = entries.length > DIR_MENTION_MAX_ENTRIES ? `\n… (${entries.length - DIR_MENTION_MAX_ENTRIES} more)` : "";
  return `<pinned-dir path="${pin.path}" mode="${pin.mode}">\n${shown.join("\n")}${more}\n</pinned-dir>`;
}

async function collectWorkspaceMapEntries(
  sandbox: LocalSandbox,
  dir: string,
  depth: number,
  out: string[]
): Promise<string[]> {
  if (depth > 4 || out.length >= WORKSPACE_MAP_COLLECT_LIMIT) {
    return out;
  }
  let entries: string[];
  try {
    entries = await sandbox.listFiles(dir);
  } catch {
    return out;
  }
  for (const entry of entries.sort()) {
    const rel = dir === "." ? entry : `${dir}/${entry}`;
    if (!isWorkspaceMapAutoContextPath(rel)) {
      continue;
    }
    out.push(rel);
    if (out.length >= WORKSPACE_MAP_COLLECT_LIMIT) {
      break;
    }
    try {
      await sandbox.listFiles(rel);
      await collectWorkspaceMapEntries(sandbox, rel, depth + 1, out);
    } catch {
      // File, not directory (or inaccessible); already recorded.
    }
  }
  return out;
}

async function collectWorkspaceSymbols(
  sandbox: LocalSandbox,
  entries: readonly string[],
  sources?: Map<string, string>
): Promise<{ readonly symbols: readonly ChatWorkspaceSymbol[]; readonly omitted: readonly ChatWorkspaceMapOmission[] }> {
  const symbols: ChatWorkspaceSymbol[] = [];
  const omitted: ChatWorkspaceMapOmission[] = [];
  let symbolFiles = 0;
  let symbolFileLimitOmitted = 0;
  for (const entry of entries) {
    const language = languageForPath(entry);
    if (language === undefined) {
      continue;
    }
    if (symbolFiles >= WORKSPACE_MAP_MAX_SYMBOL_FILES) {
      symbolFileLimitOmitted += 1;
      continue;
    }
    let raw: string;
    try {
      raw = await sandbox.readFile(entry);
    } catch {
      continue;
    }
    symbolFiles += 1;
    if (raw.length > WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS) {
      omitted.push({
        kind: "large-file",
        reason: "file skipped for symbol extraction because it exceeds the map symbol byte budget",
        count: 1
      });
      continue;
    }
    sources?.set(entry, raw);
    for (const symbol of extractWorkspaceSymbols(entry, language, raw)) {
      if (symbols.length >= WORKSPACE_MAP_MAX_SYMBOLS) {
        omitted.push({
          kind: "symbol-limit",
          reason: "workspace symbol list capped; narrow with /ls and @file line ranges",
          count: 1
        });
        return { symbols, omitted: appendSymbolFileLimitOmission(omitted, symbolFileLimitOmitted) };
      }
      symbols.push(symbol);
    }
  }
  return { symbols, omitted: appendSymbolFileLimitOmission(omitted, symbolFileLimitOmitted) };
}

function workspaceSymbolImpact(
  symbols: readonly ChatWorkspaceSymbol[],
  sources: ReadonlyMap<string, string>,
  target: string
) {
  const definitions = symbols.filter((symbol) => symbol.name === target);
  const paths = new Set(definitions.map((symbol) => symbol.path));
  const references: Array<{ path: string; line: number; column: number; name: string; candidates: readonly ChatWorkspaceSymbol[]; ambiguous: boolean }> = [];
  scan: for (const [path, raw] of sources) {
    if (definitions.length === 0) break;
    const lines = raw.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      for (const match of (lines[index] ?? "").matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
        const name = match[1]!;
        if (name !== target && !paths.has(path)) continue;
        const candidates = symbols.filter((symbol) => symbol.name === name);
        if (candidates.length === 0 || candidates.some((symbol) => symbol.path === path && symbol.line === index + 1)) continue;
        references.push({ path, line: index + 1, column: (match.index ?? 0) + 1, name, candidates, ambiguous: candidates.length > 1 });
        if (references.length >= 64) break scan;
      }
    }
  }
  const incoming = references.filter((reference) => reference.name === target);
  return {
    resolution: "lexical-unresolved" as const, scope: "target-file-not-function-body" as const, coverage: "bounded-inventory-only" as const,
    definitions, incoming, outgoing: references.filter((reference) => paths.has(reference.path)),
    tests: incoming.filter((reference) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/.test(reference.path)),
    referenceLimitReached: references.length >= 64
  };
}

function appendSymbolFileLimitOmission(
  omitted: ChatWorkspaceMapOmission[],
  count: number
): readonly ChatWorkspaceMapOmission[] {
  if (count === 0) {
    return omitted;
  }
  return [
    ...omitted,
    {
      kind: "symbol-file-limit",
      reason: "symbol extraction file count capped for responsiveness",
      count
    }
  ];
}

function normalizeWorkspaceMapQuery(input: string | undefined): { readonly input: string; readonly normalized: string } | undefined {
  const trimmed = input?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return { input: trimmed, normalized: normalizeMapSearchText(trimmed) };
}

function rankWorkspaceMapEntries(
  entries: readonly string[],
  query: { readonly normalized: string }
): readonly string[] {
  return entries
    .map((entry) => ({ entry, score: scoreMapEntry(entry, query.normalized) }))
    .filter((item): item is { readonly entry: string; readonly score: number } => item.score !== undefined)
    .sort((left, right) => left.score - right.score || left.entry.localeCompare(right.entry))
    .map((item) => item.entry);
}

function rankWorkspaceMapSymbols(
  symbols: readonly ChatWorkspaceSymbol[],
  query: { readonly normalized: string }
): readonly ChatWorkspaceSymbol[] {
  return symbols
    .map((symbol) => ({ symbol, score: scoreMapSymbol(symbol, query.normalized) }))
    .filter((item): item is { readonly symbol: ChatWorkspaceSymbol; readonly score: number } => item.score !== undefined)
    .sort((left, right) => left.score - right.score || left.symbol.path.localeCompare(right.symbol.path) || left.symbol.line - right.symbol.line)
    .map((item) => item.symbol);
}

function scoreMapEntry(entry: string, query: string): number | undefined {
  const normalized = normalizeMapSearchText(entry);
  const basename = normalizeMapSearchText(entry.split("/").at(-1) ?? entry);
  if (normalized === query || basename === query) return 0;
  if (basename.startsWith(query)) return 1;
  if (normalized.startsWith(query)) return 2;
  const basenameIndex = basename.indexOf(query);
  if (basenameIndex >= 0) return 10 + basenameIndex;
  const pathIndex = normalized.indexOf(query);
  return pathIndex >= 0 ? 40 + pathIndex : undefined;
}

function scoreMapSymbol(symbol: ChatWorkspaceSymbol, query: string): number | undefined {
  const name = normalizeMapSearchText(symbol.name);
  const signature = normalizeMapSearchText(symbol.signature);
  const path = normalizeMapSearchText(symbol.path);
  const kind = normalizeMapSearchText(symbol.kind);
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  const nameIndex = name.indexOf(query);
  if (nameIndex >= 0) return 8 + nameIndex;
  const signatureIndex = signature.indexOf(query);
  if (signatureIndex >= 0) return 24 + signatureIndex;
  const pathIndex = path.indexOf(query);
  if (pathIndex >= 0) return 48 + pathIndex;
  return kind.includes(query) ? 90 : undefined;
}

function normalizeMapSearchText(value: string): string {
  return value.toLowerCase().replace(/[_\-\s]+/g, "");
}

function workspaceMapRepairLinks(
  entries: readonly string[],
  symbols: readonly ChatWorkspaceSymbol[],
  omitted: readonly ChatWorkspaceMapOmission[],
  query?: string
): readonly ChatWorkspaceMapRepairLink[] {
  const links: ChatWorkspaceMapRepairLink[] = [
    {
      id: "map:refresh",
      effect: "refresh",
      command: query === undefined ? "/map-refresh --json" : `/map-refresh --query ${query} --json`,
      reason: query === undefined
        ? "rebuild the file/symbol map after edits or branch changes"
        : "rebuild this focused file/symbol query after edits or branch changes"
    },
    {
      id: "map:inspect-dir",
      effect: "inspect",
      command: "/ls <dir>",
      reason: "inspect a subdirectory before adding it to context"
    }
  ];
  if (entries.length > 0) {
    links.push(
      {
        id: "map:pin-editable",
        effect: "pin",
        command: "/add <path>",
        reason: "pin a relevant file or directory into future turns"
      },
      {
        id: "map:pin-readonly",
        effect: "pin",
        command: "/read-only <path>",
        reason: "pin reference-only context without making it an edit target"
      }
    );
  }
  const firstSymbol = symbols[0];
  if (firstSymbol !== undefined) {
    links.push({
      id: "map:narrow-symbol",
      effect: "narrow",
      command: `@${firstSymbol.path}:${firstSymbol.line}-${firstSymbol.line + 40}`,
      reason: "include a focused symbol-range mention instead of a whole file",
      path: firstSymbol.path
    });
  }
  if (omitted.length > 0) {
    links.push({
      id: "map:repair-omissions",
      effect: "narrow",
      command: "/ls <dir>",
      reason: "map was capped; narrow with a directory listing or focused @file line range"
    });
  }
  return links;
}

function languageForPath(path: string): string | undefined {
  if (/\.(tsx?|jsx?|mts|cts)$/.test(path)) return "typescript";
  if (/\.py$/.test(path)) return "python";
  if (/\.go$/.test(path)) return "go";
  if (/\.rs$/.test(path)) return "rust";
  return undefined;
}

function extractWorkspaceSymbols(path: string, language: string, raw: string): ChatWorkspaceSymbol[] {
  const symbols: ChatWorkspaceSymbol[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("#")) {
      continue;
    }
    const symbol = symbolFromLine(path, language, trimmed, index + 1);
    if (symbol !== undefined) {
      symbols.push(symbol);
    }
  }
  return symbols;
}

function symbolFromLine(path: string, language: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  switch (language) {
    case "typescript":
      return tsSymbolFromLine(path, line, lineNumber);
    case "python":
      return pythonSymbolFromLine(path, line, lineNumber);
    case "go":
      return goSymbolFromLine(path, line, lineNumber);
    case "rust":
      return rustSymbolFromLine(path, line, lineNumber);
    default:
      return undefined;
  }
}

function tsSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const cleaned = line.replace(/^export\s+default\s+/, "export ");
  const classMatch = /^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(cleaned);
  if (classMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "class", classMatch[1], lineNumber, line);
  const interfaceMatch = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(cleaned);
  if (interfaceMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "interface", interfaceMatch[1], lineNumber, line);
  const typeMatch = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\b/.exec(cleaned);
  if (typeMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "type", typeMatch[1], lineNumber, line);
  const functionMatch = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(cleaned);
  if (functionMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "function", functionMatch[1], lineNumber, line);
  const constFunctionMatch = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(cleaned);
  if (constFunctionMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "function", constFunctionMatch[1], lineNumber, line);
  const constMatch = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\b/.exec(cleaned);
  if (constMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "const", constMatch[1], lineNumber, line);
  return undefined;
}

function pythonSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(line);
  if (classMatch?.[1] !== undefined) return workspaceSymbol(path, "python", "class", classMatch[1], lineNumber, line);
  const functionMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
  if (functionMatch?.[1] !== undefined) return workspaceSymbol(path, "python", "function", functionMatch[1], lineNumber, line);
  return undefined;
}

function goSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const functionMatch = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(line);
  if (functionMatch?.[1] !== undefined) {
    return workspaceSymbol(path, "go", line.includes(")") && line.indexOf(")") < line.indexOf(functionMatch[1]) ? "method" : "function", functionMatch[1], lineNumber, line);
  }
  const typeMatch = /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/.exec(line);
  if (typeMatch?.[1] !== undefined) return workspaceSymbol(path, "go", "type", typeMatch[1], lineNumber, line);
  return undefined;
}

function rustSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const functionMatch = /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
  if (functionMatch?.[1] !== undefined) return workspaceSymbol(path, "rust", "function", functionMatch[1], lineNumber, line);
  const typeMatch = /^(?:pub\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_]\w*)/.exec(line);
  if (typeMatch?.[1] !== undefined) return workspaceSymbol(path, "rust", "type", typeMatch[1], lineNumber, line);
  return undefined;
}

function workspaceSymbol(
  path: string,
  language: string,
  kind: ChatWorkspaceSymbol["kind"],
  name: string,
  line: number,
  signature: string
): ChatWorkspaceSymbol {
  return {
    path,
    language,
    kind,
    name,
    line,
    signature: truncateOneLine(signature, 160)
  };
}

function truncateOneLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, Math.max(0, max - 1))}…` : one;
}

function isDirectoryError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("directory");
}

function countTextLines(value: string): number {
  if (value.length === 0) {
    return 0;
  }
  return value.split("\n").length;
}

function writeOut(io: ChatContextIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}
