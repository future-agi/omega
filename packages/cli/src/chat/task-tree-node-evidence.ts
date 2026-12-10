/**
 * The planner accepts four model-authored items per evidence list, then host capability/review
 * coverage adds requirements. Published nodes, execution origins and restored receipts must keep
 * those final lists identical. These are serialization limits, not execution or model budgets.
 */
export const TASK_TREE_NODE_EVIDENCE_MAX_ITEMS = 64;
export const TASK_TREE_NODE_EVIDENCE_MAX_LENGTH = 500;
// Serving-input ceiling: 12,000 root +512 constructor +2,521 augmentation literals +34*300
// summaries +3*(4,000 snapshot +512 audit expansion) =38,769. See recovery-task-tree-lineage.md.
export const TASK_TREE_NODE_OBJECTIVE_MAX_LENGTH = 40_000;

/** Bounded identity text must round-trip, not become an accepted prefix of another identity. */
export function parseTaskTreeIdentityText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max ? value : undefined;
}

/** Never repair or shorten authority-bearing lists while reading a receipt. */
export function parseTaskTreeNodeEvidence(
  value: unknown,
  maxItems = TASK_TREE_NODE_EVIDENCE_MAX_ITEMS,
): readonly string[] | undefined {
  // Older callers omitted empty arrays; retain that representation's existing meaning.
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0 ||
      item.length > TASK_TREE_NODE_EVIDENCE_MAX_LENGTH) return undefined;
  }
  return [...value] as string[];
}
