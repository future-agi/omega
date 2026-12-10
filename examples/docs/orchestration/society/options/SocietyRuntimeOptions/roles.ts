// SocietyRuntimeOptions: roles, emergenceProvider, roleBiddingModel and roleBiddingModelId. Four
// runs of the same crew, each formed a different way; main returns who filled which role.
import { runSociety, type ModelProvider, type RoleBiddingModel } from "@omega/core";
import { base, CANDIDATES, GOAL, members, ROLES } from "../crew.ts";

export async function main() {
  const { roles: _declared, ...rest } = base();
  const defaults = await runSociety(GOAL, CANDIDATES, {}, rest); // (1)

  const declared = await runSociety(GOAL, CANDIDATES, {}, { ...rest, roles: ROLES }); // (2)

  const flatBidder: ModelProvider = {
    id: "flat-bidder",
    supports: ["text"],
    billing: "free",
    generate: async () => ({ content: '{"fitScore": 50, "rationale": "no preference"}' }) // (3)
  };
  const flat = await runSociety(GOAL, CANDIDATES, {}, {
    ...rest,
    roles: ROLES,
    emergenceProvider: flatBidder
  });

  const preferCy: RoleBiddingModel = ({ candidate }) => ({ // (4)
    fitScore: candidate.id === "cy" ? 90 : 10,
    rationale: candidate.id === "cy" ? "on call this week" : "on leave"
  });
  const modelFormed = await runSociety(GOAL, CANDIDATES, {}, {
    ...rest,
    roles: ROLES,
    roleBiddingModel: preferCy,
    roleBiddingModelId: "on-call-bidder"
  });

  return {
    defaults: members(defaults),
    declared: members(declared),
    flat: members(flat),
    modelFormed: members(modelFormed)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
