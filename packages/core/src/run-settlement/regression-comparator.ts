/** Exact runner IDs. Missing or skipped IDs must not be treated as passes. */
export interface TestOutcomes {
  passed: readonly string[];
  failed: readonly string[];
}

export function compareRegressions(failing: readonly string[], base: TestOutcomes, repeat: TestOutcomes) {
  const passed = new Set(base.passed);
  const broken = new Set(base.failed);
  const repeated = new Set(repeat.failed);
  const recovered = new Set(repeat.passed);
  return [...new Set(failing)].filter(id =>
    passed.has(id) && !broken.has(id) && repeated.has(id) && !recovered.has(id));
}

/** The host owns immutable snapshots and cancellation of their confined runners.
 * "original" overlays only existing edited tests on a disposable final snapshot. */
export interface RegressionHost {
  run(tree: "base" | "final" | "original", ids: readonly string[] | undefined, signal: AbortSignal): Promise<TestOutcomes>;
}

export interface RegressionRequest {
  remainingMs: number;
  editedExistingTest: boolean;
  finalFailures?: readonly string[];
}

export interface RegressionComparison {
  newlyFailing: string[];
  originalTestCheckRequired: boolean;
  complete: boolean;
  budgetMs: number;
}

/** One shared clock covers discovery, original tests, base comparison and flake confirmation. */
export async function compareAffectedTests(host: RegressionHost, request: RegressionRequest): Promise<RegressionComparison> {
  const budgetMs = Number.isFinite(request.remainingMs) ? Math.max(0, Math.floor(request.remainingMs * 0.15)) : 0;
  const result: RegressionComparison = {
    newlyFailing: [], originalTestCheckRequired: request.editedExistingTest, complete: false, budgetMs,
  };
  if (!budgetMs) return result;
  const controller = new AbortController();
  const { signal } = controller;
  const expires = performance.now() + budgetMs;
  const run = async (tree: Parameters<RegressionHost["run"]>[0], ids?: readonly string[]) => {
    signal.throwIfAborted();
    if (performance.now() >= expires) throw new Error("Comparison budget expired");
    const outcomes = await host.run(tree, ids, signal);
    if (ids) {
      const passed = new Set(outcomes.passed);
      const failed = new Set(outcomes.failed);
      if (ids.some(id => passed.has(id) === failed.has(id))) throw new Error("Incomplete comparison");
    }
    return outcomes;
  };
  const compare = async () => {
    const regressions = new Set<string>();
    for (const tree of request.editedExistingTest ? ["final", "original"] as const : ["final"] as const) {
      const failures = tree === "final" && request.finalFailures !== undefined
        ? request.finalFailures : (await run(tree)).failed;
      const ids = [...new Set(failures)];
      if (!ids.length) continue;
      const base = await run("base", ids);
      const passing = new Set(base.passed);
      const suspects = ids.filter(id => passing.has(id));
      if (!suspects.length) continue;
      const repeat = await run(tree, suspects);
      for (const id of compareRegressions(suspects, base, repeat)) regressions.add(id);
    }
    return { ...result, newlyFailing: [...regressions], complete: performance.now() <= expires };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([compare(), new Promise<RegressionComparison>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(result); }, budgetMs);
    })]);
  } catch {
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
