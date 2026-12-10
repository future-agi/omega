// ElasticSocietyOptions: decomposeParallel, solveMember, collaborate, verify and onProgress.
// Release notes, one member per package: the first round misses a package, and the verifier's
// reason decides what the second round does.
import { runElasticSociety } from "@omega/core";

const PACKAGES = ["api", "billing", "search"];

export async function main() {
  const notes = new Map<string, string>();
  const feedbackSeen: string[] = [];
  const progress: string[] = [];
  const result = await runElasticSociety({
    decomposeParallel: async (feedback, round) => { // (1)
      feedbackSeen.push(`${round}: ${feedback?.split("\n")[0] ?? "(none)"}`);
      const missing = /^missing: (.+)$/m.exec(feedback ?? "")?.[1]?.split(", ") ?? PACKAGES;
      return missing.map((pkg) => ({ id: pkg, subtask: `Write the release notes for ${pkg}` }));
    },
    solveMember: async (unit, { round }) => { // (2)
      if (unit.id === "billing" && round === 1) throw new Error("billing changelog not found");
      return `## ${unit.id}\n- fixes and improvements`;
    },
    collaborate: async (results) => { // (3)
      for (const member of results.filter((result) => result.error === undefined)) {
        notes.set(member.unit.id, member.output);
      }
    },
    verify: async () => { // (4)
      const missing = PACKAGES.filter((pkg) => !notes.has(pkg));
      return missing.length === 0
        ? { passed: true }
        : { passed: false, reason: `missing: ${missing.join(", ")}` };
    },
    onProgress: (stage, meta) => progress.push(`${stage} round ${String(meta["round"])}`) // (5)
  });
  return { accepted: result.accepted, rounds: result.rounds, peakMembers: result.peakMembers,
    feedbackSeen, progress, sections: [...notes.keys()] };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
