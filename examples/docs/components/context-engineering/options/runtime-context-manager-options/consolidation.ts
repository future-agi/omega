// RuntimeContextManagerOptions.episodicConsolidation and executorHandles, with
// thresholds.consolidateAtEpisodicPressure: the run's tool outcomes are buffered as episodes, and
// when enough have built up the manager hands them to your consolidation handles. The brain handle
// is asked to decay on every review.
import {
  OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL,
  RuntimeContextManager,
  type ContextEffectExecutorHandles
} from "@omega/core";
import { contextEvents, readerApp } from "./reader.ts";

export async function main() {
  const seen: string[] = [];
  let decays = 0;
  const executorHandles: ContextEffectExecutorHandles = {
    embodiment: { // (1)
      consolidateIfDue: async () => ({
        protocol: OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL,
        phase: "consolidateIfDue",
        reason: "pressure",
        promotedSemanticCount: 1,
        demotedEpisodicCount: 2
      })
    },
    distiller: { // (2)
      id: "one-lesson",
      distill: async (episodes) => {
        seen.push(...episodes.map((episode) => episode.content.slice(0, 20)));
        const sourceIds = episodes.map((episode) => episode.id);
        return [{ lesson: "Pages 1 and 2 hold the figures.", sourceIds, importance: 0.6 }];
      }
    },
    brain: { // (3)
      decay: async () => {
        decays += 1;
        return [];
      },
      reinforce: async () => true,
      associate: () => true
    }
  };
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 2 // (4)
    },
    episodicConsolidation: { maxEpisodes: 16, perEpisodeChars: 200 }, // (5)
    executorHandles
  });
  const { app, trace } = readerApp(contextManager);
  await app.run("Read pages 1 and 2.");
  const consolidated = trace.events.filter((event) => event.kind === "context.consolidated");
  return { events: contextEvents(trace), seen, decays, receipt: consolidated[0]?.data };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
