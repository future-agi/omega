// RuntimeCuriosityOptions: which turns get a [CURIOSITY] hint. The runtime calls observeTurn once
// per tool turn; here it is called directly with the turns of a run that retries one failing call.
import { RuntimeCuriosity, type CuriosityObserveInput } from "@omega/core";

export const TURNS: CuriosityObserveInput[] = [
  { turn: 1, toolSignature: "fetch_status:{}", progressed: false, repeated: false, toolCount: 1 },
  { turn: 2, toolSignature: "fetch_status:{}", progressed: false, repeated: true, toolCount: 1 },
  { turn: 3, toolSignature: "fetch_status:{}", progressed: false, repeated: true, toolCount: 1 },
  { turn: 4, toolSignature: "fetch_status:{}", progressed: true, repeated: true, toolCount: 1 }
];

const hints = (curiosity: RuntimeCuriosity) =>
  TURNS.map((turn) => (curiosity.observeTurn(turn).hint ? "hint" : "-")).join(" ");

export function main() {
  const lines = [
    `default:           ${hints(new RuntimeCuriosity({ baseSeed: 7 }))}`, // (1)
    `learnabilityBand:  ${hints(new RuntimeCuriosity({ baseSeed: 7, learnabilityBand: [0.8, 1] }))}`, // (2)
    `minRewardForHint:  ${hints(new RuntimeCuriosity({ baseSeed: 7, minRewardForHint: 0.1 }))}` // (3)
  ];

  let next = 0;
  const curiosity = new RuntimeCuriosity({
    baseSeed: 7,
    injectedId: () => `exp-${(next += 1)}`, // (4)
    hypotheses: [
      {
        id: "api-down", // (5)
        statement: "The status API is down",
        priorConfidence: 0.5,
        posteriorConfidence: 0.5,
        supportRefs: [],
        contradictRefs: [],
        status: "open"
      }
    ]
  });
  const first = curiosity.observeTurn({
    ...TURNS[0]!,
    hypothesisId: "api-down", // (6)
    evidenceRef: "status-503",
    evidenceSupports: true
  });
  curiosity.observeTurn({ ...TURNS[1]!, hypothesisId: "api-down" }); // (7)
  const belief = curiosity.hypothesis("api-down")!;
  lines.push(`hypotheses:        ${first.proposedExperiment?.kind} experiment ${first.proposedExperiment?.id}`);
  lines.push(`belief:            ${belief.posteriorConfidence.toFixed(3)}, for ${belief.supportRefs}, against ${belief.contradictRefs}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
