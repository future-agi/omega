// HarnessProfile: the four built-in profiles and an ablation id, side by side. `buildOrgans` shows
// which benchmark-agent modules a profile's `organs` wire into the runtime.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { buildOrgans, resolveProfile, type HarnessProfile } from "@omega/agent-harness";
import { EchoModelProvider } from "@omega/core";

export const IDS = ["full", "lean", "society", "alpha-parity-v1", "full~no-foraging~no-pressure"];

export function describe(profile: HarnessProfile) {
  const provider = new EchoModelProvider();
  const wiring = buildOrgans({ organs: profile.organs, provider }); // (1)
  const verify = profile.organs.adversarialVerify;
  return {
    id: profile.id,
    turns: profile.maxTurns < Number.MAX_SAFE_INTEGER ? `${profile.maxTurns} turns` : "no turn cap",
    verifier: verify === false ? "none" : (verify.mode ?? "model_skeptic"),
    society: profile.society === false ? "off" : (profile.society.mode ?? "flat"),
    modules: Object.keys(wiring)
  };
}

export function main() {
  return IDS.map((id) => describe(resolveProfile(id))); // (2)
}

if (process.argv[1] === import.meta.filename) {
  const rows = main();
  const all = rows[0]!.modules;
  for (const row of rows) {
    const lacking = all.filter((name) => !row.modules.includes(name));
    const modules =
      row.modules.length === 0 ? "none"
      : lacking.length === 0 ? (row === rows[0] ? all.join(" ") : "as full")
      : `as full, without ${lacking.join(", ")}`;
    console.log(`${row.id}: ${row.turns}, verifier ${row.verifier}, society ${row.society}`);
    console.log(`  modules: ${modules}`);
  }
}
