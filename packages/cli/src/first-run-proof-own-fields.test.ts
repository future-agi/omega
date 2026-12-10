/**
 * `omega first-run evidence` takes a result file's verdict from the file's own fields. With `status` set on
 * Object.prototype, and a result file that holds no verdict and no status, the file read as passed with the inherited
 * status (first-run-command.ts `readFirstRunProofOutcome`), and the eval-result receipt counted as complete. The case
 * runs on a clean Object.prototype first (the control), then under the pollution, and expects the clean outcome again.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../scripts/lib/pollution-harness.mjs";
import { firstRunCommand } from "./first-run-command.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];

/** One `first-run evidence --eval-result` in a fresh directory whose result file holds no verdict: the receipt it records. */
async function evalReceipt(): Promise<string> {
  const target = await mkdtemp(path.join(tmpdir(), "omega-first-run-own-"));
  try {
    await mkdir(path.join(target, ".omega/results"), { recursive: true });
    await writeFile(path.join(target, ".omega/results/eval.json"), "{\"note\":\"a run log, not a verdict\"}\n", "utf8");
    let stdout = "";
    const code = await firstRunCommand(["evidence", "--dir", target, "--eval-result", ".omega/results/eval.json", "--json"], {
      stdout: { write(chunk: string) { stdout += chunk; } }
    });
    const receipt = (JSON.parse(stdout) as {
      readonly evidence: { readonly receipts: { readonly evalResult: { readonly passed: boolean; readonly status?: string } } };
    }).evidence.receipts.evalResult;
    return `${code} passed=${String(receipt.passed)} status=${String(receipt.status)}`;
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}

describe("first-run result files", () => {
  it("a result file with no verdict of its own is not a pass, whatever status Object.prototype holds", async () => {
    expect(await evalReceipt(), CONTROL).toBe("0 passed=false status=unverified");
    for (const mode of MODES) expect(await withPollution(mode.options({ status: "passed" }), evalReceipt), mode.name).toBe("0 passed=false status=unverified");
  });
});
