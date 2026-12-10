/**
 * forge-governed-wiring.ts — resolve the chat runtime's GOVERNED forge admission seam (Phase 9A activation).
 *
 * The core `RuntimeToolForge` accepts an optional `governedAdmission` seam that routes a freshly-forged
 * tool's ADOPTION through the ONE promotion kernel (executed empowerment probes -> honest receipt ->
 * `decidePromotion` -> durable ledger -> store-on-promote) instead of the loop's inline gate. This module is
 * the app-layer wiring that constructs that seam for the local code-worker chat runtime, BEHIND an explicit
 * opt-in flag (`--forge-governed` / `OMEGA_FORGE_GOVERNED=1`), default OFF.
 *
 * Honest, fail-closed defaults:
 *   - flag OFF => `{}` (no seam) => the forge's adoption path is byte-identical to today;
 *   - flag ON but no durable forged-tool store / state root => NO seam + a warning (governed admission has
 *     nowhere to promote into and no state root for its ledger; we never fake an in-memory ledger for a
 *     "governed" claim). The forge still runs UNGOVERNED that session, loudly noted;
 *   - flag ON with a real store + state root => a seam over a DURABLE JSONL promotion ledger written under
 *     the chat's state root (the dev-fallback when no daemon ledger is wired), the runtime's REAL forged-tool
 *     store, and the default honest probe-plan builder.
 */

import { dirname, join } from "node:path";
import {
  buildDefaultForgeProbePlan,
  createForgeGovernedAdmission,
  type ForgeGovernedAdmission,
  type ForgedToolStore
} from "@omega/core";
import { createPromotionLedger } from "@omega/core/harness-os-runtime";

/** The dev-fallback promotion-ledger filename written under the chat's state root. */
export const CHAT_FORGE_GOVERNANCE_LEDGER_FILE = "promotions.jsonl";

/** True IFF governed forge admission was explicitly opted into (flag or env), not negated. */
export function chatForgeGovernedRequested(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (args.includes("--no-forge-governed")) return false;
  const envOn = env.OMEGA_FORGE_GOVERNED === "1" || env.OMEGA_FORGE_GOVERNED === "true";
  return args.includes("--forge-governed") || envOn;
}

/**
 * Where the dev-fallback promotion ledger lives: alongside a shared forged-tool store when one is set (so the
 * ledger and the tools it governs sit together), else under the durable mind/state root. `undefined` when
 * neither is available (governed admission then cannot be wired).
 */
export function resolveChatForgeGovernanceLedgerPath(
  forgedToolStorePath: string | undefined,
  mindDir: string | undefined
): string | undefined {
  if (forgedToolStorePath !== undefined && forgedToolStorePath.trim().length > 0) {
    return join(dirname(forgedToolStorePath.trim()), CHAT_FORGE_GOVERNANCE_LEDGER_FILE);
  }
  if (mindDir !== undefined && mindDir.trim().length > 0) {
    return join(mindDir.trim(), CHAT_FORGE_GOVERNANCE_LEDGER_FILE);
  }
  return undefined;
}

export interface ResolveChatForgeGovernedInput {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** The runtime's REAL forged-tool store (store-on-promote target). Undefined ⇒ no durable store. */
  readonly forgedToolStore: ForgedToolStore | undefined;
  /** Explicit shared forged-tool store path, when one is configured (else undefined ⇒ per-mind store). */
  readonly forgedToolStorePath: string | undefined;
  /** The durable mind/state root (where the dev-fallback ledger is written when no shared path is set). */
  readonly mindDir: string | undefined;
  /** The forging agent id — the PRODUCER the kernel checks verifier-independence against. */
  readonly forgedByAgentId: string;
  /** Injected ISO clock for deterministic ledger timestamps in tests. Defaults to wall time. */
  readonly nowIso?: () => string;
}

export interface ChatForgeGovernedResolution {
  /** The seam to pass to `RuntimeToolForge`. Absent ⇒ ungoverned (flag off, or requested-but-unsatisfiable). */
  readonly governedAdmission?: ForgeGovernedAdmission;
  /** The resolved ledger path when a seam was built (telemetry). */
  readonly ledgerPath?: string;
  /** Set when governed was REQUESTED but could not be satisfied — surface once so the user knows why. */
  readonly warning?: string;
}

/**
 * Resolve the governed-admission seam for the chat forge. Flag off ⇒ `{}` (byte-identical). Flag on ⇒ a seam
 * over a durable JSONL ledger + the real store + the default probe plan, or a warning when the durable state
 * needed to govern is absent (never a silent ungoverned adoption dressed as governed).
 */
export function resolveChatForgeGovernedAdmission(input: ResolveChatForgeGovernedInput): ChatForgeGovernedResolution {
  if (!chatForgeGovernedRequested(input.args, input.env)) {
    return {}; // opt-in OFF — the forge adoption path stays byte-identical to today
  }
  const ledgerPath = resolveChatForgeGovernanceLedgerPath(input.forgedToolStorePath, input.mindDir);
  if (input.forgedToolStore === undefined || ledgerPath === undefined) {
    return {
      warning:
        "--forge-governed requested but no durable forged-tool store / state root is set " +
        "(set OMEGA_CODE_WORKER_MIND_DIR or --forged-tool-store); the forge runs UNGOVERNED this session."
    };
  }
  const nowIso = input.nowIso ?? ((): string => new Date().toISOString());
  const ledger = createPromotionLedger(nowIso, { filePath: ledgerPath });
  const governedAdmission = createForgeGovernedAdmission({
    deps: { ledger, nowIso },
    forgedByAgentId: input.forgedByAgentId,
    buildProbePlan: buildDefaultForgeProbePlan
  });
  return { governedAdmission, ledgerPath };
}
