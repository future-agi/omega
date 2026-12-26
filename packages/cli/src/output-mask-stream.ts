/**
 * @module output-mask-stream
 *
 * Masking for a stream of text written in pieces.
 *
 * A protected spelling split across writes must not leak, whatever the delay between
 * them, so masking runs over the ordered text and holds back a tail that could still become a protected spelling (or,
 * before the store is read, a command-line segment or a candidate run). Held text is written only when the next piece
 * shows what it is, or at the end of the stream, where a tail that is the start of a protected spelling is written as
 * the placeholder, never as it is. Everything else is written at once.
 *
 * The masker works on any string; the CLI feeds it each byte as one character (latin1), with every pattern in the same
 * form (its UTF-8 bytes), so every encoding and invalid UTF-8 are masked alike.
 *
 * Protected spellings: every credential-named environment value (always, from the environment, no file), and, once
 * the gated read happens, every key saved in the connect store. The read happens the first time the text shows a
 * command-line segment (an echo of what was typed) or, with `candidateRuns`, any candidate run: 16 or more characters
 * of `A-Z a-z 0-9 + / = _ -` holding a letter and a digit, or when the stream ends
 * on held text that could start a saved key (a trailing run of key characters, or the start of a command-line run):
 * one bounded read at true termination, so a key's start is never written as it is: at every length
 * where a key can start (the text's start, or after a character that is not a letter or a digit), and from
 * TERMINAL_GLUED_PREFIX_MIN characters right after a letter or digit; an ordinary word is written
 * unchanged. Runs keep percent (`%XX`) and JSON (`\X`) escapes in them, so the read trigger and the hold see a
 * percent-encoded or JSON-escaped spelling as one run. A stream that ends with nothing held reads
 * nothing. When the gated source says it could not be read (`gatedFailClosed`), every candidate run is masked too. When
 * `gatedVersion` changes, the gated spellings are read again.
 *
 * Matching: one Aho-Corasick automaton over the spellings, fed each character once, finds every occurrence,
 * overlapping ones included, and the occurrences are merged into ranges, each replaced whole; the same automaton's state
 * is the longest end of the stream that starts a spelling (what is held). Work is linear in the output. A spelling
 * holding `%` is also matched in a view with A-F lower-cased, and each such match is checked against the spelling with
 * only the two hex digits after each of its own `%` in either case (so `%2b` matches `%2B`, and no other letter changes
 * case; no character before a spelling changes whether it matches). The masker follows the text's JSON string state
 * (reset at each newline, where no JSON string can be open); where the stream promises JSON (`jsonMode`) a replacement
 * that cannot keep it valid fails closed: only one wholly inside a string's content, or a whole number
 * token in a value position, quoted when no protected spelling holds a quote, is written.
 *
 * Bounds: a spelling longer than OUTPUT_MASK_MAX_PATTERN is masked as contiguous segments of
 * equal length (at most OUTPUT_MASK_MAX_PATTERN each, every occurrence found), so held and pending state never exceed it;
 * all spellings together are at most OUTPUT_MASK_MAX_TOTAL bytes (the automaton's size and build time), and beyond that
 * the stream fails closed: its output is withheld (one placeholder) and `failure` says so. More than MATCHES_MAX
 * occurrences in one write also fail closed: that write is one placeholder, and `failure` says so.
 */

/** What one stream masks with: the always-on spellings, the triggers, and the reader of the gated spellings. */
export interface OutputMaskSources {
  /** Spellings masked from the first character (credential-named environment values, in every spelling). */
  readonly always: readonly string[];
  /** Command-line segments; the first one seen in the text loads {@link gated}. */
  readonly triggers: readonly string[];
  /** Read when a trigger is first seen (the connect store's keys, in every spelling), and again when the version changes. */
  readonly gated: () => readonly string[];
  /** Whether a candidate run also triggers the gated read. */
  readonly candidateRuns?: boolean;
  /** Asked right after {@link gated}: true when the source exists but could not be read, so candidate runs are masked. */
  readonly gatedFailClosed?: () => boolean;
  /** Changes when the gated spellings may have changed; checked on each piece after the read. `isNew`: it shows a candidate run that was not written before. */
  readonly gatedVersion?: (isNew?: boolean) => unknown;
  /**
   * True once the gated spellings were read for any stream sharing them (fw107b r21, review SEC-01): a masker that has
   * not seen a trigger itself then takes them up before it writes anything more, without a read of its own.
   */
  readonly gatedLoaded?: () => boolean;
  /** What replaces a spelling (`[redacted]`). */
  readonly placeholder: string;
  /**
   * The stream promises JSON (a command's standard output with `--json`; fw107b r24, contract r5): a replacement that
   * cannot keep the document valid (one not wholly inside a string's content, nor a whole number token in a value
   * position) fails the stream closed ("unparseable-json"): the rest of its output is withheld, never written malformed.
   */
  readonly jsonMode?: boolean; /** In JSON mode, the stream is a fragment of an enclosing JSON document whose position it cannot know (a nested boundary): no replacement is written, every match fails closed (review R32S12-SEC-NESTED-JSON-KEY-FRAGMENT-IS-RENAMED). */ readonly jsonFragment?: boolean;
}

/** Why a stream failed closed (see {@link OutputMaskStream.failure}). */
export type OutputMaskFailure = "too-many-matches" | "too-large" | "unparseable-json" | "too-much-work" | "masking-error";

/**
 * The longest spelling the masker holds for: a longer spelling is masked as contiguous segments of at most this length.
 * Also the longest trailing run held.
 */
export const OUTPUT_MASK_MAX_PATTERN = 8192;
/**
 * All spellings (and command-line segments) together, in bytes: the automaton has at most this many states. Beyond it
 * the stream fails closed (fi-security: a pattern set that cannot be admitted withholds the output, never leaves it
 * unmasked).
 */
export const OUTPUT_MASK_MAX_TOTAL = 2 * 1024 * 1024;
/** A candidate run is at least this long (and holds a letter and a digit). */
export const CANDIDATE_RUN_MIN = 16;
/**
 * At the end of a stream, the start of a protected spelling held right after a letter or digit is [redacted] from this
 * many characters. Shorter, it is written as it is, so a
 * word that ends in a key's first letters ("continu|e") is not garbled; a start after any other character, at the start
 * of the text, right after a replaced spelling, or of a segment other than a spelling's first, is [redacted] at every
 * length.
 */
export const TERMINAL_GLUED_PREFIX_MIN = 4;
/** A run of key characters is held back (before the read, or failing closed) up to this long. */
const RUN_HOLD_MAX = OUTPUT_MASK_MAX_PATTERN;
/**
 * More occurrences than this in one write (a long run of a repeated character that is itself a credential, say) and
 * the write fails closed: it is written as one placeholder, and the stream's `failure` is set (fw107b r21, review
 * SEC-03/OPS-01; fi-security: an observable closed failure).
 */
export const OUTPUT_MASK_MATCHES_MAX = 100_000;
/** A trailing run of number characters is held up to this long past the longest number-like spelling (JSON numbers). */
const NUMBER_HOLD_MAX = OUTPUT_MASK_MAX_PATTERN;

const SPELLING = 1;
const TRIGGER = 2;
/** A spelling that is a later segment of a long spelling: its start is not exempt at the end (fi-security (a)). */
const CONTINUATION = 4;

let failureListener: ((failure: OutputMaskFailure) => void) | undefined;

/**
 * Sets the function told (once per stream) when a stream fails closed, for every masker in this process (the CLI's
 * output boundary and the benchmark children's relays): the CLI says so on standard error and exits nonzero.
 */
export function onOutputMaskFailure(listener: ((failure: OutputMaskFailure) => void) | undefined): ((failure: OutputMaskFailure) => void) | undefined {
  const prior = failureListener; failureListener = listener; return prior;
}

/**
 * Says a masker threw where its caller wrote [redacted] instead of its output (fw107b r26, site gate N5): the caller's
 * fallback, which this reports as the closed failure "masking-error" to the same listener (never as N1-N4).
 */
export function reportOutputMaskError(): void {
  try {
    if (failureListener !== undefined) failureListener("masking-error"); else warnLibraryMaskFailure("masking-error");
  } catch {
    // Told best-effort; the caller already wrote [redacted].
  }
}

/**
 * One stream's masker. `push` takes the next piece of text and returns what can be written now, masked; `flush` ends
 * the stream and returns the held tail, masked. No returned text ever ends in the start of a protected spelling that
 * the next piece could complete, no protected spelling is split across two returned texts, and `flush` never returns
 * the start of a protected spelling as it is.
 */
export class OutputMaskStream {
  private held = "";
  /**
   * After a flush (or a write that failed closed), the start of a protected spelling left at the end of what was
   * written: `replaced` when it was written as the placeholder, false when it was written as it is (a
   * start of at most 3 bytes right after a letter or digit). A later write that continues it is not
   * written: the placeholder stands for it (written once), and only what follows the continuation is written. It holds
   * at most a protected spelling's length; failing closed, a run is kept as its last two characters only (`run`), so the
   * state stays bounded however long the run goes on. `unreleased` counts the bytes at its end that continued an exempt
   * start and were held, not written.
   */
  private pending: { readonly text: string; readonly replaced: boolean; readonly run?: boolean; readonly unreleased?: number; readonly candidates?: Candidates; readonly numeric?: boolean; readonly runWhole?: boolean } | undefined;
  /** The trailing run of number characters of the text scanned so far (kept as it is fed, review OPS-NUMERIC-PREFIX). */
  private numberRun = 0;
  /** A number token replaced at the end of what was written goes on in the next text: its digits are not written. */
  private numberTail = false;
  /** Failing closed, a run replaced because it outgrew the hold goes on in the next text: it is not written. */
  private runTail = false;
  /** The last two characters of the text consumed so far (what precedes the next text, for the at-the-end rule). */
  private context = "";
  /** Whether the text consumed so far ended with a replaced spelling (a start right after one is not a word's end). */
  private endedReplaced = false;
  /** Every spelling, matched exactly. */
  private raw: readonly string[] = [];
  /** The spellings holding `%`, also matched with the hex digits of their own `%XX` escapes in either case. */
  private percent: readonly string[] = [];
  /** Spellings that are later segments of a long spelling (see CONTINUATION). */
  private continuations: ReadonlySet<string> = new Set();
  private triggered = false;
  private failClosed = false;
  private failed: OutputMaskFailure | undefined;
  private withheldWritten = false;
  private version: unknown = undefined;
  /** The longest spelling (a held start, or pending, is never longer). */
  private longest = 0;
  /** The longest number-like spelling (0 when there is none). */
  private numeric = 0;
  private rawAutomaton = new Automaton([]);
  private hexAutomaton = new Automaton([]);
  /** The occurrences in the held text, merged, as [start, end) in the held text; sorted and disjoint. */
  private ranges: [number, number][] = [];
  private readonly runs = new RunScanner(); private readonly shown: ShownRuns = { runs: new Set(), tail: "" };
  /** The JSON string state of the text consumed so far, and of the text written so far. */
  private readonly textJson = new JsonState();
  /** The JSON state at the end of the text scanned so far (held text included), kept as it is fed. */
  private scanJson = new JsonState();
  /** Spellings too large to admit: the output is withheld (independent of which failure was recorded first). */
  private withholding = false;
  private readonly sources: OutputMaskSources;
  private readonly rawTriggers: readonly string[];
  private readonly percentTriggers: readonly string[];

  constructor(sources: OutputMaskSources) {
    this.sources = sources;
    const triggers = spellingSet(sources.triggers);
    this.rawTriggers = triggers.raw;
    this.percentTriggers = triggers.percent;
    this.adopt(spellingSet(sources.always));
    if (sources.triggers.length === 0 && sources.candidateRuns !== true) this.load();
    else this.index();
  }

  /** Whether the gated spellings have been read. */
  get hasTriggered(): boolean {
    return this.triggered;
  }

  /** Whether text is being held back (written by the next push or by flush). */
  get holding(): boolean {
    return this.held !== "";
  }

  /** Whether the spellings were too large to admit, so the output is withheld (a method: load can set it mid-call). */
  private withheld(): boolean {
    return this.withholding;
  }

  /** Set when the stream failed closed (sticky): too many occurrences in one write, or spellings too large to admit. */
  get failure(): OutputMaskFailure | undefined {
    return this.failed;
  }

  push(piece: string): string {
    this.pushed += piece.length;
    const wroteBefore = this.withheldWritten;
    const out = this.pushMasked(piece);
    return this.overWork() ? this.failWork(out !== "", wroteBefore) : out;
  }

  private pushMasked(piece: string): string {
    if (this.withheld()) return this.withhold(piece);
    let lead = "";
    if (this.pending !== undefined) {
      // An empty write leaves the pending start as it is (it continues nothing yet).
      if (piece === "") return "";
      const after = this.afterPending(piece);
      if (after.rest === undefined) return after.out;
      lead = after.out;
      piece = after.rest;
    }
    return lead + this.pushText(piece);
  }

  /** Ends the stream: the held tail, masked; a tail that is the start of a protected spelling becomes the placeholder. */
  flush(): string {
    const wroteBefore = this.withheldWritten;
    const out = this.flushMasked();
    return this.overWork() ? this.failWork(out !== "", wroteBefore) : out;
  }

  private flushMasked(): string {
    if (this.withheld()) return "";
    const text = this.held;
    this.held = "";
    if (text === "") {
      this.resetMatching();
      return "";
    }
    // True termination with held text before the read: read the store once when that
    // text could start a saved key (a trailing run of key characters, or the start of a command-line run), so the start
    // of a key, digits or not, is never written as it is. An ordinary word is then written unchanged; a stream that ends
    // with nothing held (a newline, a space, punctuation) reads nothing.
    if (!this.triggered && (this.sources.gatedLoaded?.() === true || this.endNeedsRead(text.length))) {
      this.load();
      if (this.withheld()) return this.withhold(text);
      if (!this.scan(text, 0, text.length, true)) return this.replaceWhole(text);
    }
    const n = text.length;
    // At the end only a start where a key can start counts (the text's start, or after a character that is not a letter
    // or a digit), unless it is TERMINAL_GLUED_PREFIX_MIN bytes or longer: "token=e3f2" ends in a key's start, "continue"
    // does not end in one because a key begins with "e". A start right after a replaced spelling is not a word's last
    // letters: the exemption does not apply there.
    // At the end, a protected start followed by a partial marker is replaced (see MARKER_HEADS).
    const markerRanges = this.pendingMarkers.filter(({ pos }) => pos <= n).map(({ pos, depth }) => [Math.max(0, pos - depth), pos] as [number, number]);
    if (markerRanges.length > 0) this.ranges = mergeRanges(this.ranges, markerRanges);
    this.pendingMarkers = [];
    const ends = new Set(this.ranges.map(([, end]) => end));
    let start = this.prefixStart(text, true, ends);
    const anyStart = this.prefixStart(text, false, ends);
    let runTail = n;
    // Failing closed, the trailing run is replaced whole, also when a protected start begins inside it (its head could be
    // a candidate run's only part written otherwise: review R26-KNOWN-MATCH-SPLITS-UNREADABLE-CANDIDATE).
    if (this.failClosed) runTail = Math.max(this.runs.trailingStart(n), n - RUN_HOLD_MAX);
    let cut = Math.min(start, runTail);
    // A short start left at the end under the exemption (glued after a letter or digit) is not exempt when what is glued
    // before it is itself a protected start of 4 or more bytes: both go (the differential fuzz, RL 1813: a value split
    // across a true end after its own start, as in "UVSPSPR" + "UVS" | "PSPRTP").
    if (anyStart < start && anyStart < n) {
      const depth = this.startDepthBefore(text, anyStart, 0);
      if (depth >= TERMINAL_GLUED_PREFIX_MIN) {
        cut = Math.min(cut, anyStart - depth);
        start = anyStart; // not exempt: its continuation is followed (pending) like any start's
      }
    }
    // As in pushText, no range of the merged occurrences and (failing closed) original-text candidate runs crosses the
    // cut; a number token is replaced whole (the number characters right before the tail go with it); and the tail
    // never starts inside a JSON escape (review R24-OPS-FLUSH-SPLITS-UNICODE-ESCAPE). Each of these only moves the cut
    // back, so they are applied until none moves it: the final cut satisfies all three (review
    // R29-HEAD-FLUSH-WIDENING-REOPENS-PROTECTED-RANGE-CROSSINGS).
    if (this.failClosed) this.work += n;
    const planned = this.failClosed ? mergeRanges(this.ranges, candidateRuns(text)) : this.ranges;
    for (;;) {
      const before = cut;
      const crossing = crossingOf(planned, cut);
      if (crossing !== undefined) cut = crossing[0];
      if (cut < n && this.numeric > 0) {
        const widened = numberRunStart(text, cut, 0);
        this.work += cut - widened;
        cut = widened;
      }
      if (cut > 0 && cut < n && openEscapeNear(text, cut)) {
        const atCut = this.textJson.clone();
        this.work += cut;
        atCut.advance(text, 0, cut);
        if (atCut.inString && (atCut.escaped || atCut.hex > 0) && atCut.escapeAt >= 0) cut = atCut.escapeAt;
      }
      // The tail's placeholder is a marker head too: a protected start right before it goes with it.
      if (cut > 0 && cut < n && !rangeEndsAt(planned, cut)) {
        const depth = this.startDepthBefore(text, cut, 0);
        if (depth >= TERMINAL_GLUED_PREFIX_MIN) cut -= depth;
      }
      if (cut === before) break;
      // Bounded by the same meter as every other step (fi-security d94c3f3e): past the allowance the loop stops at once
      // and the call fails closed as too-much-work (flush discards what this call computed; one placeholder at most).
      if (this.work > this.workBudget()) return this.sources.placeholder;
    }
    let out = this.emit(text, cut, "", true);
    if (this.withholding) {
      this.withheldWritten = true;
      this.resetMatching();
      return out;
    }
    if (cut < n) out += this.replaceTail(text, cut);
    // The pending text starts at the earliest start (an exempt one written as it is included), so a later write that
    // continues the longest spelling started is followed; shorter ones are found in context (primeWith).
    if (start < n) {
      const pendingText = this.pendingStart(text, Math.min(start, anyStart), this.openDepth);
      // A number token replaced at the end: its continuation is that token's (checked once here, then per new byte).
      this.work += pendingText.length;
      this.pending = { text: pendingText, replaced: true, ...(this.numberTail && allNumberChars(pendingText, 0, pendingText.length) ? { numeric: true } : {}) };
    }
    else if (runTail < n) this.pending = { text: text.slice(-2), replaced: true, run: true };
    else if (anyStart < n && cut === n) this.pending = { text: text.slice(anyStart), replaced: false };
    this.resetMatching();
    return out;
  }

  private pushText(piece: string): string {
    if (piece === "") return ""; const written = this.shown.tail.slice(0, Math.max(0, this.shown.tail.length - this.held.length)), isNew = showsNewRun(this.shown, piece);
    // The JSON state at the start of the text is the consumed state when nothing is held.
    if (this.held === "") this.scanJson = this.textJson.clone();
    const text = this.held + piece;
    const fresh = this.held.length;
    let restart = false;
    if (!this.triggered) {
      if (this.sources.gatedLoaded?.() === true) {
        this.load();
        restart = true;
      }
    } else if (this.sources.gatedVersion !== undefined && this.sources.gatedVersion(isNew) !== this.version) {
      this.load(); if (this.prime === "") this.prime = written; // a key that began before it was known: its rest is found and hidden
      restart = true;
    }
    if (this.withheld()) return this.withhold(text);
    let complete = this.scan(text, restart ? 0 : fresh, fresh, restart);
    if (!this.triggered && (this.triggerSeen || (this.sources.candidateRuns === true && this.runs.candidate))) {
      this.load();
      if (this.withheld()) return this.withhold(text);
      // The new automaton starts over from the held text (any start of a spelling lies inside it).
      complete = this.scan(text, 0, text.length, true);
    }
    // Before the read, a trailing run that outgrows the hold is read for now, once, as at true termination:
    // it is never released in pieces.
    if (!this.triggered && this.sources.candidateRuns === true && this.runs.trailingStart(text.length) < text.length - RUN_HOLD_MAX) {
      this.load();
      if (this.withheld()) return this.withhold(text);
      complete = this.scan(text, 0, text.length, true);
    }
    if (!complete) return this.replaceWhole(text);
    const n = text.length;
    const depth = Math.max(this.rawAutomaton.heldDepth(), this.hexAutomaton.heldDepth());
    let cut = Math.max(0, n - depth);
    // Before the read, or failing closed, a trailing run could still become a candidate: hold it. A run that outgrows
    // the hold is never released in pieces: before the read it is
    // read for, once, as at true termination; failing closed it is replaced whole and its rest is
    // not written.
    let runOverflow = false;
    if ((!this.triggered && this.sources.candidateRuns === true) || this.failClosed) {
      const runStart = this.runs.trailingStart(n);
      if (this.failClosed && runStart < n - RUN_HOLD_MAX) {
        this.addRange(runStart, n);
        cut = n;
        runOverflow = true;
      } else {
        cut = Math.min(cut, runStart);
      }
    }
    // A trailing number could be (or end) a number-like spelling, which is replaced as a whole number token.
    if (this.numeric > 0) cut = Math.min(cut, Math.max(n - Math.min(this.numberRun, n), n - NUMBER_HOLD_MAX - this.numeric));
    // A number token longer than that hold, outside strings, while a number-like spelling is protected, cannot be kept
    // whole to decide on it: it is replaced whole now, and its further digits are not written (fail closed, review
    // R21-LONG-NUMBER-SUBSTRING: no number is written partly, so JSON stays parseable).
    let longNumber = false;
    if (this.numeric > 0 && !this.numberTail && this.numberRun > NUMBER_HOLD_MAX + this.numeric && this.numberRun <= n) {
      const runStart = n - this.numberRun;
      const probe = this.textJson.clone();
      this.work += runStart;
      probe.advance(text, 0, runStart);
      if (!probe.inString) {
        this.addRange(runStart, n);
        cut = n;
        longNumber = true;
      }
    }
    // An unfinished JSON escape at the end (a backslash, or \u with fewer than four digits) waits for its rest, so a match
    // never starts inside a half-written escape (at most 6 bytes; contract r5).
    if (this.scanJson.inString && (this.scanJson.escaped || this.scanJson.hex > 0) && this.scanJson.escapeAt >= 0) cut = Math.min(cut, this.scanJson.escapeAt);
    // Nor may the cut fall inside a JSON escape (a held start among a \u escape's digits): it moves to the escape's
    // backslash, so the escape is written whole or replaced whole, never half (contract r5). An escape open at the cut
    // began at most 6 characters before it, so only then is the text followed to the cut (charged: see work).
    if (cut > 0 && cut < n && openEscapeNear(text, cut)) {
      const atCut = this.textJson.clone();
      this.work += cut;
      atCut.advance(text, 0, cut);
      if (atCut.inString && (atCut.escaped || atCut.hex > 0) && atCut.escapeAt >= 0) cut = atCut.escapeAt;
    }
    // A marker partial at the end, after a protected start, is held with that start until the next text decides it.
    for (const { pos, depth } of this.pendingMarkers) if (pos <= n) cut = Math.min(cut, Math.max(0, pos - depth));
    // No protected range may cross the cut: the occurrences, and, failing closed, the candidate runs of the ORIGINAL
    // text, planned together as one merged list (reviews R26-HEAD-HELD-PREFIX-CUT-SPLITS-UNREADABLE-CANDIDATE,
    // R28-HEAD-KNOWN-CROSSING-MOVES-CUT-BACK-INTO-UNREADABLE-CANDIDATE: adjusting for one kind could reopen the other). The
    // merged ranges are disjoint, so at most one crosses, and moving the cut to either of its ends splits none. It is
    // held whole when it starts within twice the longest spelling of the end; a longer one is written now, replaced,
    // and the cut moves to its end, so held text stays bounded (review R28-HEAD-CANDIDATE-CUT-REPAIR-RETAINS-UNBOUNDED-HELD-TEXT;
    // the automaton goes on, so a spelling that started inside it is still found and held).
    let planned: readonly (readonly [number, number])[] = this.ranges;
    if (this.failClosed) {
      this.work += n;
      planned = mergeRanges(this.ranges, candidateRuns(text));
    }
    // Held text may become a placeholder, which is a marker head: a protected start of 4 or more bytes right before it is
    // held with it (not one inside a range ending there, which is replaced anyway), and that hold and the crossing rule are
    // applied until the cut is stable, within the held-text bound (review R32S4-SEC-INSERTED-MARKER-BYPASSES-THE-PROTECTED-
    // START-RULE: a write ending inside an occurrence held whole must not have written the start before it).
    const heldMax = Math.max(8192, 2 * this.longest);
    const floor = Math.max(0, n - 2 * Math.max(this.longest, CANDIDATE_RUN_MIN));
    let prime = "";
    for (;;) { if (this.work > this.workBudget()) break; // planning stops at the allowance: the write fails closed and its output is discarded (review R32S7-*-HOLD-WIDENING-DOES-NOT-STOP-AT-THE-WORK-ALLOWANCE)
      const before = cut;
      // Every protected start of 4+ bytes that ENDS in the held text and begins before the cut is held from its start (it
      // may end right before a later placeholder): one forward walk (differential fuzz, RL 1813: "2JJ" | "JJ" + value).
      // Bounded: only for a held region of at most HELD_REACH_MAX bytes; a longer one keeps the rule at the cut, exactly: the
      // start ending there followed back up to one spelling's length (review R32S6-SEC-LONG-START-ESCAPES-BOTH-BOUNDED-RELEASE-CHECKS).
      if (cut > 0 && cut < n && n - cut <= Math.min(heldMax, HELD_REACH_MAX) && !rangeEndsAt(planned, cut)) cut = Math.min(cut, this.heldStartReach(text, cut, n));
      else if (cut > 0 && cut < n && n - cut <= heldMax && !rangeEndsAt(planned, cut)) {
        const depth = this.startDepthBefore(text, cut, 0);
        if (depth >= TERMINAL_GLUED_PREFIX_MIN) cut -= depth;
      }
      const crossing = crossingOf(planned, cut);
      if (crossing !== undefined) {
        if (crossing[0] >= floor) cut = crossing[0];
        else {
          cut = crossing[1];
          prime = text.slice(Math.max(0, cut - this.longest), cut);
          break;
        }
      }
      this.work += 1;
      if (cut === before) break;
    }
    // What the hold could not keep (the held-text bound) is not released as a protected start a later placeholder could
    // follow: a start of 4+ bytes right before the cut, or a shorter one that continues into the held text to 4+ bytes,
    // is replaced now (review R32S5-*-HOLD-LIMIT-RELEASES-A-START-BEFORE-A-LATER-PLACEHOLDER).
    if (cut > 0 && cut < n && this.work <= this.workBudget() && !rangeEndsAt(planned, cut) && crossingOf(planned, cut) === undefined) {
      const released = this.releasedStartBefore(text, cut, n);
      if (released < 0) this.work = Math.max(this.work, this.workBudget() + 1); // fails closed as too-much-work on return
      else if (released < cut) this.ranges = mergeRanges(this.ranges, [[released, cut]]);
    }
    this.work += this.ranges.length; if (!this.workFailed && this.work > this.workBudget()) return this.sources.placeholder; // past the allowance the write fails closed (failWork) and its output is discarded: nothing more is planned or emitted
    const out = this.emit(text, cut, text.slice(cut));
    if (this.withholding) {
      // A JSON-mode replacement failed closed: nothing more of this stream is written.
      this.held = "";
      this.ranges = [];
      this.withheldWritten = true;
      return out;
    }
    if (longNumber) this.numberTail = true;
    // Only once its placeholder is written: a hold that kept the run back keeps it whole, with its range (review
    // R24-OPS-RUN-TAIL-ARMED-BEFORE-REPLACEMENT).
    if (runOverflow && cut === n) this.runTail = true;
    this.scanJson.shift(cut);
    this.held = text.slice(cut);
    if (this.pendingMarkers.length > 0) {
      this.pendingMarkers = this.pendingMarkers.map(({ pos, depth }) => ({ pos: pos - cut, depth: pos - depth >= cut ? depth : pos > cut ? this.startDepthBefore(text, pos, cut) : 0 })).filter(({ pos, depth }) => depth >= TERMINAL_GLUED_PREFIX_MIN && pos - depth >= 0); // a head still held keeps the protected start that remains held before it, even when a longer start crossed the cut (review R32S9-SEC-RANGE-CUT-DROPS-A-STILL-LIVE-PARTIAL-MARKER)
    }
    // The prime stays while a start that began before the held text is still open.
    this.prime = prime !== "" ? prime : depth > n ? this.prime : "";
    this.ranges = this.ranges.filter(([start]) => start >= cut).map(([start, end]) => [start - cut, end - cut]);
    return out;
  }

  /** Whether any trigger occurred in the last scan. */
  private triggerSeen = false;
  /**
   * The text consumed (replaced) right before the held text whose end may start a spelling the held text continues
   * (after a pending start, or a long chain written now): fed to a rebuilt automaton first. At most twice the longest
   * spelling.
   */
  private prime = "";
  /** From prefixStart: the length of a start that began before the held text (0 when none). */
  private openDepth = 0;

  /** The pending start for a held text whose start of a spelling is at `start` (`depth` long when it began before it). */
  private pendingStart(text: string, start: number, depth: number): string {
    // A start that began before the held text is pending whole (from the prime), so its continuation is followed.
    return start === 0 && depth > text.length ? (this.prime + text).slice(-depth) : text.slice(start);
  }

  /** Starts the automata over from `text` (consumed, not written), so what follows is matched in its context. */
  private primeWith(text: string): void {
    this.rawAutomaton.reset();
    this.hexAutomaton.reset();
    this.ranges = [];
    this.numberRun = 0;
    this.prime = text;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      this.rawAutomaton.step(code);
      this.hexAutomaton.step(foldHex(code));
    }
  }

  /**
   * Feeds `text[from..]` to the automata (and `text[runsFrom..]` to the run scanner), adding every occurrence to the
   * ranges. From 0, the automata and ranges start over. False when there were more than OUTPUT_MASK_MATCHES_MAX
   * occurrences (the automata are still fed to the end).
   */
  private scan(text: string, from: number, runsFrom: number, restart = false): boolean {
    if (restart) {
      this.rawAutomaton.reset();
      this.hexAutomaton.reset();
      this.ranges = [];
      this.numberRun = 0;
      this.scanJson = this.textJson.clone();
      // What was consumed right before the held text (a replaced start) still starts what the held text continues.
      this.work += this.prime.length;
      for (let index = 0; index < this.prime.length; index += 1) {
        const code = this.prime.charCodeAt(index);
        this.rawAutomaton.step(code);
        this.hexAutomaton.step(foldHex(code));
      }
    }
    this.triggerSeen = false;
    if (restart) this.pendingMarkers = [];
    // Markers left partial at the end of the last text are decided now that more has come (see MARKER_HEADS), every one:
    // overlapping candidates (a spelling holding marker bytes itself) are kept apart (review R31-OPS-OVERLAPPING-PARTIAL-
    // MARKERS-LOSE-THE-EARLIER-HEAD). They lie in the last MARKER_HEAD_MAX - 1 bytes, so there are at most that many.
    if (this.pendingMarkers.length > 0) {
      const decided: [number, number][] = [];
      this.pendingMarkers = this.pendingMarkers.filter(({ pos, depth }) => {
        if (pos >= from) return true;
        this.work += MARKER_HEAD_MAX;
        const state = markerAt(text, pos);
        if (state === "full") decided.push([Math.max(0, pos - depth), pos]);
        return state === "partial";
      });
      if (decided.length > 0) this.ranges = mergeRanges(this.ranges, decided);
    }
    // Occurrences counted are verified protected ones, each once (review R21-MATCH-GUARD-COUNTS-REJECTED); checking the
    // percent view's candidates has its own budget, linear in the write, so near misses never fail a write but a
    // pathological flood of them cannot cost more than that.
    let count = 0;
    // Charged to the stream's meter (see work): one write gets no allowance of its own.
    const workMax = this.workBudget();
    const raw = this.rawAutomaton;
    const hex = this.hexAutomaton;
    const rawDepths = new Set<number>();
    for (let index = from; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      // A protected start (4 bytes or more) right before a redaction marker is itself protected:
      // whatever cut a spelling and left
      // its start next to a marker, the start is replaced here. Decided before this character is fed (the automaton's
      // state is the text right before the marker).
      // Skipped once this write has failed (past the occurrence bound or the work allowance), like the matching below.
      if ((code === 91 || code === 60 || code === 42 || code === 226 || code === 46) && count <= OUTPUT_MASK_MATCHES_MAX && this.work <= workMax) {
        this.work += MARKER_HEAD_MAX;
        const state = markerAt(text, index);
        if (state !== undefined) {
          const depth = this.protectedStartDepth(text, index);
          if (depth >= TERMINAL_GLUED_PREFIX_MIN) {
            if (state === "full") {
              const start = Math.max(0, index - depth);
              const last = this.ranges[this.ranges.length - 1];
              // A whole occurrence ending here was counted already (review R32-OPS-COMPLETE-MATCH-BEFORE-MARKER-IS-COUNTED-TWICE).
              if (last === undefined || last[0] > start || last[1] < index) count += 1;
              // Amortised: every earlier range ends at or before this index (review R31-*-MARKER-RANGE-MERGING).
              this.addRange(start, index);
            } else this.pendingMarkers.push({ pos: index, depth });
          }
        }
      }
      if (index >= runsFrom) this.runs.feed(code);
      this.numberRun = isNumberChar(code) ? this.numberRun + 1 : 0;
      this.scanJson.step(code, index);
      const rawState = raw.step(code);
      const hexState = hex.step(code >= 65 && code <= 70 ? code + 32 : code);
      this.work += 1;
      if (count > OUTPUT_MASK_MATCHES_MAX || this.work > workMax) continue;
      const end = index + 1;
      rawDepths.clear();
      for (let node = raw.endLink[rawState]!; node !== 0; node = raw.endLink[raw.fail[node]!]!) {
        this.work += 1;
        const kind = raw.kind[node]!;
        if ((kind & SPELLING) !== 0) {
          count += 1;
          rawDepths.add(raw.depth[node]!);
          this.addRange(end - raw.depth[node]!, end);
        }
        if ((kind & TRIGGER) !== 0) this.triggerSeen = true;
      }
      for (let node = hex.endLink[hexState]!; node !== 0; node = hex.endLink[hex.fail[node]!]!) {
        this.work += 1;
        const depth = hex.depth[node]!;
        // The same occurrence already found exactly (a percent spelling as it is) is not counted again, but a trigger
        // there is still checked (review R23-HEX-DEDUPE-DROPS-A-READ-TRIGGER).
        const duplicate = rawDepths.has(depth);
        const start = end - depth;
        // A match that started in the prime (what was replaced right before) is checked there too (review
        // OPS-PERCENT-PRIME-CROSSING); its range starts at the held text's start.
        if (start < -this.prime.length) continue;
        let spelled = false;
        // An occurrence already found exactly, at a state with no trigger, has nothing left to check here (review
        // R32S4-OPS-FOLDED-DUPLICATE-PATTERN-VISITS-ARE-UNMETERED); otherwise every original visited is charged.
        if (duplicate && (hex.kind[node]! & TRIGGER) === 0) continue;
        for (const [original, kind] of hex.originals[node] ?? []) {
          this.work += 1;
          if (duplicate && (kind & TRIGGER) === 0) continue;
          // Charged by the bytes actually compared (a near miss stops at its first difference; review
          // R24-NEAR-MISS-WORK-BUDGET).
          // Across the prime too, by the bytes compared (a miss there was charged as one byte before).
          const compared = start >= 0 ? relativeCompare(original, text, start) : relativeCompareAcross(original, this.prime, text, start);
          this.work += compared < 0 ? -compared : compared;
          if (compared !== original.length) continue;
          if ((kind & SPELLING) !== 0) spelled = true;
          if ((kind & TRIGGER) !== 0) this.triggerSeen = true;
        }
        if (spelled && !duplicate) {
          count += 1;
          this.addRange(start, end);
        }
      }
    }
    return count <= OUTPUT_MASK_MATCHES_MAX && this.work <= workMax;
  }

  /** Markers partial at the end of the text, each after a protected start of `depth` bytes ending at `pos` (see MARKER_HEADS). */
  private pendingMarkers: { readonly pos: number; readonly depth: number }[] = [];

  /**
   * The length of the longest protected start (a proper prefix of a spelling: exactly, or a percent spelling with its own
   * escapes' hex in either case) that ends right before `index`, from the automata's state there.
   */
  private protectedStartDepth(text: string, index: number): number {
    return this.depthFromStates(text, index, this.rawAutomaton.state, this.hexAutomaton.state);
  }

  /**
   * The protected start ending right before `at`, found from scratch over `text[floor, at)` (the masker's own placeholder
   * is a marker head: review R32S4-SEC-INSERTED-MARKER-BYPASSES-THE-PROTECTED-START-RULE). Charged by the bytes walked.
   */
  private startDepthBefore(text: string, at: number, floor: number): number {
    const raw = this.rawAutomaton;
    const hex = this.hexAutomaton;
    const from = Math.max(floor, at - Math.max(this.longest, 1));
    let rawState = 0;
    let hexState = 0;
    for (let index = from; index < at; index += 1) {
      const code = text.charCodeAt(index);
      rawState = raw.stepFrom(rawState, code);
      hexState = hex.stepFrom(hexState, code >= 65 && code <= 70 ? code + 32 : code);
    }
    this.work += at - from;
    return Math.min(this.depthFromStates(text, at, rawState, hexState), at - from);
  }

  /**
   * Where a protected start that would be released at `cut` begins: one of 4+ bytes ending at the cut, or a shorter one
   * there that continues into the held text to 4+ bytes (followed from its own start, so the walk is at most one spelling
   * long); `cut` when there is none.
   */
  private releasedStartBefore(text: string, cut: number, n: number): number {
    // Exact, not a fixed window (review R32S6-SEC-LONG-START-ESCAPES-BOTH-BOUNDED-RELEASE-CHECKS): the longest protected
    // start ending at the cut, followed back up to one spelling's length (startDepthBefore, charged by the bytes walked).
    const depth = this.startDepthBefore(text, cut, 0);
    // What the replacement leaves right before its placeholder is emit's widening to decide (a run of starts, each ending
    // where the next begins, is followed there within the allowance; past it the write fails closed as too-much-work).
    if (depth >= TERMINAL_GLUED_PREFIX_MIN) return cut - depth;
    // A shorter start there that continues into the held text to 4+ bytes: its first 4 bytes start a spelling, exactly or
    // as a percent spelling with its own escapes' hex digits in either case, as everywhere else (review R32S6-SEC-RELEASED-
    // SHORT-PERCENT-START-IS-FOLLOWED-RAW-ONLY, R32S6-OPS-RELEASED-SHORT-START-FOLLOWS-RAW-ONLY-AND-LEAKS-PERCENT-PREFIX).
    for (let short = Math.min(cut, TERMINAL_GLUED_PREFIX_MIN - 1); short >= 1; short -= 1) {
      const from = cut - short;
      if (from + TERMINAL_GLUED_PREFIX_MIN > n) continue;
      if (startsSpellingAt(this.rawAutomaton, this.percent, text, from, (cost) => { this.work += cost; })) return from;
    }
    // A start that cannot reach 4 bytes within the text is released: if a placeholder later follows it, what it leaves
    // before that placeholder is under 4 bytes (the marker rule's floor). The fixed window that bounded this walk before
    // (64 bytes) is gone; a run of starts too long to follow fails closed in emit's widening instead, at the allowance.
    this.work += 1;
    return cut;
  }

  /** The earliest start before `cut` of a protected start of 4 or more bytes ending anywhere in `text[cut, n]` (else `cut`). */
  private heldStartReach(text: string, cut: number, n: number): number {
    const raw = this.rawAutomaton;
    const hex = this.hexAutomaton;
    const from = Math.max(0, cut - Math.max(this.longest, 1));
    let rawState = 0;
    let hexState = 0;
    let best = cut;
    for (let index = from; index <= n; index += 1) {
      if (index >= cut) {
        const depth = Math.min(this.depthFromStates(text, index, rawState, hexState), index - from);
        if (depth >= TERMINAL_GLUED_PREFIX_MIN && index - depth < best) best = index - depth;
      }
      if (index === n) break;
      const code = text.charCodeAt(index);
      rawState = raw.stepFrom(rawState, code);
      hexState = hex.stepFrom(hexState, code >= 65 && code <= 70 ? code + 32 : code);
      this.work += 1;
    }
    return best;
  }

  private depthFromStates(text: string, index: number, rawState: number, hexState: number): number {
    // Starts of SPELLINGS only: a trigger (a command-line segment) is not protected (review R31-*-ARGV-TRIGGER).
    const raw = this.rawAutomaton;
    let best = raw.depth[raw.spellingPrefixLink[rawState]!]!;
    const hex = this.hexAutomaton;
    const workMax = this.workBudget();
    for (let node = hex.spellingPrefixLink[hexState]!; node !== 0; node = hex.spellingPrefixLink[hex.fail[node]!]!) {
      const depth = hex.depth[node]!;
      if (depth <= best) break;
      const at = index - depth;
      this.work += 1;
      // A start that began before the text (in what was consumed) counts, failing closed.
      if (at < 0) return depth;
      // Every pattern tried is charged by the bytes it compared, and the search stops at the allowance (the write then
      // fails closed as too-much-work): review R31-OPS-PERCENT-MARKER-PREFIX-PROBES-UNDERCOUNT-COMPARISONS.
      for (const pattern of this.percent) {
        // Every pattern visited is charged, also one too short to be tried (review R32-*-SHORT-PERCENT-PATTERN-VISITS).
        this.work += 1;
        if (this.work > workMax) return best;
        if (pattern.length <= depth) continue;
        const compared = relativePrefixCompare(pattern, text, at, depth);
        this.work += compared < 0 ? -compared : compared;
        if (compared === depth) return depth;
      }
    }
    return best;
  }

  /** Adds an occurrence, merging it with the occurrences it overlaps (they end no later, so they are at the tail). */
  private addRange(start: number, end: number): void {
    // A spelling that started before the held text began inside a replaced range (see pushText): from the held start.
    if (start < 0) start = 0;
    const ranges = this.ranges;
    while (ranges.length > 0 && ranges[ranges.length - 1]![1] > start) {
      const [top, topEnd] = ranges.pop()!;
      if (top < start) start = top;
      if (topEnd > end) end = topEnd;
    }
    ranges.push([start, end]);
  }

  /** The range that crosses `cut` (starts before it and ends after it), if any. */
  private crossing(cut: number): readonly [number, number] | undefined {
    for (let index = this.ranges.length - 1; index >= 0; index -= 1) {
      const range = this.ranges[index]!;
      if (range[1] <= cut) return undefined;
      if (range[0] < cut) return range;
    }
    return undefined;
  }

  /**
   * Writes `text` now as one placeholder (more than OUTPUT_MASK_MATCHES_MAX occurrences in it): the stream fails closed
   * (`failure`). A start of a spelling at its end stays pending, so a later write that completes it is not written, and
   * one that does not is written as usual. A final newline is kept.
   */
  private replaceWhole(text: string): string {
    const n = text.length;
    const depth = Math.max(this.rawAutomaton.heldDepth(), this.hexAutomaton.heldDepth());
    const start = Math.max(0, n - depth);
    // The stream's work past its allowance is its own regime (see work); else the occurrence bound.
    this.fail(this.work > this.workBudget() ? "too-much-work" : "too-many-matches");
    this.held = "";
    this.work += n;
    if (this.withholding) {
      // JSON mode (fail withholds): this placeholder is the one written; nothing follows (review
      // R25-JSON-WORK-FAILURE-EMITS-A-SECOND-PLACEHOLDER-LATER).
      this.withheldWritten = true;
      this.pending = undefined;
      this.resetMatching();
      return this.sources.placeholder;
    }
    const newline = start === n && text.endsWith("\n") ? 1 : 0;
    this.consume(text, 0, n - newline);
    // A bare placeholder: a document in this write is withheld, never shown as valid output (fi-security (b)).
    let out = this.sources.placeholder;
    if (newline === 1) out += this.copy(text, n - 1, n);
    this.endedReplaced = newline === 0;
    if (start < n) this.pending = { text: this.pendingStart(text, start, depth), replaced: true };
    this.resetMatching();
    return out;
  }

  /** Spellings too large to admit (OUTPUT_MASK_MAX_TOTAL): the stream's output is withheld, one placeholder in all. */
  private withhold(piece: string): string {
    this.held = "";
    this.pending = undefined;
    if (piece === "" || this.withheldWritten) return "";
    this.withheldWritten = true;
    return this.sources.placeholder;
  }

  private fail(failure: OutputMaskFailure): void {
    // A document that failed closed is not continued: in JSON mode every failure withholds what follows.
    if (this.sources.jsonMode === true) this.withholding = true;
    if (this.failed === failure || this.failed === "too-large") return;
    this.failed = failure;
    try {
      if (failureListener !== undefined) failureListener(failure); else warnLibraryMaskFailure(failure);
    } catch {
      // Told best-effort; the stream has already failed closed.
    }
  }

  /** Whether text held at the end of the stream, before the read, could start a saved key or a command-line run (see flush). */
  private endNeedsRead(n: number): boolean {
    if (this.runs.trailingStart(n) < n) return true;
    for (const automaton of [this.rawAutomaton, this.hexAutomaton]) {
      for (let node = automaton.prefixLink[automaton.state]!; node !== 0; node = automaton.prefixLink[automaton.fail[node]!]!) {
        this.work += 1;
        if ((automaton.through[node]! & TRIGGER) !== 0) return true;
      }
    }
    return false;
  }

  /**
   * `piece` after a flush that left {@link pending} at the end. The longest part of `piece` that continues a protected
   * spelling starting with the pending text is not written (when the pending start was written as it is, the placeholder
   * is written once in its place); what follows it is returned in `rest` to be masked as usual, so unrelated output after
   * a continuation that diverges is kept. When all of `piece` continues it, `rest` is undefined and it stays pending, so
   * a further write can still complete it.
   */
  private afterPending(piece: string): { readonly out: string; readonly rest: string | undefined } {
    const { text: start, replaced, run, numeric, runWhole: carriedRunWhole } = this.pending!;
    const unreleased = this.pending!.unreleased ?? 0;
    // The spellings the pending start begins, found once per start and narrowed by each write, so a long start continued
    // one byte at a time is compared once per byte (review OPS-PENDING-PREFIX-QUADRATIC).
    const meter = { units: 0 };
    const candidates = run === true ? { raw: [], percent: [] } : this.pending!.candidates ?? candidatesFor(this.raw, this.percent, start, meter);
    this.pending = undefined;
    const joined = start + piece;
    /** The bytes of `start` already consumed (written, or replaced by a placeholder). */
    const consumedBefore = start.length - unreleased;
    const followed = follow(candidates, start.length, joined, meter);
    this.work += meter.units;
    const common = followed.common;
    let runEnd = start.length;
    // Failing closed, whether the pending start is all one run: carried in the pending state once known, so a start
    // continued a byte at a time is not scanned again (review R25-OPS-NUMERIC-PENDING-RESCANS-UNCHARGED, its run scan).
    let runWhole = run === true;
    if (!runWhole && replaced && this.failClosed) {
      // Read from the record captured above: this.pending is already cleared here (review R25-HEAD-RUNWHOLE-READS-CLEARED-PENDING).
      if (carriedRunWhole !== undefined) runWhole = carriedRunWhole;
      else {
        this.work += start.length;
        runWhole = trailingRunStart(start) === 0;
      }
    }
    if (replaced && runWhole) {
      // The placeholder stood for a run (failing closed): the rest of that run is not written.
      while (runEnd < joined.length && inRun(joined, runEnd, true)) runEnd += 1;
      this.work += runEnd - start.length;
    }
    if (!replaced && Math.max(common, runEnd) < TERMINAL_GLUED_PREFIX_MIN) {
      // An exempt start (written as it is) and what follows it are still under 4 bytes of a spelling (fi-security):
      // a write that only continues it is held, so the exposed start never grows; one that diverges is ordinary text and
      // is written whole, with the held bytes before it.
      if (common === joined.length) {
        this.pending = { text: joined, replaced: false, unreleased: unreleased + piece.length, candidates: followed.still };
        return { out: "", rest: undefined };
      }
      if (this.overPrimeBudget(consumedBefore)) return { out: this.withhold(joined.slice(consumedBefore)), rest: undefined };
      this.primeWith(start.slice(0, consumedBefore));
      return { out: "", rest: joined.slice(consumedBefore) };
    }
    const consumed = Math.max(common, runEnd);
    if (consumed === start.length) {
      if (this.overPrimeBudget(consumedBefore)) return { out: this.withhold(joined.slice(consumedBefore)), rest: undefined };
      this.primeWith(start.slice(0, consumedBefore));
      return { out: "", rest: joined.slice(consumedBefore) };
    }
    // The continuation is not written: the placeholder (written at the end, or now for an exempt start) stands for it.
    let out = "";
    if (!replaced) out = this.sources.placeholder;
    // A number token replaced (quoted) at the end goes on: its further digits are that token's, consumed as numberTail
    // consumes them (review R24-HEAD-NUMERIC-PENDING-CONTINUATION-FAILS-NORMAL-JSON). Its provenance is carried in the
    // pending state, so only the new bytes are checked (review R25-OPS-NUMERIC-PENDING-RESCANS-UNCHARGED).
    this.work += consumed - consumedBefore;
    const numberGoesOn = numeric === true && this.numberTail && allNumberChars(joined, consumedBefore, consumed);
    if (this.sources.jsonMode === true && !numberGoesOn && (this.sources.jsonFragment === true || !insideOneString(this.textJson, joined, consumedBefore, consumed))) {
      this.consume(joined, consumedBefore, consumed);
      this.fail("unparseable-json");
      this.withheldWritten = true;
      this.pending = undefined;
      return { out: replaced ? "" : out, rest: undefined };
    }
    this.consume(joined, consumedBefore, consumed);
    this.endedReplaced = true;
    if (consumed === joined.length) {
      // Still continuing: the start of a known spelling is kept (at most that spelling's length); a run, only as its
      // last two characters (enough for an escape's context), so the state stays bounded.
      // Still all one run when the start was and every new character (and the start's last, whose place can depend on
      // the next) is in it.
      const stillRun = this.failClosed && runWhole && allInRun(joined, Math.max(0, start.length - 1), joined.length);
      if (this.failClosed) this.work += joined.length - start.length + 1;
      this.pending = common === joined.length && joined.length <= this.longest
        ? { text: joined, replaced: true, candidates: followed.still, ...(numberGoesOn ? { numeric: true } : {}), ...(this.failClosed ? { runWhole: stillRun } : {}) }
        : { text: joined.slice(-2), replaced: true, run: true };
      return { out, rest: undefined };
    }
    // What follows is matched in the context of what was not written (a spelling that started there and goes on is
    // still found).
    const context = joined.slice(Math.max(0, consumed - 2 * this.longest), consumed);
    if (this.overPrimeBudget(context.length)) {
      if (out === "") return { out: this.withhold(joined.slice(consumed)), rest: undefined };
      this.withheldWritten = true;
      return { out, rest: undefined };
    }
    this.primeWith(context);
    return { out, rest: joined.slice(consumed) };
  }

  /**
   * The stream's work meter. One unit for each
   * byte fed to the automata (prime and restart replays included), each state visited on a link chain, each byte
   * compared verifying a percent match, a held start or a pending start's candidates, and each byte JSON probes pass over
   * in a write (four per byte written). The allowance is the stream's, not each write's: 256 per byte pushed, plus 4 MiB.
   * Past it the stream fails closed (too-much-work): that write is one placeholder and what follows is withheld, so
   * no pattern of writes (one byte at a time after the end, say) gets more work than that.
   *
   */
  private work = 0;
  private pushed = 0;

  private workBudget(): number {
    return 256 * this.pushed + (1 << 22);
  }

  /**
   * Past the allowance, and not already failed for it: checked after every call, also when a JSON-mode failure in the
   * same call has started withholding, so that call's output cannot pass on the strength of a different failure
   * (review R26-OPS-JSON-FAILURE-BYPASSES-EXCEEDED-WORK-METER).
   */
  private overWork(): boolean {
    return !this.workFailed && this.work > this.workBudget();
  }

  /** Set once failWork has put the stream into the work regime's closed failure (withholding from there on). */
  private workFailed = false;

  /** Charges `length` replayed bytes; true (the stream failed closed) when that is past the allowance. */
  private overPrimeBudget(length: number): boolean {
    this.work += length;
    if (this.work <= this.workBudget()) return false;
    this.withholding = true;
    this.fail("too-much-work");
    return true;
  }

  /**
   * Past the allowance: what this call computed is not written; one placeholder (when there was output and no earlier
   * call wrote the stream's placeholder), then nothing.
   */
  private failWork(output: boolean, wroteBefore: boolean): string {
    this.workFailed = true;
    this.withholding = true;
    this.fail("too-much-work");
    this.held = "";
    this.pending = undefined;
    if (!output || wroteBefore) return "";
    this.withheldWritten = true;
    return this.sources.placeholder;
  }

  /** Reads the gated spellings (and whether to fail closed), remembering the version they were read at. */
  private load(): void {
    this.triggered = true;
    this.version = this.sources.gatedVersion?.();
    this.adopt(spellingSet([...this.sources.always, ...this.sources.gated()]));
    this.failClosed = this.sources.gatedFailClosed?.() ?? false;
    this.index();
  }

  private adopt(set: SpellingSet): void {
    this.raw = set.raw;
    this.percent = set.percent;
    this.continuations = set.continuations;
    this.total = set.total;
  }

  /** The bytes of every spelling given (see OUTPUT_MASK_MAX_TOTAL). */
  private total = 0;

  /**
   * Rebuilds the automata over the spellings (and, before the read, the triggers); the longest spelling. Spellings too
   * large to admit fail the stream closed.
   */
  private index(): void {
    const triggers = this.triggered ? [] : this.rawTriggers;
    const percentTriggers = this.triggered ? [] : this.percentTriggers;
    let total = this.total;
    for (const pattern of triggers) total += pattern.length;
    if (total > OUTPUT_MASK_MAX_TOTAL) {
      // Withheld whatever failed before (review R23-OPS-ADMISSION-FAILURE-AFTER-MATCH-FAILURE): no empty matcher serves.
      this.rawAutomaton = new Automaton([]);
      this.hexAutomaton = new Automaton([]);
      this.withholding = true;
      this.fail("too-large");
      return;
    }
    // A protected spelling that holds the placeholder, ends with a start of it or begins with an end of it could be
    // completed by the masker's own replacement (review R32S3-SEC-REPLACEMENT-PLACEHOLDER-SYNTHESIZES-A-PROTECTED-SPELLING):
    // nothing of this stream is written then (closed failure "masking-error", N5).
    this.work += this.raw.length + this.percent.length;
    if (this.raw.some((pattern) => overlapsPlaceholder(pattern, this.sources.placeholder)) || this.percent.some((pattern) => overlapsPlaceholder(pattern, this.sources.placeholder))) {
      this.rawAutomaton = new Automaton([]);
      this.hexAutomaton = new Automaton([]);
      this.withholding = true;
      this.fail("masking-error");
      return;
    }
    const kindOf = (pattern: string): number => SPELLING | (this.continuations.has(pattern) ? CONTINUATION : 0);
    this.rawAutomaton = new Automaton([
      ...this.raw.map((pattern) => ({ key: pattern, kind: kindOf(pattern) })),
      ...triggers.map((pattern) => ({ key: pattern, kind: TRIGGER }))
    ]);
    this.hexAutomaton = new Automaton([
      ...this.percent.map((pattern) => ({ key: lowerHexLetters(pattern), kind: kindOf(pattern), original: pattern })),
      ...percentTriggers.map((pattern) => ({ key: lowerHexLetters(pattern), kind: TRIGGER, original: pattern }))
    ]);
    this.longest = Math.max(0, ...this.raw.map((pattern) => pattern.length), ...triggers.map((pattern) => pattern.length));
    // Recomputed at every read: a saved key may bring a quote in (review R24-HEAD-SYNTHESIZED-QUOTE-RELEASES-PROTECTED-PREFIX).
    // Before the read, or with a store that could not be read, the set is not known whole: never quote-free (fi-security).
    this.quoteFree = this.triggered && !this.failClosed && !this.raw.some((pattern) => pattern.includes('"')) && !this.percent.some((pattern) => pattern.includes('"'));
    this.numeric = Math.max(0, ...this.raw.filter(isNumberLike).map((pattern) => pattern.length));
    this.ranges = [];
  }

  private resetMatching(): void {
    this.rawAutomaton.reset();
    this.hexAutomaton.reset();
    this.ranges = [];
    this.prime = "";
    this.numberRun = 0;
    this.runs.reset(); this.pendingMarkers = []; // partial markers of discarded text go with it (review R32S7-SEC-PARTIAL-MARKERS-SURVIVE-A-DISCARDED-WRITE)
  }

  /**
   * The earliest index from which the held text's tail is a proper prefix of a spelling (exactly, or a percent spelling
   * with its own escapes' hex in either case) or, before the read, of a trigger. At the end (`atBoundary`), a start
   * shorter than TERMINAL_GLUED_PREFIX_MIN right after a letter or digit is skipped (a word's last letters), unless it
   * follows a replaced spelling or starts a later segment of a long spelling.
   */
  private prefixStart(text: string, atBoundary: boolean, ends: ReadonlySet<number>): number {
    const n = text.length;
    let best = n;
    this.openDepth = 0;
    for (const [automaton, relative] of [[this.rawAutomaton, false], [this.hexAutomaton, true]] as const) {
      for (let node = automaton.prefixLink[automaton.state]!; node !== 0; node = automaton.prefixLink[automaton.fail[node]!]!) {
        this.work += 1;
        // Past the allowance the stream fails closed (see work): the whole held text counts as a start meanwhile.
        if (this.work > this.workBudget()) return 0;
        const depth = automaton.depth[node]!;
        // A start before the held text began inside a replaced range (pushText): the whole held text continues it.
        if (depth > n) {
          // The percent view's start began in the prime: checked there with the escapes' case rule before it counts
          // (review R23-PRIMED-FOLDED-NEAR-MISS), else the next shorter start is tried.
          if (relative && !this.isPercentPrefixAcross(text, depth)) continue;
          best = 0;
          this.openDepth = Math.max(this.openDepth, depth);
          break;
        }
        const at = n - depth;
        if (relative && !this.isPercentPrefix(text, at)) continue;
        // No end exemption where a later segment of a long spelling passes, even if another spelling shares the prefix
        // (fi-security (a); review R21-LATER-SEGMENT-SHARED-PREFIX).
        const exemptable = (automaton.through[node]! & CONTINUATION) === 0;
        const afterReplaced = ends.has(at) || (at === 0 && this.endedReplaced);
        if (atBoundary && exemptable && depth < TERMINAL_GLUED_PREFIX_MIN && !afterReplaced && isLetterOrDigit(at > 0 ? text.charCodeAt(at - 1) : this.context.charCodeAt(this.context.length - 1))) continue;
        if (at < best) best = at;
        break;
      }
    }
    return best;
  }

  /** Whether the last `depth` characters of the prime and `text` start a percent spelling (escapes' hex in either case). */
  private isPercentPrefixAcross(text: string, depth: number): boolean {
    this.work += this.prime.length + text.length;
    const joined = this.prime + text;
    if (depth > joined.length) return true; // what came before the prime is gone: count it (fail closed)
    return this.isPercentPrefix(joined, joined.length - depth);
  }

  /** Whether `text[at..]` starts a percent spelling (or trigger) with its own escapes' hex in either case. */
  private isPercentPrefix(text: string, at: number): boolean {
    const length = text.length - at;
    const workMax = this.workBudget();
    // Every pattern visited is charged, also one too short to be tried, and the search stops at the allowance (counted
    // as a start: fail closed; the call then fails as too-much-work): review R32S2-*-TERMINAL-PERCENT-PROBES.
    for (const list of this.triggered ? [this.percent] : [this.percent, this.percentTriggers]) {
      for (const pattern of list) {
        this.work += 1;
        if (this.work > workMax) return true;
        if (pattern.length <= length) continue;
        let index = 0;
        while (index < length && sameAt(pattern, index, text.charCodeAt(at + index))) index += 1;
        this.work += index;
        if (index === length) return true;
      }
    }
    return false;
  }

  /**
   * Writes `text[0, cut)` with each range in it replaced by the placeholder (`after` is the text after it, for a
   * number's next character). The masker writes no byte that is not in the text, except the placeholder and the two
   * quotes around a whole number token it replaced in a JSON value position, written only when no protected spelling
   * holds a quote (fw107b r25, contract r5: no JSON repair bytes, and a byte no spelling holds can be no part of one or
   * of its start). A match is widened to the whole JSON
   * escape it starts in, and a number-like match outside strings to its whole number token. Failing closed, every
   * candidate run in it is masked too. Advances the consumed state.
   */
  private emit(text: string, cut: number, after: string, final = false): string {
    if (cut === 0) return "";
    // The JSON probes below pass over what is written a few times (see work).
    this.work += 4 * cut;
    // The JSON state where this output starts (the output's string state matches the text's: no repair bytes are written).
    const startJson = this.textJson.clone();
    let out = "";
    let from = 0;
    let lastEnd = -1;
    // The rest of a number token whose start was replaced before (this write or the last end) is part of that
    // placeholder: its digits are not written.
    if (this.numberTail) {
      while (from < cut && isNumberChar(text.charCodeAt(from))) from += 1;
      this.consume(text, 0, from);
      if (from < cut) this.numberTail = false;
      if (from > 0) lastEnd = from;
    }
    // Failing closed, the rest of a run replaced because it outgrew the hold is part of that placeholder: a run by the
    // same rule as the hold's (inRun, with the character before it from what was consumed), and through any JSON escape
    // left open, across writes (review R24-OPS-OVERFLOW-RUN-TAIL-DROPS-ESCAPE). In JSON mode it must stay inside the
    // string it began in; a run that leaves it fails closed.
    if (this.runTail) {
      const before = from;
      const probe = this.textJson.clone();
      let previous = this.context === "" ? -1 : this.context.charCodeAt(this.context.length - 1);
      let left = !probe.inString;
      while (from < cut) {
        const code = text.charCodeAt(from);
        const open = probe.inString && (probe.escaped || probe.hex > 0);
        if (code === 10 || (!open && !inRunCodes(previous, code, from + 1 < text.length ? text.charCodeAt(from + 1) : -1, false))) break;
        probe.step(code, from);
        if (!probe.inString) left = true;
        previous = code;
        from += 1;
      }
      this.consume(text, before, from);
      if (from < cut) this.runTail = false;
      if (from > before) lastEnd = from;
      if (this.sources.jsonMode === true && from > before && left) {
        this.fail("unparseable-json");
        return out;
      }
    }
    // Failing closed, candidate runs are found in the ORIGINAL text and merged with the protected ranges before anything
    // is replaced, so a known value inside a run cannot split it into fragments too short to count (review
    // R26-KNOWN-MATCH-SPLITS-UNREADABLE-CANDIDATE); each merged range goes through the same JSON-mode check.
    const ranges = this.failClosed ? mergeRanges(this.ranges, candidateRuns(text.slice(0, cut)).filter(([, end]) => end > from)) : this.ranges;
    for (const [rangeStart, rangeEnd] of ranges) {
      if (rangeEnd > cut) break;
      if (rangeEnd <= from) continue;
      let start = Math.max(rangeStart, from);
      let end = rangeEnd;
      let tail = false;
      let quoted = false;
      const probe = this.textJson.clone();
      const atStart = this.textJson.clone();
      atStart.advance(text, from, start);
      if (this.numeric > 0 && !atStart.inString && isNumberLike(text.slice(start, end))) {
        // A number token outside strings is replaced whole, widened over its number characters.
        const widened = numberRunStart(text, start, from);
        this.work += start - widened;
        probe.advance(text, from, widened);
        if (!probe.inString) {
          start = widened;
          while (end < cut && isNumberChar(text.charCodeAt(end))) end += 1;
          tail = end === cut && (final ? cut === text.length : isNumberChar(after.charCodeAt(0)));
          const next = tail ? "" : nextSignificant(text, end, cut, after);
          const before = probe.lastSignificant;
          // Quotes only where JSON is promised (free text gets the bare placeholder: no byte that is not in the text), and
          // only when no protected spelling holds a quote, so a quote written can be no part of one or of its start.
          // And only at a known value position (review R25-NUMERIC-REPLACEMENT-BYPASSES-UNKNOWN-JSON-POSITION).
          quoted = this.sources.jsonMode === true && this.sources.jsonFragment !== true && this.quoteFree && !probe.unknown && (before === ":" || before === "[" || before === ",") && (next === "" || next === "," || next === "}" || next === "]");
        }
      } else {
        // A match that starts inside a JSON escape (after its backslash, or among a \u escape's digits) takes the whole
        // escape with it (pushText holds an unfinished escape, so its start is in this text).
        probe.advance(text, from, start);
        if (probe.inString && (probe.escaped || probe.hex > 0) && probe.escapeAt >= from) start = probe.escapeAt;
      }
      // The placeholder is a marker head: a protected start of 4 or more bytes that would be copied right before it is
      // replaced with it, as before a marker in the text (review R32S4-SEC-INSERTED-MARKER-BYPASSES-THE-PROTECTED-START-RULE).
      for (let depth = this.startDepthBefore(text, start, from); depth >= TERMINAL_GLUED_PREFIX_MIN && start > from; depth = this.startDepthBefore(text, start, from)) {
        start = Math.max(from, start - depth);
        quoted = false;
        if (this.work > this.workBudget()) break; // past the allowance: the call fails as too-much-work (review R32S5-OPS-EMIT-WIDENING)
      }
      out += this.copy(text, from, start);
      // JSON mode: only a match wholly inside one string's content, or a quoted whole number token, keeps the document
      // valid; any other replacement fails the stream closed (contract r5), written as one placeholder and no more.
      if (this.sources.jsonMode === true && !quoted && (this.sources.jsonFragment === true || !insideOneString(this.textJson, text, start, end))) {
        this.consume(text, start, end);
        this.fail("unparseable-json");
        return out + this.sources.placeholder;
      }
      out += this.replaceRange(text, start, end, quoted);
      if (tail) this.numberTail = true;
      from = end;
      lastEnd = end;
    }
    out += this.copy(text, from, cut);
    if (lastEnd === cut) this.endedReplaced = true;
    if (this.failClosed) {
      // Defence in depth (none is expected: candidate runs were taken from the original text above): any candidate run
      // left in what is written is masked too; in JSON mode only one inside one string's content (review
      // R24-OPS-CANDIDATE-FALLBACK-BYPASSES-JSON), else the stream fails closed from the first such run.
      if (this.sources.jsonMode === true) {
        const outside = firstRunOutsideString(out, startJson);
        if (outside !== undefined) {
          this.fail("unparseable-json");
          return maskCandidateRuns(out.slice(0, outside), this.sources.placeholder) + this.sources.placeholder;
        }
      }
      out = maskCandidateRuns(out, this.sources.placeholder);
    }
    return out;
  }

  /** `text[from, to)` written as it is (the consumed state follows it). */
  private copy(text: string, from: number, to: number): string {
    if (to <= from) return "";
    this.consume(text, from, to);
    this.endedReplaced = false;
    return text.slice(from, to);
  }

  /** `text[start, end)` replaced: the placeholder, quoted for a whole number token in a JSON value position. */
  private replaceRange(text: string, start: number, end: number, quoted: boolean): string {
    this.consume(text, start, end);
    this.endedReplaced = true;
    return quoted ? `"${this.sources.placeholder}"` : this.sources.placeholder;
  }

  /** The held tail `text[cut..]` at the end, replaced (a number token there is quoted as in emit, nothing following). */
  private replaceTail(text: string, cut: number): string {
    // emit consumed text[0, cut): the consumed JSON state is the state at cut (review R24-OPS-FLUSH-SPLITS-UNICODE-ESCAPE).
    const probe = this.textJson.clone();
    const tail = text.slice(cut);
    const before = probe.lastSignificant;
    const quoted = this.sources.jsonMode === true && this.sources.jsonFragment !== true && this.quoteFree && !probe.unknown && this.numeric > 0 && !probe.inString && isNumberLike(tail) && (before === ":" || before === "[" || before === ",");
    if (this.numeric > 0 && !probe.inString && isNumberLike(tail)) this.numberTail = true;
    this.work += text.length - cut;
    if (this.sources.jsonMode === true && !quoted && (this.sources.jsonFragment === true || !insideOneString(probe, text, cut, text.length))) {
      this.consume(text, cut, text.length);
      this.fail("unparseable-json");
      this.withheldWritten = true;
      return this.sources.placeholder;
    }
    return this.replaceRange(text, cut, text.length, quoted);
  }

  /**
   * Whether the whole protected set is known (read, and readable) and no spelling in it (exact or percent, segments
   * included) holds a quote: only then are the two quotes around a replaced number token written (contract r5), since a
   * byte no spelling holds can be no part of a spelling or of its start (review
   * R24-HEAD-SYNTHESIZED-QUOTE-RELEASES-PROTECTED-PREFIX); otherwise that replacement fails closed in JSON mode.
   */
  private quoteFree = false;

  /** Marks `text[from, to)` consumed: the text's JSON state and the context follow it. */
  private consume(text: string, from: number, to: number): void {
    if (to <= from) return;
    this.textJson.advance(text, from, to);
    this.context = (this.context + text.slice(Math.max(from, to - 2), to)).slice(-2);
  }
}

/**
 * An Aho-Corasick automaton over a set of patterns, fed the stream one character at a time. Its state is the longest
 * end of the stream that is a prefix of a pattern; `prefixLink` gives the longest one that is a proper prefix (a start
 * that could still become a pattern) and, through `fail`, the shorter ones; `endLink` gives every pattern that ends at
 * the current character (overlapping ones included). Single-child states keep one edge, not a map, so a long pattern
 * costs a few numbers per byte.
 */
class Automaton {
  readonly fail: number[] = [0];
  readonly depth: number[] = [0];
  /** The kinds of patterns ending at each state (SPELLING, TRIGGER, CONTINUATION). */
  readonly kind: number[] = [0];
  /** The kinds of patterns passing through each state. */
  readonly through: number[] = [0];
  readonly prefixLink: number[] = [0];
  /** Like prefixLink, but only states on a SPELLING's path: a protected start, never a trigger-only one (review R31-*-ARGV-TRIGGER). */
  readonly spellingPrefixLink: number[] = [0];
  readonly endLink: number[] = [0];
  /** For a percent automaton: the original patterns (and their kinds) ending at each state. */
  readonly originals: ([string, number][] | undefined)[] = [undefined];
  state = 0;
  private readonly edgeCode: number[] = [-1];
  private readonly edgeTarget: number[] = [0];
  private readonly edges: (Map<number, number> | undefined)[] = [undefined];

  constructor(patterns: readonly { readonly key: string; readonly kind: number; readonly original?: string }[]) {
    for (const { key, kind, original } of patterns) {
      let node = 0;
      for (let index = 0; index < key.length; index += 1) {
        const code = key.charCodeAt(index);
        let child = this.child(node, code);
        if (child === 0) {
          child = this.fail.length;
          this.fail.push(0);
          this.depth.push(this.depth[node]! + 1);
          this.kind.push(0);
          this.through.push(0);
          this.prefixLink.push(0);
          this.spellingPrefixLink.push(0);
          this.endLink.push(0);
          this.originals.push(undefined);
          this.edgeCode.push(-1);
          this.edgeTarget.push(0);
          this.edges.push(undefined);
          this.addChild(node, code, child);
        }
        node = child;
        this.through[node]! |= kind;
      }
      if (node === 0) continue;
      this.kind[node]! |= kind;
      if (original !== undefined) (this.originals[node] ??= []).push([original, kind]);
    }
    // Breadth first: a state's failure link is shallower, so its links are known when the state is reached.
    const queue: number[] = [0];
    for (let head = 0; head < queue.length; head += 1) {
      const node = queue[head]!;
      if (node !== 0) {
        this.prefixLink[node] = this.hasChildren(node) ? node : this.prefixLink[this.fail[node]!]!;
        this.spellingPrefixLink[node] = (this.through[node]! & SPELLING) !== 0 ? node : this.spellingPrefixLink[this.fail[node]!]!;
        this.endLink[node] = this.kind[node] !== 0 ? node : this.endLink[this.fail[node]!]!;
      }
      for (const [code, child] of this.children(node)) {
        if (node !== 0) {
          let link = this.fail[node]!;
          while (link !== 0 && this.child(link, code) === 0) link = this.fail[link]!;
          const target = this.child(link, code);
          this.fail[child] = target !== child ? target : 0;
        }
        queue.push(child);
      }
    }
  }

  reset(): void {
    this.state = 0;
  }

  step(code: number): number {
    this.state = this.stepFrom(this.state, code);
    return this.state;
  }

  /** The state after `code` from `state`, without moving this automaton's own state. */
  stepFrom(state: number, code: number): number {
    while (state !== 0 && this.child(state, code) === 0) state = this.fail[state]!;
    return this.child(state, code);
  }

  /** The length of the longest end of the stream that is a proper prefix of a pattern (0 when there is none). */
  heldDepth(): number {
    return this.depth[this.prefixLink[this.state]!]!;
  }

  /** The length of the longest end of the stream that is a start of a SPELLING (triggers do not count). */
  spellingHeldDepth(): number {
    return this.depth[this.spellingPrefixLink[this.state]!]!;
  }

  private child(node: number, code: number): number {
    if (this.edgeCode[node] === code) return this.edgeTarget[node]!;
    return this.edges[node]?.get(code) ?? 0;
  }

  private addChild(node: number, code: number, child: number): void {
    if (this.edgeCode[node] === -1) {
      this.edgeCode[node] = code;
      this.edgeTarget[node] = child;
      return;
    }
    (this.edges[node] ??= new Map()).set(code, child);
  }

  private hasChildren(node: number): boolean {
    return this.edgeCode[node] !== -1;
  }

  private *children(node: number): Generator<[number, number]> {
    if (this.edgeCode[node] === -1) return;
    yield [this.edgeCode[node]!, this.edgeTarget[node]!];
    const more = this.edges[node];
    if (more !== undefined) yield* more;
  }
}

/**
 * The JSON containers open, innermost first (shared between copies: a copy of the state is one reference, fw107b r25).
 */
interface JsonFrame {
  readonly object: boolean;
  readonly parent: JsonFrame | undefined;
  readonly depth: number;
}

/**
 * The JSON string state of a stream of text: whether a string is open, whether its last character was an
 * escaping backslash, and the last character outside strings that is not whitespace. A newline closes any string (no
 * JSON string holds a raw newline), so the state recovers from text that is not JSON at each line. Since fw107b r25
 * (fi-security, review of the source-owned schema obligation) it also follows the containers open, so that a string is
 * known to be an object's key (opened right after `{` or `,` inside an object) or not: up to JSON_CONTAINER_DEPTH_MAX
 * deep; deeper, or after a closing bracket that matches no open container, the position is `unknown` from there on.
 * Containers are kept across newlines (a JSON document may span lines).
 */
class JsonState {
  inString = false;
  escaped = false;
  /** The hex digits a \u escape still expects (0 when none). */
  hex = 0;
  /** Where the escape now open started in the text last advanced over (-1: before it). */
  escapeAt = -1;
  lastSignificant = "";
  /** Whether the string open now is an object's key. */
  key = false;
  /** Whether a string's place (key or value) can no longer be known: too deep, or a closing bracket out of place. */
  unknown = false;
  private frame: JsonFrame | undefined = undefined;

  clone(): JsonState {
    const copy = new JsonState();
    copy.inString = this.inString;
    copy.escaped = this.escaped;
    copy.hex = this.hex;
    copy.lastSignificant = this.lastSignificant;
    copy.key = this.key;
    copy.unknown = this.unknown;
    copy.frame = this.frame;
    return copy;
  }

  /** One character at `index` of the text being scanned (the escape start is kept across calls; see shift). */
  step(code: number, index: number): void {
    if (code === 10) {
      this.inString = false;
      this.escaped = false;
      this.hex = 0;
    } else if (this.inString) {
      if (this.hex > 0) this.hex -= 1;
      else if (this.escaped) {
        this.escaped = false;
        if (code === 117) this.hex = 4;
      } else if (code === 92) {
        this.escaped = true;
        this.escapeAt = index;
      } else if (code === 34) {
        this.inString = false;
        this.lastSignificant = '"';
      }
    } else if (code === 34) {
      this.inString = true;
      this.key = this.frame?.object === true && (this.lastSignificant === "{" || this.lastSignificant === ",");
    } else if (code !== 32 && code !== 9 && code !== 13) {
      if (code === 123 || code === 91) {
        const depth = (this.frame?.depth ?? 0) + 1;
        if (depth > JSON_CONTAINER_DEPTH_MAX) this.unknown = true;
        else this.frame = { object: code === 123, parent: this.frame, depth };
      } else if (code === 125 || code === 93) {
        if (this.frame === undefined || this.frame.object !== (code === 125)) this.unknown = true;
        else this.frame = this.frame.parent;
      }
      this.lastSignificant = String.fromCharCode(code);
    }
  }

  /** The text lost its first `count` characters (written): the escape start moves with it. */
  shift(count: number): void {
    if (this.escapeAt >= 0) this.escapeAt -= count;
  }

  advance(text: string, from = 0, to = text.length): void {
    this.escapeAt = -1;
    for (let index = from; index < to; index += 1) this.step(text.charCodeAt(index), index);
  }
}

/**
 * How deep the JSON lexer follows containers (fw107b r25, frozen for contract r5): deeper, a string's place is unknown
 * and a replacement in JSON mode fails closed.
 */
export const JSON_CONTAINER_DEPTH_MAX = 512;

/**
 * Follows the runs of the stream (see {@link inRun}) one character at a time: whether a candidate run has been seen, and
 * where the run that ends the stream starts. A character's place in a run depends on the next one, so the last one fed
 * is decided when the next arrives (and, for the questions asked now, as if the stream ended there).
 */
class RunScanner {
  /** Whether a candidate run (16+ run characters with a letter and a digit) has been seen since the last reset. */
  candidate = false;
  private before = -1;
  private last = -1;
  private fed = 0;
  private active = false;
  private start = 0;
  private letter = false;
  private digit = false;

  reset(): void {
    this.candidate = false;
    this.before = -1;
    this.last = -1;
    this.fed = 0;
    this.active = false;
  }

  feed(code: number): void {
    if (this.last !== -1) this.decide(inRunCodes(this.before, this.last, code, false), this.last, this.fed - 1);
    this.before = this.last;
    this.last = code;
    this.fed += 1;
    // The last character counts as candidateRuns counts it at the end of a text.
    if (!this.candidate && inRunCodes(this.before, code, -1, false)) {
      const length = this.active ? this.fed - this.start : 1;
      const letter = (this.active && this.letter) || isLetter(code);
      const digit = (this.active && this.digit) || isDigit(code);
      if (length >= CANDIDATE_RUN_MIN && letter && digit) this.candidate = true;
    }
  }

  /** Where the run that ends a text of length `n` (the last `n` characters fed) starts; `n` when it ends in none. */
  trailingStart(n: number): number {
    if (this.last === -1 || !inRunCodes(this.before, this.last, -1, true)) return n;
    const start = this.active ? this.start : this.fed - 1;
    return Math.max(0, n - (this.fed - start));
  }

  private decide(member: boolean, code: number, index: number): void {
    if (!member) {
      this.active = false;
      return;
    }
    if (!this.active) {
      this.active = true;
      this.start = index;
      this.letter = false;
      this.digit = false;
    }
    if (isDigit(code)) this.digit = true;
    else if (isLetter(code)) this.letter = true;
    if (index - this.start + 1 >= CANDIDATE_RUN_MIN && this.letter && this.digit) this.candidate = true;
  }
}

/**
 * Whether `text[start, end)`, with `state` the JSON state at `start`, lies wholly inside one string's content: a string
 * is open at its start and stays open through it, with no escape left open at its end (contract r5, JSON mode).
 */
function insideOneString(state: JsonState, text: string, start: number, end: number): boolean {
  // `state` is the JSON state at `start` (what was consumed up to it).
  const probe = state.clone();
  // It must also begin at a complete escape boundary: after a backslash already written, the placeholder would be
  // escaped (review R24-REPLACEMENT-AFTER-FLUSHED-ESCAPE); and be a value's string, not an object's key, nor where that
  // cannot be known (fw107b r25, fi-security: a renamed key is not a successful output).
  if (!probe.inString || probe.escaped || probe.hex > 0 || probe.key || probe.unknown) return false;
  for (let index = start; index < end; index += 1) {
    probe.step(text.charCodeAt(index), index);
    if (!probe.inString) return false;
  }
  return !probe.escaped && probe.hex === 0;
}

/**
 * Where the first candidate run of `out` that is not wholly inside one JSON string's content starts (`state` is the
 * JSON state at the start of `out`), if any (JSON mode, failing closed).
 */
function firstRunOutsideString(out: string, state: JsonState): number | undefined {
  const runs = candidateRuns(out);
  if (runs.length === 0) return undefined;
  const probe = state.clone();
  let at = 0;
  for (const [start, end] of runs) {
    for (; at < start; at += 1) probe.step(out.charCodeAt(at), at);
    if (!probe.inString || probe.escaped || probe.hex > 0 || probe.key || probe.unknown) return start;
    for (; at < end; at += 1) {
      probe.step(out.charCodeAt(at), at);
      if (!probe.inString) return start;
    }
    if (probe.escaped || probe.hex > 0) return start;
  }
  return undefined;
}

/** Whether `text` reads as a number token (digits, with an optional sign, fraction and exponent). */
function isNumberLike(text: string): boolean {
  return regExpTest(/^-?[0-9][0-9.eE+-]*$/u, text);
}

/** A character a JSON number token is made of. */
function isNumberChar(code: number): boolean {
  return (code >= 48 && code <= 57) || code === 45 || code === 43 || code === 46 || code === 101 || code === 69;
}

/** Where the run of number characters that ends at `end` starts (not before `floor`). */
function numberRunStart(text: string, end: number, floor: number): number {
  let at = end;
  while (at > floor && isNumberChar(text.charCodeAt(at - 1))) at -= 1;
  return at;
}

/** Whether a JSON escape could be open at `cut`: a backslash in the 6 characters before it (a \uXXXX escape is 6 long). */
function openEscapeNear(text: string, cut: number): boolean {
  for (let index = Math.max(0, cut - 6); index < cut; index += 1) if (text.charCodeAt(index) === 92) return true;
  return false;
}

/** The first character after `end` that is not whitespace (in `text[end, cut)`, then `after`), or "" when none is known. */
function nextSignificant(text: string, end: number, cut: number, after: string): string {
  for (let index = end; index < cut && index < end + 64; index += 1) {
    const code = text.charCodeAt(index);
    if (code !== 32 && code !== 9 && code !== 13 && code !== 10) return text[index]!;
  }
  for (let index = 0; index < after.length && index < 64; index += 1) {
    const code = after.charCodeAt(index);
    if (code !== 32 && code !== 9 && code !== 13 && code !== 10) return after[index]!;
  }
  return "";
}

/** Whether `code` matches `pattern[index]`: exactly, or in either case where it is one of the pattern's own escapes' hex. */
function sameAt(pattern: string, index: number, code: number): boolean {
  const expected = pattern.charCodeAt(index);
  return code === expected || (isEscapeHex(pattern, index) && foldHex(code) === foldHex(expected));
}

/** Whether position `index` of `pattern` is a hex digit of one of its own `%XX` escapes. */
function isEscapeHex(pattern: string, index: number): boolean {
  // Only a complete, valid escape (% and two hex digits) has case-flexible digits (review R21-INVALID-PERCENT).
  if (index >= 1 && pattern.charCodeAt(index - 1) === 37 && isHexCode(pattern.charCodeAt(index)) && isHexCode(pattern.charCodeAt(index + 1))) return true;
  return index >= 2 && pattern.charCodeAt(index - 2) === 37 && isHexCode(pattern.charCodeAt(index - 1)) && isHexCode(pattern.charCodeAt(index));
}

/** Whether a cut before `index` would fall inside a valid %XX escape of `value` (after its % or its first digit). */
function insideEscape(value: string, index: number): boolean {
  const valid = (at: number): boolean => at >= 0 && value.charCodeAt(at) === 37 && isHexCode(value.charCodeAt(at + 1)) && isHexCode(value.charCodeAt(at + 2));
  return valid(index - 1) || valid(index - 2);
}

function isHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function foldHex(code: number): number {
  return code >= 65 && code <= 70 ? code + 32 : code;
}

/**
 * Whether `text[at, at + pattern.length)` equals `pattern`, the hex digits of the pattern's own `%XX` escapes in either
 * case and every other character exactly (fw107b r21, review OPS-06: only a percent escape's case may differ), returning
 * the bytes compared: `pattern.length` on a match, else minus the bytes compared.
 */
function relativeCompare(pattern: string, text: string, at: number): number {
  if (at + pattern.length > text.length) return -1;
  for (let index = 0; index < pattern.length; index += 1) {
    if (!sameAt(pattern, index, text.charCodeAt(at + index))) return -(index + 1);
  }
  return pattern.length;
}

/** The spellings a pending start begins: exactly, and the percent ones with their own escapes' hex in either case. */
interface Candidates {
  readonly raw: readonly string[];
  readonly percent: readonly string[];
}

function candidatesFor(raw: readonly string[], percent: readonly string[], start: string, meter: { units: number }): Candidates {
  const begins = (pattern: string, relative: boolean): boolean => {
    meter.units += 1; // every pattern visited, also one too short (review R32S3-*-PENDING-CANDIDATE-SHORT-PATTERN-VISITS)
    if (pattern.length <= start.length) return false;
    let index = 0;
    while (index < start.length && (relative ? sameAt(pattern, index, start.charCodeAt(index)) : pattern.charCodeAt(index) === start.charCodeAt(index))) index += 1;
    meter.units += index + 1;
    return index === start.length;
  };
  return { raw: raw.filter((pattern) => begins(pattern, false)), percent: percent.filter((pattern) => begins(pattern, true)) };
}

/**
 * How far `joined` follows one of the candidates (each already matching `joined[0, from)`), compared from `from` only:
 * the longest common prefix, and the candidates still longer than `joined` that it follows to its end.
 */
function follow(candidates: Candidates, from: number, joined: string, meter: { units: number }): { readonly common: number; readonly still: Candidates } {
  let common = from;
  const still = { raw: [] as string[], percent: [] as string[] };
  for (const [patterns, relative, keep] of [[candidates.raw, false, still.raw], [candidates.percent, true, still.percent]] as const) {
    for (const pattern of patterns) {
      let at = from;
      while (at < joined.length && at < pattern.length) {
        const a = joined.charCodeAt(at);
        const b = pattern.charCodeAt(at);
        if (a !== b && !(relative && isEscapeHex(pattern, at) && foldHex(a) === foldHex(b))) break;
        at += 1;
      }
      meter.units += at - from + 1;
      if (at > common) common = at;
      if (at === joined.length && pattern.length > joined.length) keep.push(pattern);
    }
  }
  return { common, still };
}

/**
 * relativeCompare for a match starting `-at` characters back in `prime` (what came right before `text`): `pattern.length`
 * on a match, else minus the bytes compared.
 */
function relativeCompareAcross(pattern: string, prime: string, text: string, at: number): number {
  if (at + pattern.length > text.length || -at > prime.length) return -1;
  for (let index = 0; index < pattern.length; index += 1) {
    const position = at + index;
    const a = position < 0 ? prime.charCodeAt(prime.length + position) : text.charCodeAt(position);
    if (!sameAt(pattern, index, a)) return -(index + 1);
  }
  return pattern.length;
}

/** Whether every character of `text[from, to)` is a number character. */
function allNumberChars(text: string, from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) if (!isNumberChar(text.charCodeAt(index))) return false;
  return to > from;
}

function isLetterOrDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** `A-Z a-z 0-9 + / = _ -`: the characters a saved key is made of. */
function isRunChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 43 || code === 47 || code === 61 || code === 95 || code === 45;
}

/** A key character, or the `%` of a percent escape or the `\` of a JSON escape. */
function isRunOrEscapeChar(code: number): boolean {
  return isRunChar(code) || code === 37 || code === 92;
}

/** {@link inRun} for a character given the one before it and after it (-1: none). */
function inRunCodes(before: number, code: number, next: number, atEnd: boolean): boolean {
  if (isRunOrEscapeChar(code)) return true;
  if (before === 92 && code > 32) return true;
  if (code === 34 && before !== -1 && isRunOrEscapeChar(before)) return next === -1 ? atEnd : isRunOrEscapeChar(next);
  return false;
}

/**
 * Whether `text[index]` belongs to a run: a key character; a `%` (so a
 * percent-encoded spelling, `Ab1%2BCd2`, stays one run); a `\` and the character it escapes (so a JSON-escaped spelling,
 * once to three times, stays one run); or a `"` between two such characters (a key with a quote in it). At the end of
 * the text, a `"` right after a run character counts too (`atEnd`), so a key cut at its quote is still held.
 */
function inRun(text: string, index: number, atEnd = false): boolean {
  return inRunCodes(index > 0 ? text.charCodeAt(index - 1) : -1, text.charCodeAt(index), index + 1 < text.length ? text.charCodeAt(index + 1) : -1, atEnd);
}

/** Fixed public CLI JSON report schema identifiers that are never credentials and must survive fail-closed masking intact. */
const STATIC_PROTOCOL_IDS: ReadonlySet<string> = new Set([
  "omega-doctor-report/v1",
  "omega-doctor-server/v1"
]);

/**
 * Each candidate run in `text` as [start, end): a maximal run (see {@link inRun}: key characters, with percent and JSON
 * escapes kept in it), 16+ long, holding a letter and a digit.
 */
export function candidateRuns(text: string): (readonly [number, number])[] {
  const runs: (readonly [number, number])[] = [];
  let start = -1;
  let letter = false;
  let digit = false;
  for (let index = 0; index <= text.length; index += 1) {
    if (index < text.length && inRun(text, index)) {
      const code = text.charCodeAt(index);
      if (start === -1) { start = index; letter = false; digit = false; }
      if (isDigit(code)) digit = true;
      else if (isLetter(code)) letter = true;
      continue;
    }
    if (start !== -1 && index - start >= CANDIDATE_RUN_MIN && letter && digit) {
      if (!STATIC_PROTOCOL_IDS.has(text.slice(start, index))) runs.push([start, index]);
    }
    start = -1;
  }
  return runs;
}

/** Whether every character of `text[from, to)` is in a run (see {@link inRun}; the last one as at the end). */
function allInRun(text: string, from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) if (!inRun(text, index, true)) return false;
  return true;
}

/** Where the run that ends `text` starts (`text.length` when the last character is in none); see {@link inRun}. */
function trailingRunStart(text: string): number {
  let at = text.length;
  while (at > 0 && inRun(text, at - 1, true)) at -= 1;
  return at;
}

/** The range of `ranges` (sorted, disjoint) that crosses `cut` (starts before it and ends after it), if any. */
function crossingOf(ranges: readonly (readonly [number, number])[], cut: number): readonly [number, number] | undefined {
  // Binary search (sorted, disjoint ranges): the last range starting before the cut is the only one that can cross it, so a
  // backward cut walk costs O(log ranges) per step, not a rescan of every later range (review R32S8-OPS-HOLD-PLANNING-RANGE-SEARCHES-ARE-UNMETERED).
  let low = 0;
  let high = ranges.length;
  while (low < high) { const mid = (low + high) >>> 1; if (ranges[mid]![0] < cut) low = mid + 1; else high = mid; }
  return low > 0 && ranges[low - 1]![1] > cut ? ranges[low - 1]! : undefined;
}

/**
 * The heads of the markers other code writes in place of a secret (from a census of the code
 * that writes them): "[redacted..." in any letter case (core secret-redaction.ts's
 * "[redacted]", "[redacted:sha256:...]" and "[redacted private key]", "[REDACTED]" and its variants in guardrails.ts,
 * mcp.ts, sensitive-environment.ts and terminal-bench-reflection.ts, and the CLI's "[redacted-...]" forms), "<redacted>"
 * (a2a-client.ts and the CLI), "[secret]" (plugin-command.ts), and, stricter, "***" and two bullets "••" (as their UTF-8
 * bytes; gateway-manage.ts masks a key's middle with them). A protected start right before one is protected (scan).
 * And the truncation suffixes: "..." and "…" (as its UTF-8
 * bytes), which every CLI truncation in the census writes ("...", "…", "... (+N more characters)", "...[truncated"), so
 * a value cut short by any producer cannot leave its start: the same rule, a start of 4 or more bytes of a REGISTERED
 * spelling (no key-shape match, no exemption; text sharing no registered start, "sk-proj-..." included, is unchanged).
 */
/** (The 64-byte release window is gone; releasedStartBefore follows a start back up to one spelling's */
/** length.) */
/** The longest held region the crossing-start walk covers (pushText; see heldStartReach). */
const HELD_REACH_MAX = 2048;
/** The longest marker head, in bytes (charged per marker check; partial heads lie in the last MARKER_HEAD_MAX - 1 bytes). */
const MARKER_HEAD_MAX = 9;
const MARKER_HEADS: readonly string[] = ["[redacted", "<redacted", "[secret", "***", "\u00e2\u0080\u00a2\u00e2\u0080\u00a2", "...", "\u00e2\u0080\u00a6"];

/**
 * Whether `text` at `index` holds a marker head ("full"; ASCII letters in either case), or the start of one cut off by
 * the end of the text ("partial").
 */
function markerAt(text: string, index: number): "full" | "partial" | undefined {
  for (const head of MARKER_HEADS) {
    let at = 0;
    while (at < head.length && index + at < text.length && asciiLower(text.charCodeAt(index + at)) === head.charCodeAt(at)) at += 1;
    if (at === head.length) return "full";
    if (at > 0 && index + at === text.length) return "partial";
  }
  return undefined;
}

function asciiLower(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

/**
 * Compares `text[at, at + length)` with `pattern[0, length)`, the pattern's own escapes' hex in either case: `length` when
 * they are equal, else minus the number of bytes compared (a miss stops at its first difference).
 */
function relativePrefixCompare(pattern: string, text: string, at: number, length: number): number {
  if (at < 0 || at + length > text.length) return 0;
  for (let index = 0; index < length; index += 1) if (!sameAt(pattern, index, text.charCodeAt(at + index))) return -(index + 1);
  return length;
}

/** Whether one of the sorted, disjoint `ranges` ends exactly at `cut` (what is before the cut is replaced with it). */
function rangeEndsAt(ranges: readonly (readonly [number, number])[], cut: number): boolean {
  // Binary search on the ends (sorted, disjoint ranges: ends ascend), O(log ranges) per call (review R32S8-OPS-HOLD-PLANNING-*).
  let low = 0;
  let high = ranges.length;
  while (low < high) { const mid = (low + high) >>> 1; if (ranges[mid]![1] < cut) low = mid + 1; else high = mid; }
  return low < ranges.length && ranges[low]![1] === cut;
  // (the first range ending at or after the cut ends exactly there, or none does)
}

/** The union of two lists of [start, end) ranges, sorted and merged where they overlap. */
function mergeRanges(a: readonly (readonly [number, number])[], b: readonly (readonly [number, number])[]): [number, number][] {
  const all = [...a, ...b].map(([start, end]) => [start, end] as [number, number]).sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const range of all) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range[0] < last[1]) {
      if (range[1] > last[1]) last[1] = range[1];
    } else merged.push(range);
  }
  return merged;
}

/** `text` with every candidate run replaced by `placeholder` (failing closed: a saved key cannot be told from one). */
function maskCandidateRuns(text: string, placeholder: string): string {
  const runs = candidateRuns(text);
  if (runs.length === 0) return text;
  let out = "";
  let from = 0;
  for (const [start, end] of runs) {
    out += text.slice(from, start) + placeholder;
    from = end;
  }
  return out + text.slice(from);
}

/** `text` with every `A-F` lower-cased (the view percent spellings are found in; the length never changes). */
export function lowerHexLetters(text: string): string {
  let out = "";
  let changed = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 65 && code <= 70) { out += String.fromCharCode(code + 32); changed = true; }
    else out += text[index];
  }
  return changed ? out : text;
}

interface SpellingSet {
  readonly raw: readonly string[];
  readonly percent: readonly string[];
  readonly continuations: ReadonlySet<string>;
  /** The bytes of every spelling given, before segments and duplicates are folded (the admission bound's measure). */
  readonly total: number;
}

/**
 * The distinct non-empty spellings, longest first, and the ones holding `%`. A spelling longer than
 * OUTPUT_MASK_MAX_PATTERN is masked as contiguous segments of equal length (at most OUTPUT_MASK_MAX_PATTERN): every
 * occurrence of each is found, so a whole occurrence is replaced (as one or more placeholders), and held and pending
 * state never exceed the admitted length (fw107b r21, fi-security (a)). Segments after the first are continuations:
 * their start gets no exemption at the end.
 */
function spellingSet(values: readonly string[]): SpellingSet {
  const continuations = new Set<string>();
  const firsts = new Set<string>();
  const segmented = values.flatMap((value) => {
    if (value.length <= OUTPUT_MASK_MAX_PATTERN) {
      firsts.add(value);
      return [value];
    }
    // Equal segments, with slack so that a boundary moved off an escape stays within the admitted length; a boundary
    // never falls inside a valid %XX escape, so each segment's own escapes are whole (review
    // R23-SEGMENTATION-LOSES-PERCENT-ESCAPE-CASE).
    const count = Math.ceil(value.length / (OUTPUT_MASK_MAX_PATTERN - 4));
    const size = Math.ceil(value.length / count);
    const parts: string[] = [];
    let from = 0;
    while (from < value.length) {
      let to = Math.min(value.length, from + size);
      while (to < value.length && to - from > 2 && insideEscape(value, to)) to -= 1;
      parts.push(value.slice(from, to));
      from = to;
    }
    firsts.add(parts[0]!);
    for (const part of parts.slice(1)) continuations.add(part);
    return parts;
  });
  // A later segment keeps that provenance even when the same text is another spelling's start or a whole spelling
  // (review R23-EXACT-SHARED-SEGMENT): no end exemption for it.
  const raw = [...new Set(segmented.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
  let total = 0;
  for (const value of values) total += value.length;
  return { raw, percent: raw.filter((value) => value.includes("%")), continuations, total };
}

/** Whether `text` holds a candidate run (the output boundary's trigger for reading the saved keys; see candidateRuns). */
export function hasCandidateRun(text: string): boolean {
  return candidateRuns(text).length > 0;
}

let storeUnreadableListener: ((reason: StoredSecretValuesUnreadableReason) => void) | undefined;

/** Sets the function told when a masker outside the output boundary read connect.json and could not use it (cli-main's fixed notice). */
export function onStoreUnreadable(listener: ((reason: StoredSecretValuesUnreadableReason) => void) | undefined): ((reason: StoredSecretValuesUnreadableReason) => void) | undefined {
  const prior = storeUnreadableListener; storeUnreadableListener = listener; return prior;
}

/** Says a source-side masker found connect.json unusable and failed closed on candidate runs (review R32-OPS-SOURCE-CUT-MASKING-SUPPRESSES-UNREADABLE-STORE-NOTICE). */
export function reportStoreUnreadable(reason: StoredSecretValuesUnreadableReason | undefined): void {
  try {
    const why = reason ?? "too many or too long saved values"; if (storeUnreadableListener !== undefined) storeUnreadableListener(why); else warnLibraryStoreUnreadable(why);
  } catch {
    // Told best-effort; the caller already failed closed.
  }
}

/** Whether `spelling` holds `placeholder`, ends with a start of it or begins with an end of it. */
function overlapsPlaceholder(spelling: string, placeholder: string): boolean {
  if (placeholder === "") return false;
  // Holds it, or is held in it (the 8-character value "redacted": review R32S4-SEC-PLACEHOLDER-CONTAINING-A-PROTECTED-VALUE).
  if (spelling.includes(placeholder) || placeholder.includes(spelling)) return true;
  for (let length = 1; length < placeholder.length; length += 1) {
    if (spelling.endsWith(placeholder.slice(0, length)) || spelling.startsWith(placeholder.slice(placeholder.length - length))) return true;
  }
  return false;
}

/** The output boundary's own saved-key read, shared (review R32S2-OPS-SOURCE-CUT-CONSUMES-THE-BOUNDARY-WARMING-TRIGGER). */
type SharedStoreRead = { readonly spellings: readonly string[]; readonly unreadable: boolean };
let sharedStoreReader: (() => SharedStoreRead) | undefined;
let sharedStorePeek: ((refresh?: boolean) => SharedStoreRead | undefined) | undefined;

/**
 * Sets the output boundary's saved-key reader (cli-main, while its masked writers are installed): a source-side masker
 * whose read is authorized (a candidate run in its text) reads through it, so the boundary's two streams take those keys
 * up before they write more (as when one of them reads), its unusable-store notice is the one notice, and no second,
 * private read is made.
 */
export function setSharedStoreReader(reader: (() => SharedStoreRead) | undefined, peek?: (refresh?: boolean) => SharedStoreRead | undefined): void {
  sharedStoreReader = reader;
  sharedStorePeek = reader === undefined ? undefined : peek;
}

/** The shared reader and peek now installed, to restore when a nested boundary exits (review R32S4-OPS-NESTED-BOUNDARY-RESTORE). */
export function sharedStoreState(): readonly [(() => SharedStoreRead) | undefined, ((refresh?: boolean) => SharedStoreRead | undefined) | undefined] {
  return [sharedStoreReader, sharedStorePeek];
}

/** Puts back a state from {@link sharedStoreState}. */
export function restoreSharedStoreState(state: readonly [(() => SharedStoreRead) | undefined, ((refresh?: boolean) => SharedStoreRead | undefined) | undefined]): void {
  sharedStoreReader = state[0];
  sharedStorePeek = state[1];
}

/**
 * The saved keys the output boundary has ALREADY read, without reading (review R32S3-*-NONCANDIDATE-CUT-IGNORES-ALREADY-
 * LOADED-SAVED-KEYS): a source-side masker with no authorization of its own to read still masks with what is loaded.
 */
export function peekSharedStore(refresh = true): SharedStoreRead | undefined { // refresh false: the loaded set as it is, never a read (review R32S8-*-SHAPE-POSTPASS-*-REFRESHES-THE-CONNECT-STORE)
  return sharedStorePeek?.(refresh);
}

/** The boundary's saved-key read, when a boundary is installed (see setSharedStoreReader). */
export function readSharedStore(): SharedStoreRead | undefined {
  return sharedStoreReader?.();
}

import type { StoredSecretValuesUnreadableReason } from "./connect/stored-secret-values.js";

/**
 * Whether `text[from, from + 4)` is the first 4 bytes of a protected spelling (not a trigger): exactly, along the raw
 * automaton's spelling paths, or as a percent spelling whose own escapes' hex digits match in either case (fw107b r32
 * round 6). Charged per byte stepped and per pattern compared.
 */
function startsSpellingAt(raw: Automaton, percent: readonly string[], text: string, from: number, charge: (cost: number) => void): boolean {
  if (from < 0 || from + TERMINAL_GLUED_PREFIX_MIN > text.length) return false;
  let state = 0;
  let length = 0;
  for (let index = from; index < from + TERMINAL_GLUED_PREFIX_MIN; index += 1) {
    state = raw.stepFrom(state, text.charCodeAt(index));
    charge(1);
    if (raw.depth[state] !== index - from + 1 || (raw.through[state]! & SPELLING) === 0) break;
    length = index - from + 1;
  }
  if (length >= TERMINAL_GLUED_PREFIX_MIN) return true;
  for (const pattern of percent) {
    charge(1);
    if (pattern.length <= TERMINAL_GLUED_PREFIX_MIN) continue;
    const compared = relativePrefixCompare(pattern, text, from, TERMINAL_GLUED_PREFIX_MIN);
    charge(compared < 0 ? -compared : compared);
    if (compared === TERMINAL_GLUED_PREFIX_MIN) return true;
  }
  return false;
}

/** The one warning a library masker gives when it fails closed with no notice listener installed. Fixed words only. */
export const LIBRARY_MASK_FAILURE_WARNING = "omega: output masking failed closed, so affected text was withheld or replaced with [redacted].";

/** The one warning a library masker gives when connect.json is unusable and no notice listener is installed. Fixed words only. */
export function libraryStoreUnreadableWarning(reason: StoredSecretValuesUnreadableReason): string {
  return `omega: connect.json could not be used (${reason}), so long strings of letters and digits in this output are shown as [redacted] in case they are saved keys.`;
}

const warnedFailures = new Set<OutputMaskFailure>();
let warnedUnreadable = false;

function warnLibraryMaskFailure(failure: OutputMaskFailure): void {
  if (warnedFailures.has(failure)) return;
  warnedFailures.add(failure);
  try {
    process.emitWarning(LIBRARY_MASK_FAILURE_WARNING, { type: "OmegaOutputMaskWarning", code: "OMEGA_OUTPUT_MASK_FAILED", detail: failure });
  } catch {
    // Told best-effort; the caller already failed closed. The exit code is never touched.
  }
}

function warnLibraryStoreUnreadable(reason: StoredSecretValuesUnreadableReason): void {
  if (warnedUnreadable) return;
  warnedUnreadable = true;
  try {
    process.emitWarning(libraryStoreUnreadableWarning(reason), { type: "OmegaOutputMaskWarning", code: "OMEGA_CONNECT_STORE_UNREADABLE" });
  } catch {
    // Told best-effort; the caller already failed closed.
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "./own-fields.js";

/** The candidate runs a stream has written, and the run its last piece ended in. */
interface ShownRuns {
  readonly runs: Set<string>;
  tail: string;
}
const SHOWN_RUNS_MAX = 1_000;
const SHOWN_TAIL_MAX = 1_024;

/** Whether `piece`, with the run that the piece before it ended in, holds a candidate run that this stream has not written yet. */
function showsNewRun(shown: ShownRuns, piece: string): boolean {
  const text = shown.tail + piece;
  let isNew = false;
  for (const [start, end] of candidateRuns(text)) {
    const run = text.slice(start, end);
    if (shown.runs.has(run)) continue;
    isNew = true;
    if (shown.runs.size >= SHOWN_RUNS_MAX) shown.runs.clear();
    shown.runs.add(run);
  }
  shown.tail = text.slice(Math.max(trailingRunStart(text), text.length - SHOWN_TAIL_MAX));
  return isNew;
}
