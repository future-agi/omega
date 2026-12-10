import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, unlinkSync } from "node:fs";
import path from "node:path";
import { ContextAdmissionGate, writeFileAtomicSync, type AdmissionDecision, type AdmitInput, type ExpandResult } from "@omega/core";
import type { ResolvedOffload } from "./context.js";
import { redactContextText } from "./masking.js";
import { preparePrivateChain } from "./session-store.js";
import type { OmegaAgentSessionErrorCode } from "./session-errors.js";

export const OFFLOAD_PROTOCOL = "omega-agents-output/v1";
const ID = /^o[0-9a-f]{12}$/;
const FILE = /^(o[0-9a-f]{12})\.json$/;
const HEAD = 1_600, TAIL = 600, EXPAND_MAX = 32_000;
const uid = typeof process.getuid === "function" ? process.getuid() : undefined;

interface Entry { readonly id: string; readonly bytes: number; readonly mtimeMs: number }

/**
 * Full tool outputs for one named session, one private file each under `<session>/outputs/`. Bounded by
 * entry count and bytes (oldest evicted first). Every read refuses links, foreign/hard-linked files,
 * oversized files, and content whose recorded hash does not match.
 */
export class OffloadStore {
  private constructor(readonly dir: string, private readonly sessionId: string, private readonly limits: ResolvedOffload) {}

  /**
   * Prepare `<session>/outputs` (0700, owned, no links) and refuse corrupt or unsafe entries, before the
   * run claims the session or calls a model. `sessionChain` is the session's own directory chain.
   */
  static async open(sessionChain: readonly string[], sessionId: string, limits: ResolvedOffload, refuse: (code: OmegaAgentSessionErrorCode, problem: string) => never): Promise<OffloadStore> {
    const dir = path.join(sessionChain.at(-1)!, "outputs");
    await preparePrivateChain([...sessionChain, dir], [], refuse);
    const store = new OffloadStore(dir, sessionId, limits);
    store.index(refuse);
    return store;
  }

  private index(refuse: (code: OmegaAgentSessionErrorCode, problem: string) => never): Map<string, Entry> {
    const entries = new Map<string, Entry>();
    const names = readdirSync(this.dir);
    if (names.length > this.limits.maxEntries * 4 + 64) refuse("limit", `the session's stored outputs hold ${names.length} entries, more than allowed`);
    for (const name of names) {
      const info = lstatSync(path.join(this.dir, name));
      const match = FILE.exec(name);
      if (!match) {
        // Only output-shaped names are ours. Others (an interrupted atomic write, a file manager's
        // .DS_Store) are never read; a .json that is not a valid output id is refused as corrupt.
        if (!name.endsWith(".json")) continue;
        refuse("corrupt", `the session's stored outputs hold an unexpected entry ${JSON.stringify(name.slice(0, 80))}`);
      }
      if (!info.isFile() || info.nlink !== 1 || (uid !== undefined && info.uid !== uid)) refuse("unsafe_path", `stored output ${name} is not a private regular file`);
      entries.set(match![1]!, { id: match![1]!, bytes: info.size, mtimeMs: info.mtimeMs });
    }
    return entries;
  }

  /**
   * Opt-in TTL sweep. The caller MUST hold the named-session claim, just as for save(). Do not sweep
   * in open(): that preflight intentionally runs before openNamedSession acquires the claim.
   * Undefined keeps retention off; the facade may select seven days only when explicitly enabled.
   * The existing index validates the whole directory before the first deletion; no bodies are read.
   */
  pruneExpired(retentionDays?: number, onExpired?: (entry: { readonly id: string; readonly bytes: number }) => void): number {
    if (retentionDays === undefined) return 0;
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 36_500) {
      throw new Error("context.retentionDays must be an integer in 1..36500");
    }
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const entries = this.index((code, problem) => { throw new Error(`${code}: ${problem}`); });
    let removed = 0;
    for (const entry of entries.values()) {
      if (entry.mtimeMs >= cutoff) continue;
      try { unlinkSync(path.join(this.dir, `${entry.id}.json`)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      removed += 1;
      try { onExpired?.({ id: entry.id, bytes: entry.bytes }); } catch { /* Observers do not undo a deletion. */ }
    }
    return removed;
  }

  /** Persist one full output and return its id. Synchronous: core's admission seam is synchronous. */
  save(tool: string, content: string): string {
    const id = `o${randomBytes(6).toString("hex")}`;
    const serialized = JSON.stringify({ protocol: OFFLOAD_PROTOCOL, id, sessionId: this.sessionId, tool: tool.slice(0, 200),
      chars: content.length, sha256: createHash("sha256").update(content).digest("hex"), createdAt: new Date().toISOString(), content });
    const bytes = Buffer.byteLength(serialized);
    if (bytes > this.limits.maxBytes) throw new Error("output exceeds the stored-output byte limit");
    // Re-index under the claim: another owner may have added outputs since the pre-claim check.
    const entries = this.index((code, problem) => { throw new Error(`${code}: ${problem}`); });
    writeFileAtomicSync(path.join(this.dir, `${id}.json`), serialized);
    entries.set(id, { id, bytes, mtimeMs: Date.now() + 1 });
    let total = [...entries.values()].reduce((sum, e) => sum + e.bytes, 0);
    for (const entry of [...entries.values()].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (entries.size <= this.limits.maxEntries && total <= this.limits.maxBytes) break;
      if (entry.id === id) continue;
      try { unlinkSync(path.join(this.dir, `${entry.id}.json`)); } catch { /* already gone */ }
      entries.delete(entry.id); total -= entry.bytes;
    }
    return id;
  }

  /** The full stored text, or a refusal reason. Never follows a link or trusts unverified bytes. */
  load(id: string): { ok: true; content: string } | { ok: false; error: string } {
    if (!ID.test(id)) return { ok: false, error: `no stored output ${JSON.stringify(id.slice(0, 40))} (ids look like o0123456789ab)` };
    const file = path.join(this.dir, `${id}.json`);
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, error: code === "ENOENT" ? `stored output ${id} is not available (never stored, evicted from the bounded store, or deleted with the session)` : `stored output ${id} was refused (${code})` };
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || (uid !== undefined && info.uid !== uid)) return { ok: false, error: `stored output ${id} was refused: not a private regular file` };
      if (info.size > this.limits.maxBytes) return { ok: false, error: `stored output ${id} was refused: larger than the stored-output limit` };
      const buffer = Buffer.alloc(info.size);
      let read = 0;
      while (read < info.size) { const n = readSync(fd, buffer, read, info.size - read, read); if (n === 0) break; read += n; }
      let value: Record<string, unknown>;
      try { value = JSON.parse(buffer.subarray(0, read).toString("utf8")) as Record<string, unknown>; } catch { return { ok: false, error: `stored output ${id} is corrupt (invalid JSON); refused` }; }
      const content = value?.content;
      if (value?.protocol !== OFFLOAD_PROTOCOL || value.id !== id || value.sessionId !== this.sessionId || typeof content !== "string"
        || value.sha256 !== createHash("sha256").update(content).digest("hex")) {
        return { ok: false, error: `stored output ${id} is corrupt or belongs to another session; refused` };
      }
      return { ok: true, content };
    } finally { closeSync(fd); }
  }
}

function excerpt(id: string, content: string, rawChars: number): string {
  const head = content.slice(0, HEAD), tail = content.slice(Math.max(HEAD, content.length - TAIL));
  return `[STORED OUTPUT ${id} — ${rawChars} chars total; showing first ${head.length} + last ${tail.length}${rawChars === content.length ? "" : " of redacted text"}. ` +
    `The full output is stored with this session; call omega_expand {"id":"${id}"} only if the elided middle is needed.]\n` +
    `${head}\n[… ${content.length - head.length - tail.length} chars elided (${id}) …]\n${tail}`;
}

/**
 * Core's admission gate (same ladder: small or twice-referenced results enter in full) whose pointer
 * bodies live in an {@link OffloadStore}, so an excerpt's id still resolves after a process restart.
 * With redactPreviews explicitly enabled, core first sanitizes the complete browser presentation
 * without clipping; only then is the text screened and clipped. The anonymous store retains screened
 * text only. Named-session routing still uses the original output policy and retains verified raw
 * bodies for same-session expansion. Absent the flag, existing admission behavior is unchanged.
 */
export class DurableAdmissionGate extends ContextAdmissionGate {
  constructor(private readonly outputs: OffloadStore | undefined, private readonly limits: ResolvedOffload,
    private readonly onOffload: (id: string, tool: string, chars: number) => void,
    private readonly privacy: { readonly redactPreviews?: boolean } = {}) {
    // promotedFullMaxChars = atChars: a re-read result over the threshold is still an excerpt, so the threshold is literal.
    super({ admitFullMaxChars: limits.atChars, promotedFullMaxChars: limits.atChars, headChars: HEAD, tailChars: TAIL, expandMaxChars: EXPAND_MAX,
      // With a durable store the in-memory copy is never read: keep it minimal.
      ...(outputs ? { maxEntries: 1, maxStoredChars: 10_000 } : { maxEntries: limits.maxEntries, maxStoredChars: Math.max(10_000, limits.maxBytes) }) });
  }

  override admit(input: AdmitInput): AdmissionDecision {
    const privacy = this.privacy.redactPreviews === true;
    const maxStoredChars = this.outputs ? 10_000 : Math.max(10_000, this.limits.maxBytes);
    // A text detector can turn a numeric JSON value into an unquoted marker. Run existing browser
    // structural sanitation first, over the WHOLE body, so that cannot bypass its key-based masking.
    // This transient gate never clips or stores a body, and preserves core's browser capacity refusal.
    const presentation = privacy ? new ContextAdmissionGate({ admitFullMaxChars: Number.MAX_SAFE_INTEGER,
      maxStoredChars, expandMaxChars: EXPAND_MAX }).admit(input).content : input.content;
    const screened = privacy ? redactContextText(presentation) : presentation;
    // Named storage eligibility must not depend on redaction compression. Promotion is immaterial
    // here: promotedFullMaxChars equals admitFullMaxChars. The transient routing store is discarded;
    // no raw copy enters the anonymous expansion store on the privacy-enabled path.
    const routed = privacy && this.outputs ? new ContextAdmissionGate({ admitFullMaxChars: this.limits.atChars,
      promotedFullMaxChars: this.limits.atChars, headChars: HEAD, tailChars: TAIL,
      expandMaxChars: EXPAND_MAX, maxEntries: 1, maxStoredChars }).admit(input)
      : super.admit({ ...input, content: screened });
    const decision = { ...routed, ...(privacy && this.outputs ? { content: screened } : {}), rawChars: input.content.length };
    if (decision.mode !== "pointer") return decision;
    if (!this.outputs) { this.onOffload(decision.id ?? "", input.tool, decision.rawChars); return decision; }
    try {
      const id = this.outputs.save(input.tool, input.content);
      this.onOffload(id, input.tool, input.content.length);
      return { mode: "pointer", id, rawChars: decision.rawChars, content: excerpt(id, screened, decision.rawChars) };
    } catch {
      return { mode: "verbatim", content: screened, rawChars: decision.rawChars };
    }
  }

  override expand(input: { id: string; turn: number }): ExpandResult {
    if (!this.outputs) return super.expand(input);
    const loaded = this.outputs.load(typeof input.id === "string" ? input.id.trim() : "");
    if (!loaded.ok) return loaded;
    if (loaded.content.length <= EXPAND_MAX) return { ok: true, content: loaded.content, truncated: false };
    const head = Math.floor(EXPAND_MAX * 0.75);
    return { ok: true, truncated: true, content: `${loaded.content.slice(0, head)}\n[… ${loaded.content.length - EXPAND_MAX} chars still elided (${input.id} exceeds the expand cap) …]\n${loaded.content.slice(loaded.content.length - (EXPAND_MAX - head))}` };
  }
}
