// DefineTeamOptions: protocol and communicationProfile. The team protocol is stored in the graph's
// metadata. Unset, a team of two or more agents gets handoff-review and a team of one gets compact;
// false stores none. communicationProfile is another name for protocol, used when protocol is
// unset.
import { agent, defineTeam, type OmegaAgent } from "@omega/core";

type TeamOptions = Partial<Parameters<typeof defineTeam>[0]>;

const stored = (agents: OmegaAgent[], options: TeamOptions = {}) => {
  const team = defineTeam({ name: "Changelog team", agents, ...options });
  const omega = team.metadata?.omega as { framework?: Record<string, unknown> } | undefined;
  const framework = omega?.framework;
  const profile = framework?.communicationProfile as Record<string, unknown> | undefined;
  if (profile === undefined) return "(none)";
  const shape = profile.minCommitments !== undefined
    ? "commitments and society checks"
    : profile.minHandoffs !== undefined ? "handoff checks" : "no handoff checks";
  return `${String(profile.id)}, ${Object.keys(profile).length} fields, ${shape}`;
};

export async function main() {
  const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [] });
  return {
    twoAgents: stored([planner, writer]), // (1)
    oneAgent: stored([planner]),
    preset: stored([planner, writer], { protocol: "compact" }), // (2)
    profile: stored([planner, writer], { protocol: { id: "changelog-rules", maxMessages: 10 } }),
    alias: stored([planner, writer], { communicationProfile: "governed-deliberation" }),
    both: stored([planner, writer], {
      protocol: "compact",
      communicationProfile: "governed-deliberation"
    }),
    none: stored([planner, writer], { protocol: false }) // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
