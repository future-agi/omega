// Challenge 2 of the ship-to-production tutorial: production also needs a person's sign-off. Add
// the requirement to the release policy, and attach the approval when it is given.
import type { AgentReleaseApproval } from "@future-agi/omega-core";
import { DESK_RELEASE_POLICY, gateRelease } from "../release-gate.ts";

export const WITH_SIGN_OFF = { ...DESK_RELEASE_POLICY, requireManualApproval: true };

export async function main(healthUrl: string, approvals: AgentReleaseApproval[] = []) {
  const release = await gateRelease(healthUrl, "1.4.0", { policy: WITH_SIGN_OFF, approvals });
  const signOff = release.gates.find((gate) => gate.id === "manual_approval");
  console.log(`${release.status}: manual_approval ${signOff?.status}`);
  return release;
}
