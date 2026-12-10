// The CLI entries on the running-agents page, in a fresh home and project directory.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { CliSession } from "../omega-cli.ts";

const AGENT = {
  id: "docs-helper",
  name: "Docs helper",
  instructions: "Search the docs, then answer in one sentence.",
  model: "echo",
  tools: ["search_docs"]
};
const CAPABILITIES = {
  protocol: "omega-project-capabilities/v0",
  tools: [{ name: "search_docs", description: "Search the product docs." }]
};
const RUN = ["run", "--spec", "agent.json", "--input", "How do I install Omega?"];

export const CASES = ["contract-tool", "no-spec", "worker"] as const;

export async function main(name = "contract-tool") {
  const cli = new CliSession();
  try {
    if (name === "contract-tool") {
      cli.writeFile("agent.json", `${JSON.stringify(AGENT, null, 2)}\n`);
      cli.run(["validate", "agent.json"]);
      cli.run(RUN);
      cli.writeFile("omega.capabilities.json", `${JSON.stringify(CAPABILITIES, null, 2)}\n`);
      cli.showFile("omega.capabilities.json");
      cli.run(RUN);
    } else if (name === "no-spec") {
      cli.run(["run", "--input", "How do I install Omega?"]);
    } else if (name === "worker") {
      cli.run(["worker"]);
      cli.run(["worker", "--fail-on-idle"]);
    } else throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
    // A worker names itself after its process id, which differs on every run.
    const transcript = cli.transcript.replace(/omega-worker-\d+/g, "omega-worker-<pid>").replace(/\n{3,}/g, "\n\n");
    return { transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).transcript);
