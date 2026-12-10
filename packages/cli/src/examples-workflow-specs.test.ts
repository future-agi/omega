import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./index.js";

// The repository's shipped workflow specs (examples/README.md points users at them). The demo's
// drafter-to-reviewer route sets requireApproval, so its eval case carries the approval; without it
// the run parks on handoff:draft-review and every case fails. Keyless: the agents run on `echo`.
const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples");

let stdout: string;

beforeEach(() => {
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("the shipped workflow example specs", () => {
  it("workflow eval examples/omega.workflow.json --suite examples/omega.workflow.eval.json passes", async () => {
    await main([
      "workflow",
      "eval",
      path.join(examples, "omega.workflow.json"),
      "--suite",
      path.join(examples, "omega.workflow.eval.json"),
      "--json"
    ]);

    const output = JSON.parse(stdout) as { readonly passed: boolean; readonly passedCases: number; readonly failedCases: number };
    expect(output).toMatchObject({ passed: true, passedCases: 1, failedCases: 0 });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("workflow optimize --plan examples/omega.workflow.optimize.json accepts the reviewed team", async () => {
    await main(["workflow", "optimize", "--plan", path.join(examples, "omega.workflow.optimize.json"), "--json"]);

    const output = JSON.parse(stdout) as { readonly accepted: boolean; readonly selectedScore: number };
    expect(output).toMatchObject({ accepted: true, selectedScore: 1 });
    expect(process.exitCode ?? 0).toBe(0);
  });
});
