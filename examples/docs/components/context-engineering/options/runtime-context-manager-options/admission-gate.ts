// RuntimeContextManagerOptions.admissionGate: a large tool result enters the transcript as a short
// head-and-tail pointer; the model can ask for the full text with the omega_expand tool.
import { ContextAdmissionGate, RuntimeContextManager, tool } from "@omega/core";
import { readerApp } from "./reader.ts";

const readAppendix = tool({
  name: "read_appendix",
  description: "Read the report's appendix: a long table.",
  execute: () => ({ text: `Appendix: ${"row of figures; ".repeat(600)}Total: 1,240.` })
});

export async function main() {
  const contextManager = new RuntimeContextManager({
    windowMax: 100_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    admissionGate: new ContextAdmissionGate() // (1)
  });
  const { app } = readerApp(contextManager, [readAppendix]);
  return app.run("What is the total in the appendix?");
}

if (process.argv[1] === import.meta.filename) console.log(await main());
