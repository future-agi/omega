/**
 * SocietyLedger — the shared working memory of a society working a task.
 *
 * WHY THIS IS A REAL COMPONENT (not a prompt): it is append-only SHARED STATE. It changes the society's
 * action-space — a member can now POST what it found and READ what others found, so the society builds on
 * itself instead of every handoff resetting context. Delete it and the agents' available actions change
 * (they can no longer share or accumulate knowledge), not just the words they read.
 *
 * It fixes two documented defects of the committee-style society (see docs/programs/omega-terminal-bench/
 * EMERGENT-SOCIETY-DESIGN.md):
 *   1. CONTEXT FRAGMENTATION — ~18 separate workers, every handoff a context reset. With the ledger, a
 *      later member reads the accumulated findings/results/decisions/failures instead of re-deriving them.
 *   2. NO GROWTH — a society that cannot accumulate cannot compound. The ledger serializes/loads, so a
 *      society's knowledge persists ACROSS tasks: it is the substrate on which the society grows.
 *
 * The ledger holds STATE; `digest()` is only a rendering of that state for injection into a member's
 * context. The real thing is the shared store + the read/write/learn actions it enables.
 */

export type LedgerEntryKind =
  | "finding" // something discovered about the task/environment (e.g. "axis units are wavelength")
  | "result" // a concrete produced output (a value, a verified sub-result)
  | "decision" // an architecture/approach choice the society committed to
  | "failure" // an approach that was tried and did NOT work, WITH the reason (so others don't repeat it)
  | "artifact" // a file/asset produced, by path
  | "question"; // an open item another member may resolve

/** What a member posts to a `SocietyLedger`. */
export interface LedgerEntryInput {
  /** The posting member. Required; it is trimmed and must not be empty. */
  readonly author: string;
  /** What kind of entry this is. */
  readonly kind: LedgerEntryKind;
  /** The entry text. Required; it is trimmed and must not be empty. */
  readonly content: string;
  /** ids of related entries and/or artifact paths this entry builds on or refers to */
  readonly refs?: readonly string[];
}

/** A stored ledger entry. */
export interface LedgerEntry extends LedgerEntryInput {
  /** Entry id: `e` followed by its sequence number. */
  readonly id: string;
  /** monotonic order of insertion — stable read ordering + incremental reads via `sinceSeq` */
  readonly seq: number;
}

/** Filter for `SocietyLedger.read`. Every field that is set must match. */
export interface LedgerReadFilter {
  /** Keep entries of this kind. */
  readonly kind?: LedgerEntryKind;
  /** Keep entries by this author. */
  readonly author?: string;
  /** only entries with seq strictly greater than this (incremental read since a member last looked) */
  readonly sinceSeq?: number;
}

/** Options for `SocietyLedger.digest`. */
export interface LedgerDigestOptions {
  /** Render only these kinds. All kinds when absent or empty. */
  readonly kinds?: readonly LedgerEntryKind[];
  /** cap the number of entries rendered (most-recent first) to bound context size */
  readonly max?: number;
}

interface SerializedLedger {
  readonly v: 1;
  readonly entries: readonly LedgerEntry[];
  readonly nextSeq: number;
}

const ENTRY_KINDS: readonly LedgerEntryKind[] = ["finding", "result", "decision", "failure", "artifact", "question"];

/** Append-only shared memory for one society run; persistable for cross-task growth. */
export class SocietyLedger {
  private readonly entries: LedgerEntry[] = [];
  private readonly byKind = new Map<LedgerEntryKind, LedgerEntry[]>();
  private readonly byAuthor = new Map<string, LedgerEntry[]>();
  private denseSeq = true;
  private nextSeq = 0;

  private indexEntry(entry: LedgerEntry): void {
    const expectedSeq = this.entries.length - 1;
    if (entry.seq !== expectedSeq) this.denseSeq = false;
    let kindBucket = this.byKind.get(entry.kind);
    if (kindBucket === undefined) {
      kindBucket = [];
      this.byKind.set(entry.kind, kindBucket);
    }
    kindBucket.push(entry);
    let authorBucket = this.byAuthor.get(entry.author);
    if (authorBucket === undefined) {
      authorBucket = [];
      this.byAuthor.set(entry.author, authorBucket);
    }
    authorBucket.push(entry);
  }

  /** A member posts a finding/result/decision/failure/artifact/question. Returns the stored entry. */
  append(input: LedgerEntryInput): LedgerEntry {
    const author = String(input.author ?? "").trim();
    const content = String(input.content ?? "").trim();
    if (author === "") throw new Error("SocietyLedger.append: author is required");
    if (content === "") throw new Error("SocietyLedger.append: content is required");
    if (!ENTRY_KINDS.includes(input.kind)) throw new Error(`SocietyLedger.append: invalid kind '${input.kind}'`);
    const seq = this.nextSeq++;
    const entry: LedgerEntry = Object.freeze({
      id: `e${seq}`,
      seq,
      author,
      kind: input.kind,
      content,
      ...(input.refs && input.refs.length ? { refs: Object.freeze([...input.refs]) } : {})
    });
    this.entries.push(entry);
    this.indexEntry(entry);
    return entry;
  }

  /** Read the society's accumulated knowledge, optionally filtered (by kind/author) or incremental (sinceSeq). */
  read(filter: LedgerReadFilter = {}): readonly LedgerEntry[] {
    if (filter.kind === undefined && filter.author === undefined) {
      if (filter.sinceSeq === undefined) return this.entries.slice();
      if (this.denseSeq && Number.isInteger(filter.sinceSeq)) {
        const start = Math.max(0, filter.sinceSeq + 1);
        return this.entries.slice(start);
      }
      return this.entries.filter((e) => e.seq > filter.sinceSeq!);
    }
    const source =
      filter.author !== undefined
        ? (this.byAuthor.get(filter.author) ?? [])
        : (this.byKind.get(filter.kind!) ?? []);
    return source.filter(
      (e) =>
        (filter.kind === undefined || e.kind === filter.kind) &&
        (filter.author === undefined || e.author === filter.author) &&
        (filter.sinceSeq === undefined || e.seq > filter.sinceSeq)
    );
  }

  /** Compact, most-recent-first rendering of the shared state for injecting into a member's context. */
  digest(options: LedgerDigestOptions = {}): string {
    if (options.max !== undefined && (!Number.isSafeInteger(options.max) || options.max < 0)) {
      throw new RangeError(`SocietyLedger.digest: max must be a non-negative integer, got ${String(options.max)}`);
    }
    const max = options.max;
    if (max === 0 || this.entries.length === 0) return "";
    const allow = options.kinds && options.kinds.length ? new Set(options.kinds) : undefined;
    const rows: LedgerEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const e = this.entries[i]!;
      if (allow !== undefined && !allow.has(e.kind)) continue;
      rows.push(e);
      if (max !== undefined && rows.length >= max) break;
    }
    if (rows.length === 0) return "";
    const lines = rows.map((e) => {
      const refs = e.refs && e.refs.length ? ` (refs: ${e.refs.join(", ")})` : "";
      return `  • [${e.kind}] ${e.author}: ${e.content}${refs}`;
    });
    return `SOCIETY LEDGER — what the society already knows (build on this; do NOT repeat a recorded failure):\n${lines.join("\n")}\n`;
  }

  /** True if the society has already recorded a failure whose content matches `predicate` — lets a member
   *  skip an approach a teammate already proved doesn't work (real behavior change, not a prompt). */
  hasFailureMatching(predicate: (failureContent: string) => boolean): boolean {
    const failures = this.byKind.get("failure");
    if (failures === undefined) return false;
    return failures.some((e) => predicate(e.content));
  }

  /** Number of entries. */
  get size(): number {
    return this.entries.length;
  }

  /** Persist the ledger (cross-task growth: the society's knowledge survives the run). */
  serialize(): string {
    const payload: SerializedLedger = { v: 1, entries: this.entries, nextSeq: this.nextSeq };
    return JSON.stringify(payload);
  }

  /** Restore a ledger from a prior run — the society resumes with its accumulated knowledge intact. */
  static load(json: string): SocietyLedger {
    const parsed = JSON.parse(json) as SerializedLedger;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error("SocietyLedger.load: unrecognized or corrupt ledger payload");
    }
    const ledger = new SocietyLedger();
    let prev = -1;
    for (const raw of parsed.entries) {
      const e = raw as Partial<LedgerEntry> | null;
      const ok =
        e !== null && typeof e === "object" &&
        Number.isSafeInteger(e.seq) && (e.seq as number) > prev &&
        e.id === `e${e.seq}` &&
        ENTRY_KINDS.includes(e.kind as LedgerEntryKind) &&
        typeof e.author === "string" && e.author.trim() !== "" &&
        typeof e.content === "string" && e.content.trim() !== "" &&
        (e.refs === undefined || (Array.isArray(e.refs) && e.refs.every((r) => typeof r === "string")));
      if (!ok) throw new Error("SocietyLedger.load: unrecognized or corrupt ledger payload");
      prev = e.seq as number;
      const frozen = Object.freeze({
        id: e.id as string,
        seq: prev,
        author: e.author as string,
        kind: e.kind as LedgerEntryKind,
        content: e.content as string,
        ...(e.refs && e.refs.length ? { refs: Object.freeze([...e.refs]) } : {})
      });
      (ledger.entries as LedgerEntry[]).push(frozen);
      ledger.indexEntry(frozen);
    }
    if (parsed.nextSeq !== undefined && !(Number.isSafeInteger(parsed.nextSeq) && parsed.nextSeq >= 0)) {
      throw new Error("SocietyLedger.load: unrecognized or corrupt ledger payload");
    }
    // A stale/low nextSeq must never reissue an existing id.
    ledger.nextSeq = Math.max(parsed.nextSeq ?? 0, prev + 1);
    return ledger;
  }
}
