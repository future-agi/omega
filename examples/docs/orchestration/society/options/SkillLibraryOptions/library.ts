// SkillLibraryOptions (applyPerfBias, perfBiasExponent) and SkillLibraryAppendInput. Two versions
// of one tool in a library; their track records decide which a search returns first.
import { createSkillLibrary, type MemoryEmbedder, type SkillLibraryOptions } from "@omega/core";

const flat: MemoryEmbedder = { id: "flat", embed: () => [1, 0] }; // (1)

async function ranked(options?: SkillLibraryOptions) {
  const library = createSkillLibrary(flat, options);
  await library.append({
    libraryKey: "fetch_pdf:v1", // (2)
    toolName: "fetch_pdf",
    description: "Fetch a PDF by URL",
    implementationRef: "tools/fetch-pdf.ts",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
    createdAtRef: "run-1"
  });
  await library.append({
    libraryKey: "fetch_pdf:v2",
    toolName: "fetch_pdf",
    description: "Fetch a PDF by URL, with retries",
    implementationRef: "tools/fetch-pdf-v2.ts",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
    lineageParentKey: "fetch_pdf:v1", // (3)
    createdAtRef: "run-2",
    scope: "society",
    authorAgentId: "ana",
    societyId: "sqlite-desk"
  });
  library.recordPerf("fetch_pdf:v1", "success", "run-3");
  library.recordPerf("fetch_pdf:v1", "failure", "run-4"); // (4)
  library.recordPerf("fetch_pdf:v2", "success", "run-4");
  const top = await library.retrieveTopK("download a pdf", 2);
  const order = top.map((result) => `${result.entry.libraryKey} ${result.score.toFixed(2)}`);
  return { library, order };
}

export async function main() {
  const { library, order } = await ranked();
  const again = await library.append({ ...library.get("fetch_pdf:v1")!, createdAtRef: "run-5" });
  const v1 = library.get("fetch_pdf:v1")!;
  return {
    byKey: order,
    byTrackRecord: (await ranked({ applyPerfBias: true })).order,
    steeper: (await ranked({ applyPerfBias: true, perfBiasExponent: 2 })).order,
    duplicate: again.ok ? "stored" : again.reason,
    lineage: library.lineageOf("fetch_pdf:v2").map((entry) => entry.libraryKey),
    v1Defaults: { scope: v1.scope, authorAgentId: v1.authorAgentId }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
