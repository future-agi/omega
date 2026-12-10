/** Search regexes are UTF-16, like RegExp without the u flag. */
export const MAX_SEARCH_REGEX_LINE_LENGTH = 4096;
export class UnsafeSearchRegexError extends Error {
  readonly code = "UNSAFE_SEARCH_REGEX";
  constructor() {
    super("regex not in the safe subset; use literal or a simpler pattern");
    this.name = "UnsafeSearchRegexError";
  }
}

type Atom = { kind: "atom"; pattern: RegExp; min: number; max: number };
type Assertion = { kind: "assertion"; pattern: RegExp };
type Choice = { kind: "choice"; alternatives: Node[][] };
type Node = Atom | Assertion | Choice;

/**
 * NOTE-1 grammar: one unbounded quantifier total, no quantified groups, no
 * backreferences/lookarounds, and finite repetition bounds at most 32.
 *
 * That grammar alone is NOT safe in a backtracking engine: a?a?...a?b and
 * a{0,32}a{0,32}...b still admit exponentially many partitions. Never compile
 * the whole query into a native RegExp. Compile only single-code-unit atoms
 * and zero-width assertions, then propagate sets of reachable positions.
 * Each syntax node visits a line a constant number of times, including for
 * repetition (sliding minima, not expanded paths). Work is O(query * line), with
 * both dimensions capped; memory is bounded by the same caps, not match paths.
 * span selects the leftmost original start, then shortest end, not native
 * RegExp greedy/lazy or alternative priority. Coordinates are half-open UTF-16.
 */
export function compileSafeSearchRegex(query: string, caseSensitive = true): {
  test(line: string): boolean; span(line: string): { start: number; end: number } | undefined;
} {
  if (!query || query.length > 500) throw new UnsafeSearchRegexError();
  let offset = 0, unbounded = 0;
  const invalid = (): never => { throw new Error("Invalid regular expression"); };
  const refuse = (): never => { throw new UnsafeSearchRegexError(); };
  const native = (source: string): RegExp => {
    try { return new RegExp(source, caseSensitive ? "y" : "iy"); }
    catch { return invalid(); }
  };
  // Deliberately no identity, octal, named, property, or code-point escapes.
  // Fixed-width escapes cannot smuggle syntax or consume more than one unit.
  const escape = (inClass: boolean) => {
    offset++; // backslash
    const ch = query[offset++];
    if (ch === undefined) return invalid();
    if ("dDsSwWnrtfv".includes(ch) || ch === "b" || ch === "B" && !inClass
      || "^$\\.*+?()[]{}|/-".includes(ch)) return;
    if (ch === "x" || ch === "u") {
      const length = ch === "x" ? 2 : 4, digits = query.slice(offset, offset + length);
      if (digits.length !== length || !/^[0-9a-fA-F]+$/.test(digits)) return refuse();
      offset += length; return;
    }
    if (ch === "c" && /^[a-zA-Z]$/.test(query[offset] ?? "")) { offset++; return; }
    return refuse();
  };
  const atom = (): Node => {
    const start = offset, ch = query[offset++]!;
    if (ch === "(") {
      if (query[offset] === "?") {
        if (query.slice(offset, offset + 2) !== "?:") return refuse();
        offset += 2;
      }
      const alternatives = choice();
      if (query[offset++] !== ")") return invalid();
      return { kind: "choice", alternatives };
    }
    if (ch === "[") {
      if (query[offset] === "^") offset++;
      while (offset < query.length && query[offset] !== "]") {
        if (query[offset] === "\\") escape(true);
        else offset++;
      }
      if (query[offset++] !== "]") return invalid();
    } else if (ch === "\\") { offset--; escape(false); }
    else if ("*+?".includes(ch)) return invalid();
    else if ("{}]".includes(ch)) return refuse();
    const source = query.slice(start, offset), pattern = native(source);
    return ch === "^" || ch === "$" || source === "\\b" || source === "\\B"
      ? { kind: "assertion", pattern } : { kind: "atom", pattern, min: 1, max: 1 };
  };
  const quantified = (): Node => {
    const node = atom(), ch = query[offset];
    if (ch === undefined || !"*+?{".includes(ch)) return node;
    if (node.kind !== "atom") return refuse();
    offset++;
    if (ch === "*") { node.min = 0; node.max = Infinity; }
    else if (ch === "+") node.max = Infinity;
    else if (ch === "?") node.min = 0;
    else {
      const bounds = /^(\d+)(?:,(\d*))?\}/.exec(query.slice(offset));
      if (!bounds) return refuse();
      offset += bounds[0].length;
      node.min = Number(bounds[1]);
      node.max = bounds[2] === undefined ? node.min : bounds[2] === "" ? Infinity : Number(bounds[2]);
      if (node.min > 32 || node.max !== Infinity && node.max > 32) return refuse();
      if (node.min > node.max) return invalid();
    }
    if (node.max === Infinity && ++unbounded > 1) return refuse();
    // Greediness does not affect boolean existence; captures are not returned.
    if (query[offset] === "?") offset++;
    return node;
  };
  function choice(): Node[][] {
    const alternatives: Node[][] = [[]];
    while (offset < query.length && query[offset] !== ")") {
      if (query[offset] === "|") { offset++; alternatives.push([]); }
      else alternatives[alternatives.length - 1]!.push(quantified());
    }
    return alternatives;
  }
  const alternatives = choice();
  if (offset !== query.length) return invalid();

  const unreachable = 0xffff; // Above every admitted source position, including end-of-line.
  function evaluate(branches: Node[][], initial: Uint16Array, line: string): Uint16Array {
    const size = line.length + 1, union = new Uint16Array(size).fill(unreachable);
    for (const branch of branches) {
      let positions = initial;
      for (const node of branch) {
        if (node.kind === "choice") { positions = evaluate(node.alternatives, positions, line); continue; }
        const next = new Uint16Array(size).fill(unreachable);
        if (node.kind === "assertion") {
          for (let at = 0; at < size; at++) {
            if (positions[at] === unreachable) continue;
            node.pattern.lastIndex = at;
            if (node.pattern.test(line)) next[at] = positions[at]!;
          }
        } else {
          const deque = new Uint16Array(size);
          let run = 0, head = 0, tail = 0;
          for (let end = 0; end < size; end++) {
            if (end > 0) {
              node.pattern.lastIndex = end - 1;
              run = node.pattern.test(line) ? run + 1 : 0;
            }
            // Both predecessor bounds advance monotonically; each index enters
            // and leaves the minimum-provenance deque at most once per atom.
            const first = Math.max(0, end - node.max, end - run), last = end - node.min;
            while (head < tail && deque[head]! < first) head++;
            if (last >= first) {
              while (head < tail && positions[deque[tail - 1]!]! >= positions[last]!) tail--;
              deque[tail++] = last;
              next[end] = positions[deque[head]!]!;
            }
          }
        }
        positions = next;
      }
      for (let at = 0; at < size; at++) union[at] = Math.min(union[at]!, positions[at]!);
    }
    return union;
  }
  function span(line: string): { start: number; end: number } | undefined {
    if (line.length > MAX_SEARCH_REGEX_LINE_LENGTH) throw new RangeError("Search regex line exceeds 4096 characters");
    // Unanchored search seeds each position with its own original start.
    const initial = new Uint16Array(line.length + 1);
    for (let at = 0; at < initial.length; at++) initial[at] = at;
    const positions = evaluate(alternatives, initial, line);
    let start = unreachable, end = -1;
    for (let at = 0; at < positions.length; at++) {
      if (positions[at]! < start) { start = positions[at]!; end = at; }
    }
    return end < 0 ? undefined : { start, end };
  }
  return { test: (line) => span(line) !== undefined, span };
}
