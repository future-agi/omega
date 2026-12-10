// Manifest and readiness records: what `omega runtime-adapter save` and `check --save` store, saved
// from code. The manifest record's id carries a fingerprint of the manifest; the readiness record's
// id is the readiness id. Saving the same content again returns the stored record.
import {
  InMemoryOmegaRuntimeAdapterRegistry,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterReadiness,
  type CreateOmegaRuntimeAdapterManifestInput
} from "@omega/core";

const summarizer: CreateOmegaRuntimeAdapterManifestInput = {
  id: "incident-summarizer",
  kind: "agent_runtime",
  runtimeProtocols: ["webhook"],
  capabilities: ["agent_run", "trace_export"],
  endpoint: "https://summarizer.internal/invoke",
  requiredCredentialRefs: ["credential:summarizer-token"],
  metadata: { owner: "sre", apiKey: "sk-summarizer-1" }
};

export async function main() {
  const registry = new InMemoryOmegaRuntimeAdapterRegistry();
  const saved = await registry.saveManifest({
    manifest: summarizer, // (1)
    source: "change-board", // (2)
    tags: ["q3-review"],
    createdAt: "2026-09-20T09:00:00.000Z", // (3)
    metadata: { ticket: "OPS-12", reviewToken: "tok-8f2" } // (4)
  });
  console.log(`manifest: ${saved.id.replace(/[0-9a-f]{12}$/, "<fingerprint>")}`);
  console.log(`  tags: ${saved.tags.join(", ")}`);
  console.log(`  manifest metadata: ${JSON.stringify(saved.manifest.metadata)}`);
  console.log(`  record metadata: ${JSON.stringify(saved.metadata)}`);

  const again = await registry.saveManifest({ manifest: summarizer, source: "retry" }); // (5)
  await registry.saveManifest({
    manifest: { ...summarizer, version: "2.0.0" }, // (6)
    createdAt: "2026-09-21T09:00:00.000Z"
  });
  const count = (await registry.listManifests()).length;
  const latest = await registry.getManifest("incident-summarizer");
  console.log(`saved again: source ${again.source}; ${count} records`);
  console.log(`latest: ${latest?.manifest.version}`);

  const manifest = createOmegaRuntimeAdapterManifest(summarizer);
  const readiness = createOmegaRuntimeAdapterReadiness(manifest, {
    requiredProtocols: ["webhook"],
    resolvedCredentialRefs: ["credential:summarizer-token"],
    checkedAt: "2026-09-21T09:05:00.000Z"
  });
  const check = await registry.saveReadiness({
    readiness, // (7)
    source: "ci",
    tags: ["nightly"],
    createdAt: "2026-09-21T09:06:00.000Z"
  });
  console.log(`readiness: ${check.status}, id is the readiness id: ${check.id === readiness.id}`);
  console.log(`  tags: ${check.tags.join(", ")}`);

  const unready = createOmegaRuntimeAdapterReadiness(manifest, {
    checkedAt: "2026-09-22T09:00:00.000Z"
  });
  try {
    await registry.saveReadiness({ readiness: unready, id: check.id }); // (8)
  } catch (error) {
    const message = (error as Error).message;
    console.log(`reused id: ${message.slice(0, message.indexOf(" for "))}`);
  }
  return registry;
}

if (process.argv[1] === import.meta.filename) await main();
