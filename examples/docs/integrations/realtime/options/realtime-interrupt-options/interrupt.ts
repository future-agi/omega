// RealtimeInterruptOptions: stop a running answer, and record who stopped it, why, how sure the
// detector was, and where in the answer it happened.
import { setTimeout as sleep } from "node:timers/promises";
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel
} from "@omega/core";

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
    })
  });
  await session.appendInput("Read me the whole returns policy.");
  const answer = session.commitTurn(); // (1)
  await sleep(50); // (2)
  const interrupted = await session.interrupt({
    source: "user", // (3)
    reason: "caller said stop",
    probability: 0.93, // (4)
    atOffsetMs: 1_250, // (5)
    metadata: { detector: "client-vad" }
  });
  const outcome = await answer.then(() => "completed", () => "cancelled"); // (6)
  const events = await session.events();
  return { interrupted: interrupted.data, outcome, status: session.status, events };
}

if (process.argv[1] === import.meta.filename) await main();
