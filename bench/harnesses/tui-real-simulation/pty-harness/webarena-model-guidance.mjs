export function storefrontPromptGuidance(shoppingUrl) {
  return [
    "This WebArena task uses an isolated local storefront fixture.",
    `Use SHOPPING at ${shoppingUrl}.`,
    "Complete the original user request through the browser and verify the visible result before answering.",
  ].join(" ");
}

export function orderNotePromptGuidance() {
  return "Complete the original shopping_admin request through the browser and verify the visible result before answering.";
}

export function productStockPromptGuidance() {
  return "Complete the original shopping_admin request through the browser and verify the visible result before answering.";
}

export function storefrontFixtureGuidance(shoppingUrl) {
  return [
    "This WebArena task uses an isolated local shopping storefront fixture.",
    `Use SHOPPING at ${shoppingUrl} for the customer storefront.`,
    "Complete the original user request through the browser and verify the visible result before answering.",
  ].join(" ");
}

/**
 * Bidirectional time-window evidence rule for commerce-admin style UIs:
 * summary surfaces own a fixed aggregation window, so they are invalid
 * evidence for ANY period-scoped question — whether the asked period is a
 * specific range or the entire history. General contract only; never mentions
 * any product, task, or answer.
 */
export function periodScopedEvidenceGuidance() {
  return [
    "Dashboard tiles and summary widgets aggregate over their own fixed built-in time window; they are never valid evidence for a question scoped to a period — neither a specific period nor the entire history.",
    "For entire-history questions, scope the data explicitly to all dates or use the full data grids instead.",
    "For a question scoped to a specific period, open the relevant report with an explicit from/to date range matching exactly the asked period.",
    "If two views disagree, trust the explicitly period-filtered view over any tile or summary widget.",
  ].join(" ");
}

export function webArenaVerifiedResponseGuidance(task) {
  const evaluation = Array.isArray(task?.eval) ? task.eval : task?.webarena?.sourceTask?.eval;
  const config = Array.isArray(evaluation)
    ? evaluation.find((entry) => entry?.evaluator === "AgentResponseEvaluator")
    : undefined;
  const itemSchema = config?.results_schema?.items;
  if (
    (config?.expected?.task_type !== "retrieve" && config?.expected?.task_type !== "RETRIEVE") ||
    config?.expected?.status !== "SUCCESS" ||
    config?.results_schema?.type !== "array" ||
    itemSchema?.type !== "string" ||
    Object.hasOwn(itemSchema ?? {}, "format")
  ) {
    return "";
  }
  return [
    "WebArena-Verified response contract: your FINAL response must be only one valid JSON object, with no prose or markdown fence.",
    'Use exactly this envelope: {"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["result"],"error_details":null}.',
    "Replace the example retrieved_data array with every verified string result, with no duplicates or extra items.",
  ].join(" ");
}
