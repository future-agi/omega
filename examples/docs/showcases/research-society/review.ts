// The reviewer, and the gate the crew must pass. Missing claims or verdicts and explicit challenges
// reopen a facet; unknown or duplicate verdict ids reject the review. The reviewer reads the verified
// findings and judges them, which the claim check cannot do.
import { agent, createOmega, jsonObjectOutput, type ModelProvider } from "@omega/core";
import type { ClaimDesk, VerifiedClaim } from "./claims.ts";
import type { Facet } from "./crew.ts";
import { SOURCES } from "./sources.ts";

export interface Verdict {
  readonly facet: string;
  readonly verdict: "accept" | "challenge";
  readonly reason: string;
}

export const REVIEWER_INSTRUCTIONS =
  "You review research findings before they reach a report. For each facet, accept it, or " +
  "challenge it and say what evidence is missing. Challenge a facet whose only source is the " +
  "maker or seller of the thing it describes. Judge only the findings you are given.";

export async function reviewFindings(
  provider: ModelProvider,
  question: string,
  claims: readonly VerifiedClaim[]
): Promise<Verdict[]> {
  const reviewer = agent({
    name: "Reviewer",
    instructions: REVIEWER_INSTRUCTIONS,
    model: provider.id,
    output: jsonObjectOutput({
      verdicts: {
        type: "array",
        items: {
          type: "object",
          required: ["facet", "verdict", "reason"],
          properties: {
            facet: { type: "string" },
            verdict: { type: "string", enum: ["accept", "challenge"] },
            reason: { type: "string" }
          }
        }
      }
    })
  });
  const publisher = (url: string) => SOURCES.find((s) => s.url === url)?.publisher ?? "unknown";
  const findings = claims.map((c) => `- [${c.facet}] ${c.claim} (source: ${publisher(c.url)})`);
  const app = createOmega({ providers: [provider], agents: [reviewer] });
  const { value } = await app.runJson<{ verdicts: Verdict[] }>(
    `Question: ${question}\nVerified findings:\n${findings.join("\n")}`
  );
  return value.verdicts;
}

export function createReviewGate(parts: {
  provider: ModelProvider;
  question: string;
  facets: readonly Facet[];
  claims: ClaimDesk;
}) {
  let open = new Map<string, string>();
  let verdicts: Verdict[] = [];

  async function verify() {
    const claims = parts.claims.verifiedClaims();
    open = new Map();
    for (const { id } of parts.facets) {
      if (claims.some((claim) => claim.facet === id)) continue;
      open.set(id, ["no verified finding yet.", ...parts.claims.failures(id)].join(" ")); // (1)
    }
    const reviewed = claims.filter((claim) => !open.has(claim.facet));
    verdicts = await reviewFindings(parts.provider, parts.question, reviewed); // (2)
    const planned = new Set(parts.facets.map(({ id }) => id));
    const byFacet = new Map<string, Verdict>();
    for (const v of verdicts) {
      if (!planned.has(v.facet)) throw new Error(`unknown review facet: ${v.facet}`);
      if (byFacet.has(v.facet)) throw new Error(`duplicate review facet: ${v.facet}`);
      byFacet.set(v.facet, v);
    }
    for (const { id } of parts.facets) {
      if (open.has(id)) continue;
      const verdict = byFacet.get(id);
      if (verdict === undefined) {
        open.set(id, "missing reviewer verdict; request an explicit accept or challenge.");
      } else if (verdict.verdict === "challenge") {
        open.set(id, `the reviewer challenged it: ${verdict.reason}`);
      }
    }
    return open.size === 0
      ? { passed: true, reason: "every facet has verified findings the reviewer accepts" }
      : { passed: false, reason: [...open].map(([id, why]) => `${id}: ${why}`).join("\n") };
  }

  return { verify, open: () => open, verdicts: () => verdicts };
}
