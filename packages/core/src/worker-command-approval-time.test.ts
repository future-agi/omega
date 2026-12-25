import { describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { createOmegaWorkerCommandApproval } from "./worker-command-approval.js";

const POLICY = { deny: ["tool"], requireApprovalFor: ["other"] };

/** The best of three runs, in milliseconds: a busy machine disturbs one, not all. */
function timeOf(command: string): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3 && best > 200; run += 1) {
    const start = performance.now();
    createOmegaWorkerCommandApproval({ command, policy: POLICY });
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Texts made of a few pieces in a row, repeated. The same ones in every run. */
function repeatedTexts(count: number): string[] {
  const pieces = "$( ) (( )) ${ } [ ] ' \" ` a = ; # / < > | & { x: -"
    .split(" ")
    .concat([" ", "\n", "$"]);
  let seed = 20_251;
  const next = (below: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (seed >> 8) % below;
  };
  return Array.from({ length: count }, () => {
    const unit = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
    return unit.repeat(8 + next(60));
  });
}

describe("the time the command check takes", () => {
  it("stays short on repeated text, whatever it is made of", () => {
    const slow = repeatedTexts(600).filter((text) => timeOf(text) > 1_500);
    expect(slow).toEqual([]);
  }, 120_000);

  it("leaves the answer to a long ordinary line as it is", () => {
    const table = Array.from(
      { length: 900 },
      (_, row) => `{"id": ${row}, "name": "\${USER}", "sum": $((${row} + 1))}`,
    );
    for (const command of [
      `cat <<E > a.json\n[${table.join(",\n")}]\nE`,
      Array.from(
        { length: 400 },
        (_, row) => `x${row}="\${y:-$(echo ${row})}"; echo $((x${row} + 1))`,
      ).join("\n"),
    ]) {
      expect(createOmegaWorkerCommandApproval({ command, policy: POLICY }).decision).toBe(
        "allowed",
      );
    }
  });

  it("runs a long ordinary script beside a rule for another program", async () => {
    const lines = Array.from(
      { length: 700 },
      (_, row) => `a${row}="\${A${row}:-$(basename "\${B:-/tmp/x}")}"`,
    );
    const sandbox = new LocalSandbox({
      mode: "local",
      root: process.cwd(),
      commandApproval: { allow: ["*"], deny: ["tool"] },
    });
    const { refusal } = await sandbox.inspectCommand({
      command: "bash",
      args: ["-c", lines.join("\n")],
    });
    expect(refusal).toBeUndefined();
  });
});
