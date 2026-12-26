import type { AdversarialVerifyInput } from "@omega/core";
import { isConversationalTurn } from "../society/engagement-gate.js";

/** Core puts the parts of the check's `task` under this key (askedOfRun): what the run was asked, and what the person said while it worked. */
const ASKED_IN_PARTS: unique symbol = Symbol.for("omega.adversarial-verify.asked-in-parts");

type Asked = Pick<AdversarialVerifyInput, "task"> & {
  readonly [ASKED_IN_PARTS]?: { readonly first: string; readonly later: readonly string[] };
};

/** Whether the person only asked something, so that there is no order to check against: neither at first nor in what they typed since. */
export function onlyAsked(input: Asked): boolean {
  const parts = Object.hasOwn(input, ASKED_IN_PARTS) ? input[ASKED_IN_PARTS] : undefined;
  return parts === undefined
    ? isConversationalTurn(input.task)
    : [parts.first, ...parts.later].every(isConversationalTurn);
}
