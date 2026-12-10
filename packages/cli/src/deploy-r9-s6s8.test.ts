// Release command round 9 (S6, S8), RED first.
// S6: a left-out secret already set in this shell is told by a status line outside the paste block ("(API_KEY is already set in this
// shell; nothing to do)"), without an indented line that reads like a command; a failed command’s retry follows the placeholder instruction.
// S8: a timeout names the release log right under the kill and partial-migration lines (even when output was printed), asks for the
// database to be checked and the command to be safe to run again before the retry, says "finish sooner / runtime unknown / limit" in one
// sentence, and the recorded command reads "A deploy without --release-command still runs the recorded one:".
// releaseFailureLines and releaseStatusLines are called directly; nothing talks to Docker.
import { describe, expect, it } from "vitest";
import { ReleaseCommandFailed } from "@omega/agent-server";
import { releaseFailureLines, releaseStatusLines } from "./deploy-release.js";

const LOGS = "omega deploy logs --local-docker --name ux --release";
const KILLED = "It was stopped at the 3 s limit (killed).";
const PARTIAL = "Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.";
const failed = (exitCode: number | null, extra: Record<string, unknown> = {}) => new ReleaseCommandFailed(`Release command failed for revision 5; revision 4 keeps serving.`,
  { name: "ux", revision: 5, image: "omega-deploy-ux:r5", exitCode, timeoutS: exitCode === null ? 3 : 300, output: [], command: "node migrate.js", recorded: null, ...extra } as never);
const dropped = { names: ["API_KEY", "DB_PASSWORD"], revision: 4 };

describe("S6: the secret step and the retry template", () => {
  // Round 11 (S6): a left-out secret already set in this shell gets no line at all (no "nothing to do" aside, no export with a
  // placeholder value); one not set is named in the lead-in for export.
  it("a left-out secret already set in this shell gets a status line outside the paste block, not an indented one", () => {
    const lines = releaseFailureLines(failed(3), { dropped, processEnv: { API_KEY: "set" } });
    expect(lines.join("\n")).not.toContain("nothing to do");
    expect(lines.filter((line) => line.startsWith("  ") && line.includes("API_KEY is"))).toEqual([]);
    expect(lines).toContain("Fix the command, then deploy again. To keep DB_PASSWORD (left out of this deploy), export it in this shell first.");
    expect(lines.join("\n")).not.toContain("<value>");
  });

  it("the same status line on a timeout's retry", () => {
    const lines = releaseFailureLines(failed(null), { dropped, processEnv: { API_KEY: "set" } });
    expect(lines.join("\n")).not.toContain("nothing to do");
    expect(lines).toContain("To keep DB_PASSWORD (left out of this deploy), export it in this shell first.");
  });

  it("the placeholder instruction comes before the retry, the export lines before it too", () => {
    const lines = releaseFailureLines(failed(3), { dropped, processEnv: {} });
    const retry = lines.findIndex((line) => line.startsWith("  omega deploy --local-docker --name ux") && line.includes("--release-command '<corrected command>'"));
    const edit = lines.indexOf("Put the corrected command in place of <corrected command> in this line (as printed, it is refused):");
    const exported = lines.indexOf("Fix the command, then deploy again. To keep API_KEY and DB_PASSWORD (left out of this deploy), export them in this shell first.");
    expect(retry).toBeGreaterThan(-1);
    expect(edit).toBeGreaterThan(-1);
    expect(exported).toBeGreaterThan(-1);
    expect(exported).toBeLessThan(edit);
    expect(edit).toBe(retry - 1);
    expect(lines.join("\n")).not.toContain("Edit the release command above");
  });

  it("without a secret step the edit instruction still comes first, the retry on its own line", () => {
    const lines = releaseFailureLines(failed(3));
    const index = lines.indexOf("Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):");
    expect(index).toBeGreaterThan(-1);
    expect(lines[index + 1]).toBe("  omega deploy --local-docker --name ux --release-command '<corrected command>'");
    expect(lines.join("\n")).not.toContain("Edit the release command above");
  });
});

describe("S8: the timeout lines", () => {
  // Round 11 (S8): the failure line names the limit; the lines after it are the one-line warning, the release log, then the retry.
  it("the kill, partial-migration and logs lines come first, in that order, even when output was printed", () => {
    for (const output of [[], ["migrating"]]) {
      const lines = releaseFailureLines(failed(null, { output, seconds: 3.2 }));
      const warned = lines.indexOf(PARTIAL);
      expect(warned).toBeGreaterThan(-1);
      expect(lines[warned + 1]).toBe(`See what it did before it was stopped: ${LOGS}`);
      expect(lines.join("\n")).not.toContain(KILLED);
    }
  });

  it("before the retry: check the database and that the command is safe to run again", () => {
    const lines = releaseFailureLines(failed(null, { seconds: 3.2 }));
    const check = lines.indexOf(PARTIAL);
    const retry = lines.findIndex((line) => line.startsWith("Retry with a longer limit: "));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(retry);
  });

  it("finish sooner, the unknown runtime, the suggested limit and the 3600 s maximum are one sentence", () => {
    // Round 11 (S8): the limit is named once, by the failure line; the retry carries the suggested limit, with no sentence repeating it.
    const lines = releaseFailureLines(failed(null, { seconds: 3.2 }));
    expect(lines.join("\n")).not.toMatch(/\b3 s\b/u);
    expect(lines.at(-1)).toBe("Retry with a longer limit: omega deploy --local-docker --name ux --release-command 'node migrate.js' --release-timeout 300");
    expect(lines.join("\n")).not.toContain("Make the command finish sooner, or raise its limit");
    expect(lines.join("\n")).not.toContain("is a starting point.");
  });

  it("the logs command is never printed on two lines in a row", () => {
    for (const output of [[], ["migrating"]]) {
      const lines = releaseFailureLines(failed(null, { output, seconds: 3.2 }));
      lines.forEach((line, index) => { if (index > 0 && line.includes(LOGS)) expect(lines[index - 1]).not.toContain(LOGS); });
    }
  });

  it("the recorded command after a failure reads as what the next deploy runs", () => {
    // Round 11 (S6): the failure block is the cause plus the choices; the recorded command is told by status, not here.
    const lines = releaseFailureLines(failed(3, { recorded: "node scripts/migrate.mjs" }));
    expect(lines.join("\n")).not.toContain("still runs the recorded one");
    expect(lines.join("\n")).not.toContain("is unchanged");
  });

  it("status under a failure headline says the command is still recorded and the next deploy runs it", () => {
    const record = { release: { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" }, revisions: [
      { revision: 4, status: "live", createdAt: "2026-11-01T00:00:00.000Z" },
      { revision: 5, status: "failed", createdAt: "2026-11-02T00:00:00.000Z", failure: "release command exit 3" }] };
    const lines = releaseStatusLines(record, "ux");
    expect(lines.slice(-3)).toEqual(["  Still recorded (the next deploy runs it):", "    Command   node scripts/migrate.mjs", "    Timeout   300 s"]);
  });
});
