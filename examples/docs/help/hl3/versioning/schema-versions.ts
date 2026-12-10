// help/versioning: the schema version this build reads and writes, and how settled the format of
// each artifact kind your project stores is. A CI step can refuse an experimental kind.
import { listOmegaSchemaArtifacts, OMEGA_SCHEMA_VERSION } from "@omega/core";

export async function main(kinds = ["agent_spec", "workflow", "portable_trace_replay"]) {
  const stabilityOf = new Map<string, string>(
    listOmegaSchemaArtifacts().map((artifact) => [artifact.kind, artifact.stability]) // (1)
  );
  console.log(`schema version: ${OMEGA_SCHEMA_VERSION}`); // (2)
  const experimental: string[] = [];
  for (const kind of kinds) {
    const stability = stabilityOf.get(kind) ?? "unknown kind";
    if (stability === "experimental") experimental.push(kind); // (3)
    console.log(`${kind}: ${stability}`);
  }
  return { version: OMEGA_SCHEMA_VERSION, experimental };
}

if (process.argv[1] === import.meta.filename) await main();
