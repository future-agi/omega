/** Sums that go over several lines, with comments, are judged as before. */
import { describe, expect, it } from "vitest";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

describe("a sum over several lines", () => {
  it.each([
    "total=$((\n  $(wc -l < a) + # the first\n  $(wc -l < b)\n))",
    "echo $((\n  1 + # one\n  2\n))",
    "((\n  n = $(wc -l < a) # lines\n))\necho $n",
    "( (cd a && make) # $(date)\n)",
    "((cd a && make); (cd b && make) # both\n)",
  ])("is allowed as before when no rule is about its commands: %j", (line) => {
    expect(decide(line, { deny: ["touch"] })).toBe("allowed");
    expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("allowed");
    expect(decide(line, {})).toBe("allowed");
  });
});
