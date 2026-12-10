// Production "Evolution and self-improvement", carried state across engine versions: the state an
// improvement loop carries (memory, learnings, identity, generation) is saved with a schema
// version. A newer engine migrates an old file forward one step at a time, and refuses a file it
// cannot migrate instead of silently dropping what the agent learned.
import { createConsciousnessSchema } from "@omega/core";

export async function main() {
  const schema = createConsciousnessSchema({
    currentVersion: 2,
    migrations: { // (1)
      0: (v0) => ({ ...v0, identity: String(v0.name ?? "") }),
      1: (v1) => ({
        ...v1,
        learnings: (v1.learnings as string[]).map((text) => ({ text, from: "v1" }))
      })
    }
  });

  const saved = {
    memory: ["prefers short replies"], learnings: ["retry once on 429"], name: "desk", generation: 7
  };
  const { value, migratedFrom } = schema.migrate(saved); // (2)
  const version = `v${migratedFrom} to v${value.schemaVersion}`;
  console.log(`migrated ${version}: identity "${value.identity}", generation ${value.generation}`);
  console.log(`learnings: ${JSON.stringify(value.learnings)}`);

  for (const [label, raw, s] of [
    ["newer file", { ...saved, schemaVersion: 3 }, schema],
    ["missing step", saved, createConsciousnessSchema({ currentVersion: 2, migrations: {} })]
  ] as const) {
    try {
      s.migrate(raw);
    } catch (error) {
      console.log(`${label}: ${(error as Error).message}`); // (3)
    }
  }
  return value;
}

if (process.argv[1] === import.meta.filename) await main();
