// Keep sessions across a restart, and prove a provider keeps the contract. The recording wrapper
// appends every event to a JSONL file and serves reads from it, so a session driven before a crash
// is still inspectable after one. The conformance run drives any provider through the contract.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentBrowserJsonlStateStore,
  createAgentProcessRef,
  createRecordingBrowserSessionProvider,
  runBrowserSessionConformance
} from "@omega/core";
import { InMemoryBrowserSessionProvider } from "@omega/core/testing";

export async function main() {
  const rootDir = mkdtempSync(join(tmpdir(), "agent-browser-"));
  const recorded = () => createRecordingBrowserSessionProvider({ // (1)
    inner: new InMemoryBrowserSessionProvider({ clock: () => 0 }),
    stateStore: createAgentBrowserJsonlStateStore({ rootDir })
  });

  const before = recorded();
  const agentRef = createAgentProcessRef({ id: "proc-1", kind: "agent", agentName: "researcher" });
  const session = await before.openSession({ agentRef, sessionId: "s-1", task: "Read the docs" });
  await before.navigate(session.id, { url: "https://docs.example/start" });
  await before.readDom(session.id);

  const after = recorded(); // (2)
  const restored = await after.getSession("s-1");
  const { status, currentUrl, events } = restored;
  console.log(`after restart: ${status} at ${currentUrl}, ${events.length} events`);

  const safeUrl = "https://docs.example/";
  const report = await runBrowserSessionConformance(recorded(), { safeUrl }); // (3)
  console.log(`conformance: ok=${report.ok}, ${report.steps.length} steps`);
  for (const step of report.steps.slice(-2)) {
    console.log(`  ${step.step}: ${step.observed.split(" ")[0]}`);
  }
  return { restored, report };
}

if (process.argv[1] === import.meta.filename) await main();
