// OmegaWorkerCommandApprovalPolicy: rules on top of the risk grade. Precedence: deny, then
// requireApprovalFor, then the risk limit, then the allow list (defaultDecision for the rest).
import { createOmegaWorkerCommandApproval, type OmegaWorkerCommandApprovalPolicy } from "@omega/core";

const policy: OmegaWorkerCommandApprovalPolicy = {
  deny: ["*git push*"], // (1)
  requireApprovalFor: ["re:^npm (publish|unpublish)\\b"], // (2)
  autoApproveMaxRisk: "low", // (3)
  allow: ["npm test", "npm run *", "git status", "git diff*"], // (4)
  defaultDecision: "denied" // (5)
};

const LINES = [
  "npm test",
  "npm run build",
  "git diff --stat",
  "bash -lc git push origin main",
  "npm publish",
  "npm install left-pad",
  "make release"
];

export async function main() {
  const lines: string[] = [];
  for (const command of LINES) {
    const approval = createOmegaWorkerCommandApproval({ command, policy });
    lines.push(`${command.padEnd(30)} ${approval.decision.padEnd(18)} ${approval.reasons[0]}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
