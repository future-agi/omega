// Societies: the omega society commands, run from a scratch directory with the built CLI. `form`
// runs role bidding with the keyword-overlap bidder, at no model cost; `optimize` reads fitness
// records and proposes reassignments without applying them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OMEGA = join(import.meta.dirname, "../../../../packages/cli/dist/index.js");

export const FILES = {
  "roster.json": [
    { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
    { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
  ],
  "roles.json": [
    { name: "researcher", description: "gathers facts from primary sources", required: true },
    { name: "reviewer", description: "checks claims for errors and gaps", required: true }
  ],
  "fitness.json": [
    { agentId: "ana", taskType: "review", successRate: 0.55, sampleSize: 10 },
    { agentId: "cy", taskType: "review", successRate: 0.92, sampleSize: 10 },
    { agentId: "cy", taskType: "research", successRate: 0.99, sampleSize: 2 }
  ],
  "current.json": {
    assignments: [{ taskType: "review", agentId: "ana" }, { taskType: "research", agentId: "ana" }]
  }
};

export function omega(args: string[], cwd: string): string {
  return execFileSync(process.execPath, [OMEGA, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }
  });
}

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-society-cli-"));
  try {
    for (const [name, content] of Object.entries(FILES)) writeFileSync(join(dir, name), JSON.stringify(content));
    const form = JSON.parse(omega(["society", "form", "--goal", "Research SQLite writers", "--roster", "roster.json", "--roles", "roles.json", "--json"], dir));
    const plan = JSON.parse(omega(["society", "optimize", "--fitness", "fitness.json", "--current", "current.json", "--json"], dir));
    return [
      "omega society form",
      ...form.assignments.map((a: { roleName: string; candidateId: string; fitScore: number }) =>
        `  ${a.roleName}: ${a.candidateId} (fitScore ${a.fitScore})`),
      "omega society optimize",
      ...plan.reassignments.map((r: { taskType: string; fromAgentId: string; toAgentId: string; fitnessGain: number }) =>
        `  ${r.taskType}: ${r.fromAgentId} -> ${r.toAgentId} (gain ${r.fitnessGain})`),
      `  applied: ${plan.applied}`
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
