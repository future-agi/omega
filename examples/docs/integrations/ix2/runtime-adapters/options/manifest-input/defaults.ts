// CreateOmegaRuntimeAdapterManifestInput: what a manifest gets when you leave fields out, per kind,
// and what happens to a value outside the allowed lists.
import { createOmegaRuntimeAdapterManifest } from "@omega/core";

export async function main() {
  const bare = createOmegaRuntimeAdapterManifest({ id: "Nightly Summarizer" }); // (1)
  console.log(`id ${bare.id}, name "${bare.name}", kind ${bare.kind}`);
  const protocols = bare.runtimeProtocols.join(",");
  console.log(`protocols ${protocols}; auth ${bare.auth.join(",")}; risk ${bare.risk}`);
  console.log(`tags ${bare.tags.join(",")}; modalities ${bare.modalities.join(",")}`);

  for (const kind of ["agent_runtime", "workflow_runtime", "tool_runtime"] as const) {
    const manifest = createOmegaRuntimeAdapterManifest({ id: "job-runner", kind }); // (2)
    console.log(`${kind}: ${manifest.capabilities.join(", ")}`);
  }

  try {
    // (3) A value outside the canonical lists is refused when the manifest is built.
    createOmegaRuntimeAdapterManifest({ id: "job-runner", capabilities: ["telepathy" as never] });
  } catch (error) {
    console.log(`refused: ${(error as Error).message}`);
  }
  return bare;
}

if (process.argv[1] === import.meta.filename) await main();
