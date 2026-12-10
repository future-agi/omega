// Components "Verification", complex example: a verified task tree on the adapters. An agent solves
// each node by writing files through an approval-gated tool; a verifier model writes a check for
// each node that runs in a sandbox; a model splits the goal when the whole cannot be checked; a
// failed check is retried with its evidence; the tree remembers what it verified in a file, so a
// second run of the same goal is recalled instead of solved.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileVerifiedTreeMemory,
  LocalSandbox,
  agentNodeSolver,
  createProviderFromModel,
  createVerifiedSocietySolver,
  executedRealityCertifier,
  llmNodeDecomposer,
  tool,
  type NodeCertifier,
  type TaskNode
} from "@omega/core";
import { sandboxExecute } from "./sandbox-port.ts";

export const GOAL =
  "Publish the price list for catalog v7: prices.json gives every SKU of catalog.json an integer " +
  "price in cents, and summary.txt states the catalog total in cents.";
export const CATALOG = [{ sku: "A1", usd: 4.5 }, { sku: "B2", usd: 12 }, { sku: "C3", usd: 0.99 }];

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const root = mkdtempSync(join(tmpdir(), "verified-tree-"));
  writeFileSync(join(root, "catalog.json"), JSON.stringify(CATALOG));
  const sandbox = new LocalSandbox({ mode: "local", root }); // (1)
  const provider = createProviderFromModel(model);
  const writeFile = tool({
    name: "write_file",
    description: "Write a text file in the working directory.",
    inputSchema: { path: "string", content: "string" },
    annotations: { risk: "high" },
    execute: async ({ path, content }: { path: string; content: string }) => {
      await sandbox.writeFile(path, content);
      return { written: path };
    }
  });

  const approvals: string[] = [];
  const solve = agentNodeSolver({ // (2)
    agentOf: () => ({
      name: "Publisher",
      instructions: "You publish price files from catalog.json with write_file.",
      model,
      tools: [writeFile]
    }),
    runAgentOptions: {
      providers: [provider],
      approveTool: ({ arguments: args }) => {
        approvals.push(String(args.path));
        const approved = ["prices.json", "summary.txt"].includes(String(args.path));
        return { approved, reviewerId: "release-policy" };
      }
    }
  });
  const checkNode = executedRealityCertifier({ // (3)
    model: provider,
    execute: sandboxExecute(sandbox),
    instructionOf: (node) => node.goal,
    deliverableContextOf: () => "Files in the working directory. catalog.json is the input.",
    certificateKindOf: () => "execute"
  });
  const rejected: string[] = [];
  const certify: NodeCertifier = async (node) => {
    const certificate = await checkNode(node);
    if (certificate.verdict !== "pass") {
      const said = certificate.evidence.trim().split("\n").at(-1)!.replace("REALITY_VERDICT: ", "");
      rejected.push(`${node.id} attempt ${node.attempts}: ${said}`);
    }
    return certificate;
  };

  const memoryFile = join(root, ".omega", "tree-memory.json");
  const tree = { // (4)
    solve,
    certify,
    decompose: llmNodeDecomposer({ model: provider, maxSubgoals: 3 }),
    contextOf: () => ({ catalog: "v7" }), // (5)
    maxDepth: 1
  };
  const first = await createVerifiedSocietySolver({
    ...tree,
    memory: new FileVerifiedTreeMemory(memoryFile) // (6)
  }).solve(GOAL);

  const events: string[] = [];
  const second = await createVerifiedSocietySolver({ // (7)
    ...tree,
    memory: new FileVerifiedTreeMemory(memoryFile),
    onEvent: (event) => events.push(event.kind)
  }).solve(GOAL);

  const names = (node: TaskNode) =>
    node.depth === 0 ? "root" : node.goal.startsWith("Write prices.json") ? "prices" : "summary";
  const lines = rejected.map((line) => `run 1 rejected: ${line}`);
  for (const node of first.nodes) {
    const name = names(node).padEnd(8);
    lines.push(`run 1 ${name} ${node.id}: ${node.status}, ${node.attempts} attempt(s)`);
  }
  const recalled = second.root.recalled === true ? "recalled" : "solved";
  lines.push(`run 2 root     verified ${second.verified}, ${recalled}; ` +
    `events: ${events.join(", ")}`);
  const saved = new FileVerifiedTreeMemory(memoryFile).snapshot();
  lines.push(`memory:        ${saved.verified.length} verified results, ` +
    `${saved.decompositions.length} decomposition`);
  for (const line of lines) console.log(line);
  return { first, second, lines, memoryFile, approvals, files: {
    prices: await sandbox.readFile("prices.json"),
    summary: await sandbox.readFile("summary.txt")
  } };
}

if (process.argv[1] === import.meta.filename) await main();
