// AgentReleaseCreateInput and AgentReleaseCreateOptions: the fields that name and date a release,
// the environment that picks the default policy, and the evidence that fills the core gates.
import {
  createAgentReleaseRecord,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  type AgentReleaseCreateInput,
  type AgentReleaseRecord
} from "@omega/core";
import { summarizer, summarizerContract } from "../../summarizer.ts";

export function main() {
  const createdAt = "2026-09-24T10:00:00.000Z";
  const prompt = createPromptVersion(createPromptVersionFromAgentSpec(summarizer.spec));
  const input: AgentReleaseCreateInput = {
    agent: summarizer.spec, // (1)
    contract: summarizerContract(createdAt), // (2)
    promptVersions: [prompt], // (3)
    label: "2.1.0", // (4)
    createdBy: "ci",
    artifacts: [{ id: "spec", kind: "agent_spec", uri: "git:4f2c9e1/omega.agent.json" }],
    metadata: { pipeline: "release-2104" }
  };
  const release = (changes: Partial<AgentReleaseCreateInput> = {}) =>
    createAgentReleaseRecord({ ...input, ...changes }, { createdAt }); // (5)

  const development = release();
  const production = release({ environment: "production" }); // (6)
  const records = {
    development,
    production,
    "production, policy development": release({ environment: "production", policy: "development" }),
    "same input again": release(),
    "label 2.1.1": release({ label: "2.1.1" }),
    "rollbackOf 2.1.0": release({ rollbackOf: development.id }) // (7)
  };
  for (const [label, record] of Object.entries(records)) {
    console.log(`${label}: ${describe(record, development)}`);
  }
  return records;
}

/** The policy and status, the required gates still open, and whether the id matches the first. */
function describe(record: AgentReleaseRecord, first: AgentReleaseRecord): string {
  const policy = (record.policy as { id: string }).id;
  const open = record.gates.filter((gate) => gate.required && gate.status !== "passed");
  const list = open.map((gate) => `${gate.id} ${gate.status}`).join(", ");
  const gates = open.length > 0 ? ` [${list}]` : "";
  const rollback = record.gates.find((gate) => gate.id === "rollback")!.status;
  const id = record === first ? "" : record.id === first.id ? ", same id" : ", new id";
  return `policy ${policy}, ${record.status}${gates}, rollback ${rollback}${id}`;
}

if (process.argv[1] === import.meta.filename) main();
