// Profiles turn on a tested set of organs at once. buildOrgans turns a profile's switches into the
// runtime options, over one provider that every model-calling organ uses; ablate turns one organ
// off by name, so two runs can show what that organ changes.
import { createProviderFromModel, resolveSurfaceOrganPosture, runAgent } from "@omega/core";
import {
  ablate,
  buildOrgans,
  fullProfile,
  resolveProfile,
  type HarnessProfile
} from "@omega/agent-harness";

export function organsFor(profile: HarnessProfile, model: string) {
  const provider = createProviderFromModel(model); // (1)
  return buildOrgans({ organs: profile.organs, provider });
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const lines: string[] = [];
  for (const id of ["lean", "alpha-parity-v1", "full", "full~no-foraging~no-toolForgeEngine"]) {
    const built = Object.keys(organsFor(resolveProfile(id), model)).sort(); // (2)
    lines.push(`${id}: ${built.join(", ") || "none"}`);
  }

  const profile = ablate(ablate(fullProfile(), "foraging"), "toolForgeEngine"); // (3)
  const result = await runAgent(
    { name: "Support", instructions: "Answer in one sentence.", model },
    "Which plan includes SSO?",
    { ...organsFor(profile, model) } // (4)
  );
  const check = result.metadata?.adversarialVerification as { status: string } | undefined;
  lines.push(`answer: ${result.content} (check: ${check?.status})`);

  const posture = resolveSurfaceOrganPosture({ // (5)
    args: ["--organs=lean"],
    env: { OMEGA_AGENT_LOOP_ORGANS: "flagship" },
    surfaceDefault: "flagship",
    surfaceDefaultReason: "this service builds every organ unless asked not to"
  });
  lines.push(`posture: ${posture.posture}, decided by ${posture.source}`);
  for (const line of lines) console.log(line);
  return { lines, result };
}

if (process.argv[1] === import.meta.filename) await main();
