// OmegaCommunicationReviewOptions: traceId, traceIds, maxEvents and limitItems. They choose which
// events the review reads: the traces named by the source and by these options, cut to the first
// maxEvents. With no trace named, the review reads every trace the app's sink holds. limitItems trims
// the items the review returns, after every check has read them all.
import { appWithTwoTeamRuns } from "./team-trace.ts";

export async function main() {
  const { app, traceIds } = await appWithTwoTeamRuns();
  const events = async (...args: Parameters<typeof app.reviewCommunication>) =>
    (await app.reviewCommunication(...args)).summary.total;

  return {
    oneTrace: await events(traceIds[0]), // (1)
    bothTraces: await events(traceIds[0], { traceId: traceIds[1] }), // (2)
    listed: await events({}, { traceIds }),
    everything: await events(),
    firstThree: await events(traceIds[0], { maxEvents: 3 }), // (3)
    limitItems: (await app.reviewCommunication(traceIds[0], { limitItems: 1 })) // (4)
      .summary.items.length
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
