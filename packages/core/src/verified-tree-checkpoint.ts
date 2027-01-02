import { sha256Hex } from "./canonical-json.js";
import { settleRun, type CheckReceipt } from "./run-settlement/index.js";

export interface VerifiedTreeManifest {
  files: Record<string, { sha256: string; content: string }>;
  treeHash: string;
  score: number;
  verified: boolean;
  receipts: readonly CheckReceipt[];
}

export type TreePhase = "exploring" | "provisional" | "verified_best" | "improving" | "reserve" | "settled";

export function computeDeadlineReserveMs(totalBudgetMs: number): number {
  return Math.max(60_000, Math.round(totalBudgetMs * 0.10));
}

export function shouldStartNewModelTurn(totalBudgetMs: number, remainingMs: number): boolean {
  return remainingMs > computeDeadlineReserveMs(totalBudgetMs);
}

function validTree(tree: VerifiedTreeManifest): boolean {
  return tree.verified && Number.isFinite(tree.score) &&
    Object.entries(tree.files).every(([path, file]) =>
      !/[:\\\0]/u.test(path) && !path.split("/").some(part => !part || part === "." || part === ".." || part === ".git") &&
      sha256Hex(file.content) === file.sha256) &&
    settleRun({ changed: true, deliveredTreeHash: tree.treeHash, receipts: tree.receipts }).status === "verified";
}

export interface TreeRestore {
  path: string;
  expectedSha256: string;
  content: string;
}

/** Host must compare-and-swap each file against expectedSha256 at write time and rehash delivery. */
export function planBestTreeRestore(
  best: VerifiedTreeManifest | undefined,
  current: VerifiedTreeManifest,
  lastWrites: Readonly<Record<string, string>>,
): TreeRestore[] {
  if (!best || !validTree(best) || (validTree(current) && current.score >= best.score)) return [];
  const plan: TreeRestore[] = [];
  for (const [path, file] of Object.entries(best.files)) {
    if (!Object.hasOwn(current.files, path) || !Object.hasOwn(lastWrites, path)) continue;
    const live = current.files[path]!;
    if (live.sha256 !== file.sha256 && live.sha256 === lastWrites[path] && sha256Hex(live.content) === live.sha256) {
      plan.push({ path, expectedSha256: live.sha256, content: file.content });
    }
  }
  return plan;
}

export class VerifiedTreeCheckpoint {
  #phase: TreePhase = "exploring";
  #best?: VerifiedTreeManifest;

  get phase(): TreePhase { return this.#phase; }
  get best(): VerifiedTreeManifest | undefined { return structuredClone(this.#best); }

  observe(tree: VerifiedTreeManifest): void {
    if (this.#phase === "reserve" || this.#phase === "settled") return;
    if (validTree(tree) && (!this.#best || tree.score > this.#best.score)) {
      this.#best = structuredClone(tree);
      this.#phase = "verified_best";
    } else {
      this.#phase = !this.#best ? "provisional" : tree.treeHash === this.#best.treeHash ? "verified_best" : "improving";
    }
  }

  reserve(current: VerifiedTreeManifest, lastWrites: Readonly<Record<string, string>>): TreeRestore[] {
    if (this.#phase === "settled" || this.#phase === "reserve") return [];
    this.observe(current);
    this.#phase = "reserve";
    return planBestTreeRestore(this.#best, current, lastWrites);
  }

  settle(): void { this.#phase = "settled"; }
}
