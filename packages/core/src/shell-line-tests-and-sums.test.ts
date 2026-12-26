/** Tests in `[[ … ]]` and sums in `((…))`, over several lines and with groups, are judged as before. */
import { describe, expect, it } from "vitest";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

describe("a test or a sum that Bash knows", () => {
  it.each([
    "[[ -f a &&\n -f b ]] && echo c",
    "[[ -f a\n && -f b\n]] && echo c",
    "[[\n -f a\n]] && echo c",
    "[[ !\n -f a ]] && echo c",
    "[[ ( -f a ||\n -f b ) && -n $x ]] && echo c",
    "[[ $x == @(add|rm) ]] && echo c",
    "[[ $x =~ ^(add|rm)$ ]] && echo c",
    "[[ $x =~ add|rm ]] && echo c",
    "[[ $x == a* || $x < b ]]\necho c",
    "if [[ $x == a\n\n]]; then echo c; fi",
    "[[ ! -f a && ( -n $x || $y -gt 3 ) ]] && echo c",
    "[[ $a < $b && ! $c ]] && echo c",
    "[[ $x == a # why\n]] && echo c",
    "[[ $1 == rm || $2 -nt a ]] && echo c",
    "[[ ( -f a || -f b ) && ! ( $x == @(c|d) ) ]] && echo c",
    "((x > 1)) && echo c",
    "((x = $(echo 1; echo 2))) || echo c",
    "for ((i = 0; i < 3; i++)); do echo $i; done",
  ])("is judged as before: %j", (line) => {
    expect(decide(line, { allow: ["echo"] })).toBe("allowed");
    expect(decide(line, { deny: ["rm"] })).toBe("allowed");
    expect(decide(line, { requireApprovalFor: ["rm"] })).toBe("allowed");
    expect(decide(line, {})).toBe("allowed");
  });

  it("is covered by an allow list that names its commands", () => {
    const line = "if ((Test-Path a.txt)) { ls }";
    expect(decide(line, { allow: ["ls", "Test-Path"] })).toBe("allowed");
  });
});
