/**
 * What `omega chat` says, on stderr, when a contract check the person asked for (`--contract-verifier on`) did not check
 * the work: the check fails open, so without this line an unchecked answer looks like a checked one. Fixed words only;
 * the provider's own text is never repeated.
 */
import type { ChatContractVerifierSetting } from "./headless-contract-verifier.js";

const WHY: Readonly<Record<string, string>> = {
  provider_error: "its model call failed",
  timeout: "it ran out of time",
  deadline: "too little of the run's time was left",
  unparsed_verdict: "it gave no clear verdict",
  turn_budget_exhausted: "it gave no verdict within its steps",
};

const GATE_OFF =
  "omega chat: the contract check did not run, because the verify gate is off and turns every check off.\n";

/** Follows one turn's trace; `notice()` is the line to print after it, or undefined when a check gave a verdict. */
export function createContractCheckWatch(input: { readonly gateOff: boolean }): {
  readonly observe: (event: { readonly kind: string; readonly data?: unknown }) => void;
  readonly notice: () => string | undefined;
} {
  let reason: string | undefined;
  let failed = false; // the line about what failed says how the last check ended (contract-verification-failure.ts)
  return {
    observe(event) {
      if (event.kind !== "model.contract_verify.completed") return;
      const data = (event.data ?? {}) as { verdict?: unknown; abstainReason?: unknown };
      if (data.verdict !== "abstain") failed = data.verdict === "fail";
      reason = data.verdict === "abstain" ? String(data.abstainReason) : undefined;
    },
    notice() {
      if (input.gateOff) return GATE_OFF;
      // The person's own stop needs no explanation.
      if (reason === undefined || reason === "aborted" || failed) return undefined;
      const why = Object.hasOwn(WHY, reason) ? WHY[reason] : "it could not finish";
      return `omega chat: the contract check did not check this work: ${why}. The answer stands as the model gave it.\n`;
    },
  };
}

/** The line for a chat that keeps reading messages, where `--contract-verifier on` has no effect; else undefined. */
export function contractCheckLaunchNotice(input: {
  readonly setting: ChatContractVerifierSetting | undefined;
  readonly oneShot: boolean;
}): string | undefined {
  if (input.setting !== "on" || input.oneShot) return undefined;
  return 'omega chat: --contract-verifier on has no effect in this chat. It checks runs that get their message on the command line: omega chat --contract-verifier on "<message>".\n';
}
