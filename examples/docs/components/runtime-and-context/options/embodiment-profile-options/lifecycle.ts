// MemoryLifecycleOptions, set through memory.lifecycle: a recall that strengthens what it finds,
// and which clock stamps the profile's memories.
import { createEmbodimentProfile, type MemoryLifecycleOptions } from "@omega/core";

const signal = { novelty: 0.5, confidence: 0.5, risk: "low" as const };
const turn = (query: string) => ({ query, signal });

async function firstRecalled(lifecycle: MemoryLifecycleOptions) {
  const profile = createEmbodimentProfile({
    enabled: true,
    memory: { lifecycle: { ...lifecycle, backend: { now: () => 0 } } }
  })!;
  const write = (content: string, importance: number) =>
    profile.afterTurn(turn(""), { episode: { content, importance } });
  await write("deploy failed: disk full", 0.5);
  await write("deploy passed after cleanup", 0.6);
  for (const _ of [1, 2, 3]) await profile.beforeTurn(turn("disk full")); // (1)
  const { recallAddendum } = await profile.beforeTurn(turn("deploy"));
  return recallAddendum.split("\n")[1]!.replace(/^• \[[^\]]*\] /, "");
}

export async function main() {
  const lines: string[] = [];
  const settings: Record<string, MemoryLifecycleOptions> = {
    "defaults": {},
    "reinforceOnActivate false": { reinforceOnActivate: false }, // (2)
    "reinforceTopK 2": { reinforceTopK: 2 } // (3)
  };
  for (const [label, lifecycle] of Object.entries(settings)) {
    lines.push(`${label.padEnd(26)} "deploy" recalls first: ${await firstRecalled(lifecycle)}`);
  }

  const clock = () => 5_000;
  const stamps: string[] = [];
  for (const [label, memory] of [
    ["memory.now", { now: clock }],
    ["lifecycle.now", { lifecycle: { now: clock } }],
    ["lifecycle.backend.now", { lifecycle: { backend: { now: clock } } }] // (4)
  ] as const) {
    const profile = createEmbodimentProfile({ enabled: true, memory })!;
    await profile.afterTurn(turn(""), { episode: { content: "deploy failed: disk full" } });
    const [stamp] = profile.memory.export().backendState.entries[0]!.useLog;
    stamps.push(`${label} ${stamp === 5_000 ? "5000" : "wall clock"}`);
  }
  lines.push(`write stamped by: ${stamps.join(", ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
