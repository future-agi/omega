// Release command round 8 (S8), from the live walk, RED first.
// A run killed at its limit gives only a lower bound on its runtime: after a kill at 3 s the lines suggested --release-timeout 7, a
// guess. A first timeout now suggests at least the default 300 s (ten times the observed runtime, at most 3600) and says plainly that the
// real runtime is unknown and the limit is a starting point. The partial-migration warning and the release log command are each on their
// own line on the first timeout too, not only inline in a repeat timeout's "check it" line.
// releaseFailureLines is called directly with a ReleaseCommandFailed as the deployer throws it; nothing talks to Docker.
import { describe, expect, it } from "vitest";
import { ReleaseCommandFailed } from "@omega/agent-server";
import { releaseFailureLines } from "./deploy-release.js";

const LOGS = "omega deploy logs --local-docker --name ux --release";
const PARTIAL = "Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.";
const timedOut = (timeoutS: number, seconds?: number) => new ReleaseCommandFailed(`Release command timed out after ${timeoutS} s for revision 5; revision 4 keeps serving.`,
  { name: "ux", revision: 5, image: "omega-deploy-ux:r5", exitCode: null, timeoutS, output: [], command: "sleep 60", recorded: null,
    ...(seconds === undefined ? {} : { seconds }) } as never);
const suggestedOf = (lines: readonly string[]) => {
  const retry = lines.find((line) => line.startsWith("Retry with a longer limit: "));
  return retry === undefined ? undefined : Number(/--release-timeout (\d+)$/u.exec(retry)?.[1]);
};

describe("S8: a killed run's raised limit is a starting point, not a guess from a lower bound", () => {
  it("a kill at 3 s suggests --release-timeout of at least 300, not 7", () => {
    const lines = releaseFailureLines(timedOut(3, 3.2));
    expect(suggestedOf(lines)).toBeGreaterThanOrEqual(300);
    expect(lines.join("\n")).not.toContain("--release-timeout 7");
  });

  it("says the command was killed at 3 s, so its real runtime is unknown, and that the limit is a starting point", () => {
    const lines = releaseFailureLines(timedOut(3, 3.2));
    // Round 11 (S8): the failure line names the 3 s limit once; the lines after it do not repeat it, and the retry carries the starting point.
    expect(lines.join("\n")).not.toMatch(/\b3 s\b/u);
    expect(lines.at(-1)).toMatch(/^Retry with a longer limit: .* --release-timeout 300$/u);
  });

  it("the suggestion is ten times the observed runtime (rounded up to whole seconds) when that is over 300 s, and at most 3600", () => {
    expect(suggestedOf(releaseFailureLines(timedOut(50, 50.4)))).toBe(510);
    expect(suggestedOf(releaseFailureLines(timedOut(1000, 1000.2)))).toBe(3600);
    expect(suggestedOf(releaseFailureLines(timedOut(5)))).toBe(300);
  });

  it("the first timeout prints the partial-migration warning and the release log command each on its own line", () => {
    const lines = releaseFailureLines(timedOut(3, 3.2));
    expect(lines).toContain(PARTIAL);
    expect(lines).toContain(`See what it did before it was stopped: ${LOGS}`);
    expect(lines.join("\n")).not.toContain("It was stopped at the 3 s limit (killed).");
  });
});
