// Orchestration "Shared state", the society capability plane: each member acts through the handle
// the plane issues for it. Ana registers a tool she wrote, with its test, as private; she publishes
// it to the society with the capability:publish authority once the test passes in a sandbox; a peer
// adopts it as a callable tool, with the author's usage hints but a fresh confidence of its own.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPABILITY_PUBLISH_AUTHORITY, createAgentSociety, createSandboxCapabilityRunner, createSkillLibrary,
  createSocietyCapabilityPlane, createToolSkillRecord, LocalSandbox, type OmegaToolSkillRecord
} from "@omega/core";

const embedder = { // (1)
  id: "char-code",
  embed(text: string): number[] {
    const vector = [0, 0, 0, 0];
    for (let i = 0; i < text.length; i += 1) vector[i % 4]! += text.charCodeAt(i) * (i + 1);
    return vector;
  }
};

export async function main() {
  const society = createAgentSociety({
    id: "data-team",
    purpose: "Answer questions about sales data",
    members: [
      {
        endpoint: { id: "ana", kind: "agent" }, role: "builder",
        authority: [CAPABILITY_PUBLISH_AUTHORITY]
      },
      { endpoint: { id: "raj", kind: "agent" }, role: "analyst" }
    ]
  });
  const sandbox = new LocalSandbox({
    mode: "local", root: mkdtempSync(join(tmpdir(), "plane-")), inheritEnv: false
  });
  const plane = createSocietyCapabilityPlane({
    society, policy: { societyId: "data-team" }, skillLibrary: createSkillLibrary(embedder),
    runner: createSandboxCapabilityRunner(sandbox) // (2)
  });
  const ana = plane.forMember("ana"); // (3)
  const raj = plane.forMember("raj");

  const mastery: OmegaToolSkillRecord = {
    ...createToolSkillRecord("csv_sum"),
    hints: [{
      id: "h1", scenario: "summing a money column", kind: "pitfall", keywords: ["currency"],
      text: "strip the currency symbol before parsing", confidence: { alpha: 9, beta: 1 },
      retrievedCount: 12, utility: 0.8, evidence: ["trace-7"]
    }]
  };
  const tool = {
    libraryKey: "ana/csv_sum", toolName: "csv_sum", description: "Sum one column of a CSV file",
    implementationRef: "forged://csv_sum@1", inputSchema: { type: "object" }, createdAtRef: "1"
  };
  await ana.registerPrivate(tool, mastery, { // (4)
    code: "function run(input){ return input.values.reduce((sum, n) => sum + n, 0); }",
    tests: [{ name: "sums", input: { values: [1, 2, 3] }, expected: 6 }]
  });

  const refused = await raj.propose("ana/csv_sum"); // (5)
  const published = await ana.propose("ana/csv_sum");
  if (!published.ok) throw new Error(published.reason);
  const key = published.societyLibraryKey;
  const adopted = await raj.adopt(key);
  const claimed = await plane.adopt(key, { agentId: "eve", societyId: "data-team" } as never); // (6)

  const hint = adopted.ok ? adopted.toolSkillRecord.hints[0] : undefined;
  console.log(`raj publishes: ${refused.ok ? "published" : refused.reason}`);
  console.log(`ana publishes: ${published.societyLibraryKey}, tests passed ${published.tests.passed}`);
  const what = adopted.ok ? `${adopted.tool.name}, approval ${adopted.tool.annotations?.approval?.mode}` : adopted.reason;
  console.log(`raj adopts: ${what}, hint "${hint?.text}"`);
  console.log(`confidence: author ${JSON.stringify(mastery.hints[0]!.confidence)}, ` +
    `adopter ${JSON.stringify(hint?.confidence)}`); // (7)
  console.log(`a declared identity adopts: ${claimed.ok ? "adopted" : claimed.reason}`);
  return { plane, published, adopted, claimed };
}

if (process.argv[1] === import.meta.filename) await main();
