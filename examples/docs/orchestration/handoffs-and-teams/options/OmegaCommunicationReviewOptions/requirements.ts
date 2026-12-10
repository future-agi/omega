// OmegaCommunicationReviewOptions: requireContextLeases, requireCommitments and requireGovernance.
// Unset, the review asks for leases when the trace has messages or tasks, and asks for commitments
// and society governance only when you require them.
import { appWithTwoTeamRuns } from "./team-trace.ts";

export async function main() {
  const { app, traceIds } = await appWithTwoTeamRuns();
  type Options = Parameters<typeof app.reviewCommunication>[1];
  const status = async (options: Options) => {
    const review = await app.reviewCommunication(traceIds[0], options);
    const warned = review.checks
      .filter((check) => check.status !== "pass")
      .map((check) => check.id);
    return `${review.status}${warned.length ? ` (${warned.join(", ")})` : ""}`;
  };
  return {
    defaults: await status({}), // (1)
    strict: await status({ requireCommitments: true, requireGovernance: true }), // (2)
    leasesOff: await status({ requireContextLeases: false })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
