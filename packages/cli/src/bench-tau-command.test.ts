import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  benchTauGateCommand,
  benchTauImportCommand,
  benchTauPlanCommand
} from "./bench-tau-command.js";

describe("bench tau CLI commands", () => {
  it("plans tau-bench repeated-trial runs from the CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-tau-plan-"));
    try {
      const manifestOut = path.join(tmp, "tau-manifest.json");
      const output = await captureJson(() => benchTauPlanCommand([
        "--agent-llm",
        "futureagi/omega-frontier",
        "--user-llm",
        "openai/gpt-5.2",
        "--num-trials",
        "4",
        "--save-to-prefix",
        "omega-tau",
        "--out",
        manifestOut,
        "--json"
      ]));

      expect(output).toMatchObject({
        out: manifestOut,
        manifest: {
          protocol: "omega-tau-bench-reference-run-manifest/v0",
          domains: ["airline", "retail", "telecom"],
          passK: [1, 2, 3, 4],
          integrity: {
            leaderboardComparableCandidate: true
          }
        }
      });
      expect(JSON.parse(await readFile(manifestOut, "utf8"))).toMatchObject({
        protocol: "omega-tau-bench-reference-run-manifest/v0",
        agentLlm: "futureagi/omega-frontier"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports and gates tau-bench results from the CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-tau-import-"));
    try {
      const runDir = await createTauResultsFixture(tmp, "retail");
      const evidenceOut = path.join(tmp, "tau-evidence.json");
      const importOutput = await captureJson(() => benchTauImportCommand([
        runDir,
        "--out",
        evidenceOut,
        "--json"
      ]));

      expect(importOutput).toMatchObject({
        out: evidenceOut,
        evidence: {
          protocol: "omega-tau-bench-reference-run-evidence/v0",
          summary: {
            domains: ["retail"],
            totalSimulations: 8,
            successRate: 0.75,
            passAtK: {
              "1": expect.any(Number),
              "4": expect.any(Number)
            }
          },
          integrity: {
            transcriptsRedacted: true,
            rawMessagesImported: false,
            rawTicksImported: false
          }
        }
      });
      expect(importOutput.evidence.summary.passAtK["4"]).toBeCloseTo(0.5);
      expect(JSON.stringify(importOutput)).not.toContain("PRIVATE CUSTOMER TRANSCRIPT");

      const gateOut = path.join(tmp, "tau-gate.json");
      const gateOutput = await captureJson(() => benchTauGateCommand([
        evidenceOut,
        "--min-pass-at-k",
        "1:0.7",
        "--required-domain",
        "retail",
        "--max-infrastructure-errors",
        "0",
        "--out",
        gateOut,
        "--json"
      ]));

      expect(gateOutput).toMatchObject({
        out: gateOut,
        gate: {
          passed: true,
          evidenceId: importOutput.evidence.id,
          evalResult: {
            passed: true,
            metadata: expect.objectContaining({
              source: "tau-bench-reference",
              benchmark: "tau-bench",
              domains: ["retail"]
            })
          }
        }
      });
      expect(JSON.parse(await readFile(gateOut, "utf8"))).toMatchObject({
        passed: true,
        metadata: expect.objectContaining({
          source: "tau-bench-reference",
          benchmark: "tau-bench"
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function captureJson(run: () => Promise<number>, expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await run();
    expect(code).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function createTauResultsFixture(root: string, domain: string): Promise<string> {
  const runDir = path.join(root, `tau-${domain}`);
  await mkdir(runDir, { recursive: true });
  const simulations = [
    ...simulationRows("task-a", [1, 1, 1, 1]),
    ...simulationRows("task-b", [1, 0, 1, 0])
  ];
  await writeFile(path.join(runDir, "results.json"), JSON.stringify({
    info: {
      git_commit: "1746a25",
      num_trials: 4,
      max_steps: 200,
      max_errors: 10,
      seed: 300,
      agent_info: {
        implementation: "llm_agent",
        llm: "futureagi/omega-frontier",
        llm_args: {}
      },
      user_info: {
        implementation: "user_simulator",
        llm: "openai/gpt-5.2",
        llm_args: {}
      },
      environment_info: {
        domain_name: domain
      }
    },
    tasks: [
      { id: "task-a", instruction: "PRIVATE TASK CONTENT" },
      { id: "task-b", instruction: "PRIVATE TASK CONTENT" }
    ],
    simulations
  }), "utf8");
  return runDir;
}

function simulationRows(taskId: string, rewards: readonly number[]): JsonObject[] {
  return rewards.map((reward, index) => ({
    id: `${taskId}-${index + 1}`,
    task_id: taskId,
    trial: index + 1,
    reward_info: { reward },
    termination_reason: reward === 1 ? "agent_stop" : "max_steps",
    agent_cost: 0.1,
    user_cost: 0.05,
    duration: 10,
    messages: [
      {
        role: "user",
        content: "PRIVATE CUSTOMER TRANSCRIPT"
      }
    ]
  }));
}

type JsonObject = Record<string, unknown>;
