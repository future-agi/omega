// How-to "Scale workers elastically": write release notes with one worker per changed package, at
// most two at a time. A worker that fails leaves a gap, and the next round forks workers only for
// the sections that are still missing.
import { runAgent, runElasticSociety, type MemberResult, type ParallelUnit } from "@omega/core";

export const CHANGES: Record<string, string[]> = {
  api: ["Orders return 409 on a duplicate idempotency key."],
  billing: ["Invoices show the tax rate per line."],
  search: ["Product search tolerates typos."],
  web: ["Checkout keeps the cart after a session timeout."]
};

// Step 1: one unit of work per package that has no section yet.
export function units(sections: ReadonlyMap<string, string>): ParallelUnit[] {
  return Object.keys(CHANGES)
    .filter((pkg) => !sections.has(pkg))
    .map((pkg) => ({ id: pkg, subtask: `Package ${pkg}:\n- ${CHANGES[pkg]!.join("\n- ")}` }));
}

// Step 2: a worker is one agent run on one unit.
const writer = {
  name: "Release-notes writer",
  instructions: "Write the release-notes section for the package: a '## <package>' line, " +
    "then the changes as bullets.",
  model: "openai:gpt-4o-mini"
};

export async function writeSection(unit: ParallelUnit): Promise<string> {
  const run = await runAgent(writer, unit.subtask, { maxTurns: 1 }); // (1)
  return String(run.content);
}

// Step 3: keep the sections that came back, and check that none is missing.
export function join(sections: Map<string, string>, results: readonly MemberResult[]) {
  for (const member of results) {
    const text = member.output.trim();
    if (member.error === undefined && text !== "") sections.set(member.unit.id, text); // (1)
  }
}

export function check(sections: ReadonlyMap<string, string>) {
  const missing = Object.keys(CHANGES).filter((pkg) => !sections.has(pkg));
  return missing.length === 0
    ? { passed: true, reason: "every package has a section" }
    : { passed: false, reason: `missing sections: ${missing.join(", ")}` };
}

// Step 4: run the rounds, with limits.
export async function main() {
  const sections = new Map<string, string>();
  const result = await runElasticSociety({
    decomposeParallel: async () => units(sections),
    solveMember: writeSection,
    collaborate: async (results) => join(sections, results),
    verify: async () => check(sections),
    maxMembers: 8, // (1)
    maxConcurrent: 2,
    circuitBreakerRounds: 3, // (2)
    deadlineMs: Date.now() + 5 * 60_000, // (3)
    onProgress: (stage, meta) => {
      if (stage === "society_forked") {
        console.log(`round ${meta.round}: ${meta.solved} written, ${meta.failed} failed`);
      }
    }
  });
  console.log(`accepted=${result.accepted} rounds=${result.rounds} peak=${result.peakMembers}`);
  console.log([...sections.keys()].sort().map((pkg) => sections.get(pkg)).join("\n"));
  return { result, sections };
}

if (process.argv[1] === import.meta.filename) await main();
