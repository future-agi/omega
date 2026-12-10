// OmegaTraceLearningOptions: which traces and events are read (`traceId`, `traceIds`, `maxEvents`),
// and which of them become learning items (`includePassedCases`, `maxCases`).
import { describeCapture } from "./describe.ts";
import { supportApp } from "./support-app.ts";

export async function main() {
  const { app, traceIds } = await supportApp();
  const [first, second] = traceIds as [string, string, string];
  const cases = {
    "one trace": await app.learnFromTrace(first), // (1)
    "includePassedCases": await app.learnFromTrace(first, { includePassedCases: true }),
    "maxCases: 1": await app.learnFromTrace(first, { maxCases: 1 }),
    "traceIds: [second]": await app.learnFromTrace(first, { traceIds: [second] }), // (2)
    "maxEvents: 4": await app.learnFromTrace(first, { maxEvents: 4 }) // (3)
  };
  const lines = Object.entries(cases).map(
    ([label, capture]) => `${label.padEnd(20)}${describeCapture(capture)}`
  );
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
