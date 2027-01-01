// Tutorial "Build a governed coding agent", step 5: turn each denial into a lesson in a file-backed
// memory store, and hand the next run the lessons before it starts. The store lives under the
// harness root, not in the workspace, so it outlives every process.
import { join } from "node:path";
import { FileMemoryStore, createMemoryRecord, type MemoryStore } from "@future-agi/omega-core";
import { TASK } from "./01-sandbox.ts";
import type { Decision } from "./02-approval.ts";
import { defineCoder, startHarness } from "./03-governed.ts";
import { createProject, tempDir } from "./project.ts";

export const lessonStore = (home: string) =>
  new FileMemoryStore(join(home, "state", "lessons.json"), { lexical: true }); // (1)

export async function recallLessons(store: MemoryStore): Promise<string[]> {
  const query = { text: TASK, scopes: ["agent" as const], agentId: "coder", limit: 5 };
  const hits = await store.search(query); // (2)
  return hits.map((hit) => hit.record.content);
}

export async function bankLessons(store: MemoryStore, decisions: readonly Decision[]) {
  for (const { tool, target, approved, reason } of decisions) {
    if (approved) continue;
    await store.put(createMemoryRecord({ // (3)
      content: `${tool} ${target} was denied: ${reason}.`,
      scope: "agent",
      agentId: "coder",
      kind: "procedural",
      importance: 0.8,
      tags: ["policy"]
    }));
  }
}

export async function fixWithLessons(home: string, project: string, model: string) {
  const store = lessonStore(home);
  const lessons = await recallLessons(store);
  const listed = lessons.map((lesson) => `- ${lesson}`).join("\n"); // (4)
  const task = lessons.length === 0 ? TASK : `${TASK}\nLessons from earlier runs:\n${listed}`;
  const harness = await startHarness(home);
  try {
    const run = await defineCoder(harness, project, model, task).start();
    await bankLessons(store, run.value?.decisions ?? []);
    return { run, lessons };
  } finally {
    await harness.stop();
  }
}

export async function main(model = "openai:gpt-6-luna", home = tempDir("omega-coder-")) {
  const runs = [];
  for (const name of ["first", "second"]) {
    const project = await createProject(join(home, `${name}-project`)); // (5)
    const { run, lessons } = await fixWithLessons(home, project, model);
    const denied = (run.value?.decisions ?? []).filter((decision) => !decision.approved);
    console.log(`${name} run: recalled ${lessons.length} lesson(s), ${denied.length} denied, ` +
      `check ${run.receipts.map((receipt) => receipt.status).join(", ")}`);
    runs.push({ run, lessons });
  }
  for (const lesson of await recallLessons(lessonStore(home))) console.log(`lesson: ${lesson}`);
  return { runs, home };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
