import type { CheckReceipt } from "./index.js";

export type ChangeOrigin = "agent_edit" | "command_side_effect" | "pre_existing";

export interface DirtyPath {
  path: string;
  origin: ChangeOrigin;
  created: boolean;
  referenced: boolean;
  userModified: boolean;
  lastWriteHash?: string;
  currentHash?: string;
}

/** The initial dirty set always takes precedence. A user edit protects a path for the rest of the run. */
export class ChangeLedger {
  readonly #entries = new Map<string, DirtyPath>();
  constructor(initialDirty: readonly string[]) {
    for (const path of initialDirty) {
      this.#entries.set(path, { path, origin: "pre_existing", created: false, referenced: false, userModified: false });
    }
  }

  record(change: DirtyPath): void {
    const prior = this.#entries.get(change.path);
    if (prior?.origin === "pre_existing") return;
    this.#entries.set(change.path, {
      ...change,
      origin: prior?.origin === "agent_edit" ? prior.origin : change.origin,
      created: prior?.created ?? change.created,
      userModified: Boolean(prior?.userModified || change.userModified),
      referenced: Boolean(prior?.referenced || change.referenced),
    });
  }

  entries(): DirtyPath[] { return Array.from(this.#entries.values(), entry => ({ ...entry })); }
}

/** Plans only. The host must recheck ownership and hash before moving a regular file to private state. */
export function reconcileWorkspaceClutter(entries: readonly DirtyPath[]) {
  const unique = new Map<string, DirtyPath | null>();
  for (const entry of entries) unique.set(entry.path, unique.has(entry.path) ? null : entry);
  return [...unique.values()].flatMap(entry => {
    if (!entry || entry.origin !== "command_side_effect" || !entry.created || entry.referenced ||
        entry.userModified || !entry.lastWriteHash || entry.currentHash !== entry.lastWriteHash ||
        /[:\\\0]/u.test(entry.path) || entry.path.split("/").some(p => !p || p === "." || p === ".." || p === ".git")) return [];
    return [{ action: "quarantine" as const, path: entry.path, expectedHash: entry.lastWriteHash }];
  });
}

export const DEFAULT_SCOPE_THRESHOLDS = { maxFiles: 13, maxLines: 277, maxAddedBytes: 102400 } as const;

export function evaluateScopeReview(
  diff: { files: number; lines: number; addedBytes?: number; reviewed?: boolean },
  thresholds: { maxFiles: number; maxLines: number; maxAddedBytes?: number } = DEFAULT_SCOPE_THRESHOLDS,
) {
  if (!diff.reviewed && (diff.files >= thresholds.maxFiles || diff.lines >= thresholds.maxLines ||
      (diff.addedBytes ?? 0) >= (thresholds.maxAddedBytes ?? DEFAULT_SCOPE_THRESHOLDS.maxAddedBytes))) {
    return { action: "justify_or_revert", prompt: "Justify each change against the request or revert your unrelated changes.", blocking: false } as const;
  }
  return { action: "continue", blocking: false } as const;
}

export interface ReproductionRequirement {
  baseTreeHash: string;
  finalTreeHash: string;
  infeasibleReason?: string;
}

export function evaluateReproductionReceipt(receipts: readonly CheckReceipt[], requirement?: ReproductionRequirement) {
  const checks = receipts.filter(r => r.kind === "reproduction" && r.command.trim() && r.treeHash);
  const reason = requirement?.infeasibleReason?.trim();
  if (reason) return { satisfied: true, reason };
  const base = requirement?.baseTreeHash ?? checks[0]?.treeHash;
  const final = requirement?.finalTreeHash ?? checks.at(-1)?.treeHash;
  const satisfied = base !== final && checks.some(failure =>
    failure.treeHash === base && Number.isInteger(failure.exitCode) && failure.exitCode > 0 &&
    checks.some(pass => pass.command === failure.command && pass.treeHash === final &&
      pass.timestampMs >= failure.timestampMs && pass.exitCode === 0 && !pass.newlyFailing.length));
  return { satisfied };
}
