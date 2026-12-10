/**
 * Which of a list of needles occur as a substring of any of the given texts, in one pass over the texts: an Aho-Corasick
 * automaton over the needles, so the cost grows with the size of the texts and the needles, not with their product.
 */
export class SubstringSet {
  private readonly next: Array<Map<string, number>> = [new Map()];
  private readonly fail: number[] = [0];
  private readonly ends: Array<string[] | undefined> = [undefined];
  private built = false;
  /** An empty needle is contained in every text, as SQLite's `instr(text, '')` says. */
  private hasEmpty = false;

  constructor(needles: Iterable<string>) {
    for (const needle of needles) {
      if (needle === "") { this.hasEmpty = true; continue; }
      let node = 0;
      for (const char of needle) {
        let to = this.next[node]!.get(char);
        if (to === undefined) { to = this.next.length; this.next.push(new Map()); this.fail.push(0); this.ends.push(undefined); this.next[node]!.set(char, to); }
        node = to;
      }
      (this.ends[node] ??= []).push(needle);
    }
  }

  private build(): void {
    if (this.built) return;
    const queue: number[] = [];
    for (const to of this.next[0]!.values()) queue.push(to);
    for (let at = 0; at < queue.length; at += 1) {
      const node = queue[at]!;
      for (const [char, to] of this.next[node]!) {
        let state = this.fail[node]!;
        while (state !== 0 && !this.next[state]!.has(char)) state = this.fail[state]!;
        const target = this.next[state]!.get(char);
        this.fail[to] = target !== undefined && target !== to ? target : 0;
        const inherited = this.ends[this.fail[to]!];
        if (inherited !== undefined) this.ends[to] = [...(this.ends[to] ?? []), ...inherited];
        queue.push(to);
      }
    }
    this.built = true;
  }

  /** Adds to `found` each needle that `text` contains. */
  scan(text: string, found: Set<string>): void {
    this.build();
    if (this.hasEmpty) found.add("");
    let node = 0;
    for (const char of text) {
      while (node !== 0 && !this.next[node]!.has(char)) node = this.fail[node]!;
      node = this.next[node]!.get(char) ?? 0;
      const here = this.ends[node];
      if (here !== undefined) for (const needle of here) found.add(needle);
    }
  }
}
