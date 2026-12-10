// Test plumbing for the FAISS examples: an in-process stand-in for the slice of `faiss-napi` the
// store uses, a flat index with `add`, `search` and `ntotal`, written for these docs. Each index
// records its searches so a test can see what was asked. It is not FAISS: the store's conformance
// suite runs against the real package by hand. Pages never show this file.

export const searches: { dimension: number; k: number; total: number }[] = [];

function dot(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
}

class FlatIndex {
  private readonly vectors: number[][] = [];
  constructor(
    private readonly dimension: number,
    private readonly score: (a: readonly number[], b: readonly number[]) => number
  ) {}
  add(vector: readonly number[]): void {
    this.vectors.push([...vector]);
  }
  getNTotal(): number {
    return this.vectors.length;
  }
  search(query: readonly number[], k: number) {
    searches.push({ dimension: this.dimension, k, total: this.vectors.length });
    const ranked = this.vectors
      .map((vector, label) => ({ label, distance: this.score(query, vector) }))
      .sort((a, b) => b.distance - a.distance)
      .slice(0, k);
    return { labels: ranked.map((entry) => entry.label), distances: ranked.map((entry) => entry.distance) };
  }
}

/** Inner product, the class the store takes by default. */
export class IndexFlatIP extends FlatIndex {
  constructor(dimension: number) {
    super(dimension, dot);
  }
}

/** Negative squared L2 distance, so that a larger score is nearer here too. */
export class IndexFlatL2 extends FlatIndex {
  constructor(dimension: number) {
    super(dimension, (a, b) => -a.reduce((sum, value, i) => sum + (value - (b[i] ?? 0)) ** 2, 0));
  }
}
