/**
 * headless-contract-verifier.ts — Headless `omega chat "<prompt>"` wiring for the clean-context
 * Design-by-Contract + QuickCheck executable verifier (`Contract-Verify-Refine`, CLTH).
 *
 * Defaults ON for one-shot headless runs backed by a real (non-echo) model provider, and OFF for
 * interactive TTY sessions (which already run the interactive skeptic) or when disabled via
 * `--contract-verifier off` or `OMEGA_CONTRACT_VERIFIER=off`.
 */

import type { ModelProvider } from "@omega/core";
import { OFFLINE_ECHO_PROVIDER_ID } from "./omega-runtime.js";

export const CHAT_CONTRACT_VERIFIER_FLAG = "--contract-verifier";
export const CHAT_CONTRACT_VERIFIER_ENV = "OMEGA_CONTRACT_VERIFIER";

export type ChatContractVerifierSetting = "on" | "off";

export function resolveChatContractVerifierSetting(
  args: readonly string[],
  env: NodeJS.ProcessEnv
): ChatContractVerifierSetting {
  let fromFlag: ChatContractVerifierSetting | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === CHAT_CONTRACT_VERIFIER_FLAG) {
      const next = args[i + 1]?.trim().toLowerCase();
      if (next === "on" || next === "off") fromFlag = next;
    } else if (token.startsWith(`${CHAT_CONTRACT_VERIFIER_FLAG}=`)) {
      const val = token.slice(CHAT_CONTRACT_VERIFIER_FLAG.length + 1).trim().toLowerCase();
      if (val === "on" || val === "off") fromFlag = val;
    }
  }
  if (fromFlag !== undefined) return fromFlag;
  const fromEnv = env[CHAT_CONTRACT_VERIFIER_ENV]?.trim().toLowerCase();
  if (fromEnv === "on" || fromEnv === "1" || fromEnv === "true") return "on";
  if (fromEnv === "off" || fromEnv === "0" || fromEnv === "false") return "off";
  // Default OFF so solver-owned in-context `preFinishCheck` runs with full stateful awareness and
  // zero observer-effect side effects; opt in via `--contract-verifier on` or `OMEGA_CONTRACT_VERIFIER=on`.
  return "off";
}

export function chatHeadlessContractVerifierOption(input: {
  readonly oneShot: boolean;
  readonly setting: ChatContractVerifierSetting;
  readonly provider: ModelProvider;
  readonly workspaceRoot: string;
}): {
  readonly contractVerifier?: {
    readonly provider: ModelProvider;
    readonly workspaceRoot: string;
    readonly allowShellProbes: boolean;
    readonly maxRepairCycles: number;
    readonly maxTurns: number;
    readonly maxOutputTokens: number;
    readonly timeoutMs: number;
  };
} {
  if (!input.oneShot || input.setting === "off") return {};
  if (input.provider.id === OFFLINE_ECHO_PROVIDER_ID) return {};
  return {
    contractVerifier: {
      provider: input.provider,
      workspaceRoot: input.workspaceRoot,
      allowShellProbes: false,
      maxRepairCycles: 1,
      maxTurns: 4,
      maxOutputTokens: 16_384,
      timeoutMs: 45_000
    }
  };
}
