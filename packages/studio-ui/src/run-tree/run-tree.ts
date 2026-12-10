// A thread's runs as a tree (UX spec §4.9): one concern, pure. The root runs in the order they started, each followed
// by the runs forked or replayed from it (indented one level deeper, in the order they started); a Continue stays
// inside its run. A run whose parent is not on the thread (a copy's first runs, or a parent deleted since) is a root.

export interface TreeRun {
  readonly id: string;
  readonly parentRunId?: string;
  readonly relation?: "fork" | "replay" | "copy";
}

export type TreeRow<R extends TreeRun> = R & { readonly depth: number };

/** The rows in display order, each with its depth (0 for a root). */
export function runTree<R extends TreeRun>(runs: readonly R[]): TreeRow<R>[] {
  const ids = new Set(runs.map((run) => run.id));
  const children = new Map<string, R[]>();
  const roots: R[] = [];
  for (const run of runs) {
    const parent = run.relation === "copy" ? undefined : run.parentRunId;
    if (parent !== undefined && ids.has(parent) && parent !== run.id) children.set(parent, [...(children.get(parent) ?? []), run]);
    else roots.push(run);
  }
  const rows: TreeRow<R>[] = [];
  const seen = new Set<string>();
  const visit = (run: R, depth: number) => {
    if (seen.has(run.id)) return;
    seen.add(run.id);
    rows.push({ ...run, depth });
    for (const child of children.get(run.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  for (const run of runs) visit(run, 0); // A cycle (never written by Studio) still lists every run once.
  return rows;
}

/** The glyph and words of a run's relation in the tree (↻ replay, ⑂ fork); none for a run started from its entry. */
export function relationMark(relation: TreeRun["relation"]): { readonly glyph: string; readonly words: string } | undefined {
  if (relation === "fork") return { glyph: "⑂", words: "Fork" };
  if (relation === "replay") return { glyph: "↻", words: "Replay" };
  if (relation === "copy") return { glyph: "⧉", words: "Copied from another thread" };
  return undefined;
}
