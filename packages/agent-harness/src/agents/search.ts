import { randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { defineTool, type JsonValue, type ToolDefinition, type Sandbox } from "@omega/core";
import { protectedWorkspacePath } from "./workspace.js";
import { compileSafeSearchRegex, MAX_SEARCH_REGEX_LINE_LENGTH } from "./search-regex.js";

/** Literal search over the sandbox file API, not core's shell-backed grep/find tools. */
export function workspaceSearchTool(options: WorkspaceRetrievalOptions = {}): ToolDefinition {
  if (options.enabled === true) return retrievalTool(false, options);
  return defineTool({
    name: "workspace_search", description: "Search UTF-8 workspace text without shell. Bounded traversal; truncated/skipped means not exhaustive.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", minLength: 1, maxLength: 500 }, path: { type: "string" },
      maxResults: { type: "integer", minimum: 1, maximum: 100 }
    }, required: ["query"], additionalProperties: false },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" } },
    async execute(input, context): Promise<JsonValue> {
      const query = input.query;
      if (typeof query !== "string" || !query) throw new Error("query must be non-empty");
      const sandbox = context.sandbox;
      if (!sandbox.listEntriesBounded || !sandbox.readFileBytes) throw new Error("Bounded file operations unavailable");
      const root = typeof input.path === "string" && input.path ? input.path : ".";
      const maxResults = typeof input.maxResults === "number" ? input.maxResults : 25;
      const results: Array<{ path: string; line: number; text: string }> = [];
      const pending = [{ path: root, depth: 0 }];
      const deadline = Date.now() + 5000;
      let files = 0, entries = 0, bytesRead = 0, chars = 0, skipped = 0, truncated = false;
      outer: while (pending.length) {
        context.signal?.throwIfAborted();
        if (Date.now() >= deadline || entries >= 1000 || files >= 100 || bytesRead >= 2_000_000) { truncated = true; break; }
        const dir = pending.shift()!;
        const listing = await sandbox.listEntriesBounded(dir.path, { maxEntries: 1000 - entries, maxFileMetadataEntries: 0, deadlineAtMs: deadline });
        truncated ||= listing.truncated || !listing.complete;
        for (const entry of listing.entries) {
          context.signal?.throwIfAborted();
          if (++entries > 1000 || files >= 100 || bytesRead >= 2_000_000 || Date.now() >= deadline) { truncated = true; break outer; }
          const child = dir.path === "." ? entry.name : `${dir.path}/${entry.name}`;
          if (entry.kind === "directory") {
            if (dir.depth < 8) pending.push({ path: child, depth: dir.depth + 1 });
            else truncated = true;
          } else if (entry.kind === "file") {
            files++;
            // A path-policy/I/O refusal is not a successful no-match search. Propagate it;
            // only content-shape exclusions (large/binary/non-UTF-8) count as skipped.
            const bytes = await sandbox.readFileBytes(child, 20_001);
            bytesRead += bytes.length;
            if (bytes.length > 20_000 || bytes.includes(0)) { skipped++; continue; }
            let text: string;
            try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
            catch { context.signal?.throwIfAborted(); skipped++; continue; }
            for (const [index, line] of text.split(/\r?\n/).entries()) {
              const span = literalSpan(line, query, true);
              if (!span) continue;
              const excerpt = previewLine(line, span, 12_000 - chars);
              chars += excerpt.text.length;
              results.push({ path: child, line: index + 1, ...excerpt });
              if (results.length >= maxResults || chars >= 12_000) { truncated = true; break outer; }
            }
          }
        }
      }
      return { query, results, truncated, skipped, filesScanned: files, entriesVisited: entries };
    }
  });
}

/** Host-only opt-in. No environment variable or model input can enable retrieval v2. */
export interface WorkspaceRetrievalOptions {
  readonly enabled?: boolean;
  readonly caps?: Partial<WorkspaceRetrievalCaps>;
}
/** Limits a host may set on retrieval v2: each an integer from 1 to its default, with totalBytes above perFileBytes. */
export interface WorkspaceRetrievalCaps {
  readonly files: number; readonly perFileBytes: number; readonly totalBytes: number;
  readonly deadlineMs: number; readonly depth: number; readonly entries: number;
}
export const WORKSPACE_RETRIEVAL_V2_CAPS: WorkspaceRetrievalCaps = Object.freeze({
  files: 5000, perFileBytes: 1_000_000, totalBytes: 50_000_000, deadlineMs: 10_000, depth: 32, entries: 20_000
});
export function workspaceRetrievalCaps(options: WorkspaceRetrievalOptions): WorkspaceRetrievalCaps {
  const caps = { ...WORKSPACE_RETRIEVAL_V2_CAPS, ...options.caps };
  for (const key of Object.keys(WORKSPACE_RETRIEVAL_V2_CAPS) as Array<keyof WorkspaceRetrievalCaps>) {
    if (!Number.isSafeInteger(caps[key]) || caps[key] < 1 || caps[key] > WORKSPACE_RETRIEVAL_V2_CAPS[key]) {
      throw new Error(`retrieval cap ${key} must be an integer in 1..${WORKSPACE_RETRIEVAL_V2_CAPS[key]}`);
    }
  }
  if (caps.totalBytes <= caps.perFileBytes) throw new Error("retrieval totalBytes must exceed perFileBytes for bounded lookahead");
  return Object.freeze(caps);
}

/** Glob grammar is deliberately small: '*', '?', and whole-segment '**'; no shell or regex evaluation. */
function matchesGlob(pattern: string, input: string): boolean {
  const parts = pattern.split("/"), names = input.split("/");
  const segment = (p: string, s: string) => {
    let i = 0, j = 0, star = -1, mark = 0;
    while (j < s.length) {
      if (p[i] === "?" || p[i] === s[j]) { i++; j++; }
      else if (p[i] === "*") { star = i++; mark = j; }
      else if (star >= 0) { i = star + 1; j = ++mark; }
      else return false;
    }
    while (p[i] === "*") i++;
    return i === p.length;
  };
  const cache = new Map<string, boolean>();
  const match = (i: number, j: number): boolean => {
    const key = `${i}:${j}`, saved = cache.get(key);
    if (saved !== undefined) return saved;
    const value = i === parts.length ? j === names.length : parts[i] === "**"
      ? match(i + 1, j) || j < names.length && match(i, j + 1)
      : j < names.length && segment(parts[i]!, names[j]!) && match(i + 1, j + 1);
    cache.set(key, value); return value;
  };
  return match(0, 0);
}

function literalSpan(line: string, query: string, caseSensitive: boolean) {
  const start = (caseSensitive ? line : line.toLowerCase()).indexOf(query), end = start + query.length;
  if (start < 0) return undefined;
  if (caseSensitive) return { start, end };
  // Search whole-line casing (Final_Sigma); individual casing supplies WIDTHS only.
  let source = 0, folded = 0, matchStart = start;
  for (const ch of line) {
    const width = ch.toLowerCase().length, next = folded + width;
    if (folded <= start && start < next) matchStart = source + (ch.length === width ? start - folded : 0);
    if (folded < end && end <= next) return { start: matchStart, end: source + (ch.length === width ? end - folded : ch.length) };
    source += ch.length; folded = next;
  }
  return undefined;
}
function previewLine(line: string, match: { start: number; end: number }, remaining: number) {
  const budget = Math.min(500, remaining);
  if (line.length <= budget) return { text: line };
  const splitsPair = (at: number) => at > 0 && at < line.length
    && line.charCodeAt(at - 1) >= 0xd800 && line.charCodeAt(at - 1) <= 0xdbff
    && line.charCodeAt(at) >= 0xdc00 && line.charCodeAt(at) <= 0xdfff;
  // Enclose a half-surrogate witness for display without changing its coordinates.
  const displayStart = match.start - Number(splitsPair(match.start));
  let offset = Math.min(displayStart, Math.max(0, line.length - budget));
  if (splitsPair(offset)) offset++;
  let end = Math.min(line.length, offset + budget);
  if (splitsPair(end)) end--;
  return { text: line.slice(offset, end), preview: { offset, end, matchStart: match.start, matchEnd: match.end,
    clippedBefore: offset > 0, clippedAfter: end < line.length,
    matchClipped: offset > match.start || end < match.end, unit: "utf16" as const } };
}

type Hit = { line: number; context?: string[] } & ReturnType<typeof previewLine>;
type MatchPage = { hits: Hit[]; nextLine: number; done: boolean; chars: number; incomplete: boolean; stopReason?: "deadline" };
function matcher(query: string, mode: string, caseSensitive: boolean, deadline: number, signal: AbortSignal | undefined) {
  // Validate before any workspace I/O, including an empty directory.
  const pattern = mode === "regex" ? compileSafeSearchRegex(query, caseSensitive) : undefined;
  const literal = caseSensitive ? query : query.toLowerCase();
  return {
    async scan(text: string, fromLine: number, limit: number, chars: number, contextLines: number): Promise<MatchPage> {
      const lines = text.split(/\r?\n/), hits: Hit[] = [];
      let used = 0, i = fromLine, incomplete = false, stopReason: "deadline" | undefined;
      for (; i < lines.length; i++) {
        // Let timer/I/O cancellation reach the signal even within one large file.
        if ((i - fromLine) % 32 === 0) await yieldToEventLoop();
        signal?.throwIfAborted();
        if (Date.now() >= deadline) { stopReason = "deadline"; break; }
        const line = lines[i]!;
        if (pattern && line.length > MAX_SEARCH_REGEX_LINE_LENGTH) { incomplete = true; continue; }
        const span = pattern ? pattern.span(line) : literalSpan(line, literal, caseSensitive);
        if (!span) continue;
        if (hits.length >= limit || used >= chars) break;
        const excerpt = previewLine(line, span, chars - used); used += excerpt.text.length;
        const hit: Hit = { line: i + 1, ...excerpt };
        if (contextLines) {
          hit.context = lines.slice(Math.max(0, i - contextLines), i + contextLines + 1).map((value) => {
            const out = value.slice(0, Math.min(500, chars - used)); used += out.length; return out;
          });
        }
        hits.push(hit);
      }
      return { hits, nextLine: i, done: i === lines.length, chars: used, incomplete, ...(stopReason ? { stopReason } : {}) };
    }
  };
}

type Pending = { path: string; depth: number; kind: "file" | "directory"; line?: number };
type SkipReasons = { binary: number; nonUtf8: number; tooLarge: number; protected: number };
const emptySkipReasons = (): SkipReasons => ({ binary: 0, nonUtf8: 0, tooLarge: 0, protected: 0 });
const retrievalScopes = new WeakMap<Sandbox, object>();
/** Share cursors across per-call sandboxes only within a host-owned run scope. */
export function bindRetrievalScope(sandbox: Sandbox, key: object): void { retrievalScopes.set(sandbox, key); }
type Continuation = { pending: Pending[]; incomplete: boolean; skippedReasons: SkipReasons; fingerprint: string; scope: object; expires: number };
/** Available only to hosts opting in; registration and public facade forwarding are separate seams. */
export function workspaceGlobTool(options: WorkspaceRetrievalOptions = {}): ToolDefinition {
  if (options.enabled !== true) throw new Error("workspace_glob is disabled");
  return retrievalTool(true, options);
}
function retrievalTool(globOnly: boolean, options: WorkspaceRetrievalOptions): ToolDefinition {
  const caps = workspaceRetrievalCaps(options), cursors = new Map<string, Continuation>();
  return defineTool({
    name: globOnly ? "workspace_glob" : "workspace_search",
    description: globOnly ? "Bounded workspace paths matching *, ? and **. No shell. Partial means not exhaustive."
      : "Bounded UTF-8 search v2. Literal by default; regex accepts only the safe subset (one unbounded repetition, no quantified groups/backreferences/lookarounds, finite bounds <=32). Regex lines over 4096 characters are skipped. Partial means not exhaustive.",
    inputSchema: { type: "object", properties: {
      ...(globOnly ? { pattern: { type: "string", minLength: 1, maxLength: 500 } } : {
        query: { type: "string", minLength: 1, maxLength: 500 }, mode: { type: "string", enum: ["literal", "regex"] },
        glob: { type: "string", minLength: 1, maxLength: 500 }, caseSensitive: { type: "boolean" }, contextLines: { type: "integer", minimum: 0, maximum: 3 }
      }), path: { type: "string", maxLength: 4096 }, cursor: { type: "string", maxLength: 100 },
      maxResults: { type: "integer", minimum: 1, maximum: globOnly ? 1000 : 200 }
    }, required: [globOnly ? "pattern" : "query"], additionalProperties: false },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" }, metadata: { executionOrder: "serial" } },
    async execute(input, context): Promise<JsonValue> {
      context.signal?.throwIfAborted();
      const sandbox = context.sandbox;
      const scope = retrievalScopes.get(sandbox) ?? sandbox;
      if (!sandbox.listEntriesBounded || !sandbox.readFileBytes || !sandbox.realPath) throw new Error("Bounded workspace operations unavailable");
      const query = globOnly ? "" : input.query, pattern = globOnly ? input.pattern : input.glob;
      if (typeof query !== "string" || !globOnly && !query || query.length > 500) throw new Error("query must be 1..500 characters");
      if (globOnly && pattern === undefined) throw new Error("glob pattern is required");
      if (pattern !== undefined && (typeof pattern !== "string" || !pattern || pattern.length > 500 || /[\\\0\[\]{}]/.test(pattern) || pattern.startsWith("/") || pattern.split("/").includes(".."))) throw new Error("Invalid glob pattern");
      const inputRoot = input.path ?? ".", mode = input.mode ?? "literal", caseSensitive = input.caseSensitive ?? true;
      if (typeof inputRoot !== "string" || !inputRoot || inputRoot.length > 4096 || inputRoot.startsWith("/") || /[\\\\\0]/.test(inputRoot)) throw new Error("Invalid path");
      // Refuse protected/traversal segments before removing redundant separators or dot segments.
      if (protectedWorkspacePath(inputRoot)) throw new Error("Protected workspace path refused");
      const root = inputRoot.split("/").filter((part) => part && part !== ".").join("/") || ".";
      if (mode !== "literal" && mode !== "regex" || typeof caseSensitive !== "boolean") throw new Error("Invalid search mode or caseSensitive");
      const maxResults = input.maxResults ?? (globOnly ? 1000 : 25), contextLines = input.contextLines ?? 0;
      if (typeof maxResults !== "number" || !Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > (globOnly ? 1000 : 200)) throw new Error("Invalid maxResults");
      if (typeof contextLines !== "number" || !Number.isSafeInteger(contextLines) || contextLines < 0 || contextLines > 3) throw new Error("Invalid contextLines");
      const fingerprint = JSON.stringify([root, query, pattern ?? null, mode, caseSensitive, contextLines]);
      for (const [key, state] of cursors) if (state.expires <= Date.now()) cursors.delete(key);
      let state: Continuation;
      if (input.cursor !== undefined) {
        if (typeof input.cursor !== "string") throw new Error("Invalid cursor");
        const stored = cursors.get(input.cursor);
        if (!stored || stored.fingerprint !== fingerprint || stored.scope !== scope) throw new Error("Invalid or expired cursor");
        state = stored; cursors.delete(input.cursor);
      } else state = { pending: [{ path: root, kind: "directory", depth: 0 }], incomplete: false, skippedReasons: emptySkipReasons(), fingerprint, scope, expires: 0 };
      const deadline = Date.now() + caps.deadlineMs;
      const results: JsonValue[] = [], skippedReasons = emptySkipReasons();
      let files = 0, entries = 0, bytesRead = 0, chars = 0, stopReason: string | undefined;
      const match = globOnly ? undefined : matcher(query, mode, caseSensitive, deadline, context.signal);
      while (state.pending.length) {
        context.signal?.throwIfAborted();
        if (Date.now() >= deadline) { stopReason = "deadline"; break; }
        if (results.length >= maxResults || chars >= 12_000) { stopReason = "results"; break; }
        if (files >= caps.files || entries >= caps.entries || bytesRead >= caps.totalBytes) { stopReason = "scan_limit"; break; }
        const next = state.pending[0]!;
        if (next.kind === "directory") {
          const remainingEntries = caps.entries - entries;
          const listing = await sandbox.listEntriesBounded(next.path, { maxEntries: remainingEntries, maxFileMetadataEntries: 0, deadlineAtMs: deadline });
          context.signal?.throwIfAborted();
          if (listing.entries.length > remainingEntries) throw new Error("Workspace listing exceeded the requested entry bound");
          entries += listing.entries.length;
          // The sandbox has no listing-offset port. If this bounded directory fits a fresh
          // page but not its remainder, retain the whole directory and retry on that page.
          // Do not consume its prefix or double-count exclusions while deferring it.
          if (listing.complete && listing.truncated && Number.isSafeInteger(listing.totalEntries)
            && listing.totalEntries! <= caps.entries && remainingEntries < caps.entries) {
            stopReason = "scan_limit"; break;
          }
          state.pending.shift();
          if (listing.truncated || !listing.complete) state.incomplete = true;
          const protectedCount = (listing as { protectedEntriesSkipped?: number }).protectedEntriesSkipped;
          if (Number.isSafeInteger(protectedCount) && protectedCount! >= 0) skippedReasons.protected += protectedCount!;
          const children: Pending[] = [];
          for (const entry of listing.entries) {
            if (!entry.name || entry.name.includes("/") || entry.name.includes("\\") || entry.name === "." || entry.name === "..") throw new Error("Invalid workspace entry");
            if (protectedWorkspacePath(entry.name)) { skippedReasons.protected++; continue; }
            const child = next.path === "." ? entry.name : `${next.path}/${entry.name}`;
            if (entry.kind === "directory") {
              if (next.depth >= caps.depth) state.incomplete = true;
              else children.push({ path: child, kind: "directory", depth: next.depth + 1 });
            } else if (entry.kind === "file") children.push({ path: child, kind: "file", depth: next.depth });
          }
          if (state.pending.length + children.length > caps.entries) throw new Error("Retrieval pending-entry limit exceeded; narrow the path");
          state.pending.push(...children); continue;
        }
        const relative = root === "." ? next.path : next.path.slice(root.length + 1);
        if (typeof pattern === "string" && !matchesGlob(pattern, relative)) { state.pending.shift(); continue; }
        if (globOnly) {
          await sandbox.realPath(next.path); context.signal?.throwIfAborted();
          results.push(next.path); chars += next.path.length; files++; state.pending.shift(); continue;
        }
        // Sandbox has no streaming read port. Keep each allocation bounded and decode strictly.
        const remaining = caps.totalBytes - bytesRead;
        if (remaining < caps.perFileBytes + 1) { stopReason = "scan_limit"; break; }
        const bytes = await sandbox.readFileBytes(next.path, caps.perFileBytes + 1);
        context.signal?.throwIfAborted(); bytesRead += bytes.length; files++;
        if (bytes.length > caps.perFileBytes) { skippedReasons.tooLarge++; state.pending.shift(); continue; }
        if (bytes.includes(0)) { skippedReasons.binary++; state.pending.shift(); continue; }
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { skippedReasons.nonUtf8++; state.pending.shift(); continue; }
        const page = await match!.scan(text, next.line ?? 0, maxResults - results.length, 12_000 - chars, contextLines);
        for (const hit of page.hits) results.push({ path: next.path, ...hit });
        chars += page.chars;
        state.incomplete ||= page.incomplete;
        if (page.done) state.pending.shift();
        else { next.line = page.nextLine; stopReason = page.stopReason ?? "results"; break; }
      }
      context.signal?.throwIfAborted();
      for (const key of Object.keys(skippedReasons) as Array<keyof SkipReasons>) state.skippedReasons[key] += skippedReasons[key];
      const cumulativeSkippedReasons = { ...state.skippedReasons };
      const cumulativeSkipped = Object.values(cumulativeSkippedReasons).reduce((a, b) => a + b, 0);
      let nextCursor: string | undefined;
      if (state.pending.length) {
        if (cursors.size >= 16) cursors.delete(cursors.keys().next().value!);
        nextCursor = randomUUID(); state.expires = Date.now() + 60_000; cursors.set(nextCursor, state);
      }
      const skipped = Object.values(skippedReasons).reduce((a, b) => a + b, 0);
      const truncated = state.incomplete || state.pending.length > 0;
      // Existing v2 counters remain page-local; additive cumulative counters retain exclusion history.
      return { protocol: "omega-workspace-retrieval/v2", status: truncated || cumulativeSkipped ? "partial" : "complete",
        results, truncated, skipped, skippedReasons, cumulativeSkipped, cumulativeSkippedReasons,
        filesScanned: files, entriesVisited: entries, bytesRead,
        ...(stopReason ? { stopReason } : {}), ...(nextCursor ? { nextCursor } : {}) };
    }
  });
}
