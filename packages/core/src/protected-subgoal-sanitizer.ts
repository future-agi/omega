export interface SubgoalLike {
  readonly goal?: unknown;
  readonly [key: string]: unknown;
}

export interface SanitizedSubgoalResult<T extends SubgoalLike> {
  readonly subgoals: readonly T[];
  readonly changed: number;
}

export function safeScratchPath(rawPath: unknown): string {
  const raw = String(rawPath || "");
  const base = raw.split("/").filter(Boolean).pop() || "check_artifact.py";
  let name = base
    .replace(/^run-tests\.sh$/i, "check_run.sh")
    .replace(/^conftest\.py$/i, "check_config.py")
    .replace(/^pytest\.ini$/i, "check_pytest_config.ini")
    .replace(/^test([_-])/i, "check$1")
    .replace(/([_-])test(\.[A-Za-z0-9]+)$/i, "$1check$2");
  if (name === base && /^tests?$/i.test(name)) name = "check_artifact.py";
  if (!/\.[A-Za-z0-9]+$/.test(name)) name += ".py";
  return `/app/_omega_work/${name}`;
}

export function sanitizeProtectedSubgoal(goal: unknown): { readonly goal: string; readonly changed: boolean } {
  let changed = false;
  let text = String(goal ?? "");
  const rewrite = (path: string): string => {
    changed = true;
    return safeScratchPath(path);
  };
  text = text.replace(
    /(^|[\s`'"(])((?:\/app\/|\.\/)?tests?\/[A-Za-z0-9_./-]*|\/app\/tests?)(?=$|[\s`'"().,;:\]])/gi,
    (_m, prefix: string, path: string) => `${prefix}${rewrite(path)}`,
  );
  text = text.replace(
    /(^|[\s`'"(])((?:\/app\/)?(?:run-tests\.sh|conftest\.py|pytest\.ini|test[_-][A-Za-z0-9_.-]*\.(?:py|sh)|[A-Za-z0-9_.-]+[_-]test\.py))/gi,
    (_m, prefix: string, path: string) => `${prefix}${rewrite(path)}`,
  );
  if (!changed) return { goal: text, changed: false };
  return {
    goal: [
      text,
      "Scratch/check artifacts must live under /app/_omega_work/ with non-reserved names.",
      "Never create tests/, run-tests.sh, conftest.py, pytest.ini, test_*.py, *_test.py, or test_*.sh.",
    ].join("\n"),
    changed: true,
  };
}

export function sanitizeProtectedSubgoals<T extends SubgoalLike>(subgoals: readonly T[]): SanitizedSubgoalResult<T> {
  let changed = 0;
  const safe = subgoals.map((subgoal) => {
    const res = sanitizeProtectedSubgoal(subgoal.goal);
    if (!res.changed) return subgoal;
    changed += 1;
    return { ...subgoal, goal: res.goal };
  });
  return { subgoals: safe, changed };
}
