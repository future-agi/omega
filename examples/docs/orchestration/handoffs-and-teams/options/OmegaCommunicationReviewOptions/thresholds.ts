// OmegaCommunicationReviewOptions: minPeers, minRoutes, minEvidenceDensity, maxRouteEvents and
// maxWarningItems. They set the bar of the peer-routes, evidence-density, route-churn and
// problem-events checks; a check that misses its bar warns.
import { appWithTwoTeamRuns } from "./team-trace.ts";

export async function main() {
  const { app, traceIds } = await appWithTwoTeamRuns();
  const verdicts = async (options: Parameters<typeof app.reviewCommunication>[1]) => {
    const review = await app.reviewCommunication(traceIds[0], options);
    const picked = ["peer_routes", "evidence_density", "route_churn", "problem_events"];
    return review.checks
      .filter((check) => picked.includes(check.id))
      .map((check) => `${check.id}: ${check.status}`);
  };
  return {
    defaults: await verdicts({}),
    strict: await verdicts({
      minPeers: 6, // (1)
      minRoutes: 4,
      minEvidenceDensity: 0.9, // (2)
      maxRouteEvents: 1, // (3)
      maxWarningItems: 0
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
