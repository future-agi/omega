// RunSocietyTreeOptions: childPolicy, and what a failed child team means for its parent; then Charter.budget.tokens
// over a whole tree and the usage each node reports. Two seeded teams run under one root.
import { runSocietyTree, type Charter, type ModelProvider, type RunSocietyTreeOptions } from "@omega/core";
import { charter } from "../charter.ts";
import { base, CANDIDATES, PLAN } from "../crew.ts";

const teams = [charter("Research Postgres", 1), charter("Research SQLite", 1)];

async function tree(options: Partial<RunSocietyTreeOptions>) {
  const result = await runSocietyTree(charter("Choose a database", 2), CANDIDATES, { societyId: "db-choice" }, {
    runId: "db-run",
    runtimeOptions: {
      ...base(),
      workerExecutor: async (input) => { // (1)
        if (input.societyId === "team-2") throw new Error("the SQLite docs site is down");
        return `${input.assignee} finished ${input.subtaskId}`;
      }
    },
    idGen: (() => { let serial = 0; return () => `team-${++serial}`; })(),
    initialSubSocietyCharters: teams,
    ...options
  });
  const { succeeded, terminationReason, failedChildren } = result.rootResult;
  return {
    succeeded,
    terminationReason,
    failedChildren: failedChildren.map((child) => `${child.nodeId} ${child.outcome}${child.coveredBy !== undefined ? `, covered by ${child.coveredBy}` : ""}`)
  };
}

/** A model that plans the crew's two subtasks and answers each, reporting 25 tokens a call. */
function countedModel(): ModelProvider & { readonly calls: number } {
  const usage = { totalTokens: 25 };
  let calls = 0;
  return {
    id: "counted",
    supports: ["text"],
    get calls() { return calls; },
    async generate(request) {
      calls += 1;
      const asked = request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
      return asked.includes("Society goal:")
        ? { usage, content: JSON.stringify({ mode: "society", rationale: "research, then review", subtasks: PLAN }) }
        : { usage, content: "done" };
    }
  };
}

async function budgeted(root: Charter) {
  const model = countedModel();
  const { workerExecutor: _executor, ...crew } = base(); // a workerExecutor's calls cannot be counted
  const result = await runSocietyTree(root, CANDIDATES, { societyId: "db-choice" }, {
    runId: "db-run",
    runtimeOptions: { ...crew, decompositionProvider: model, workerProvider: model },
    idGen: (() => { let serial = 0; return () => `team-${++serial}`; })(),
    initialSubSocietyCharters: teams
  });
  return {
    modelCalls: model.calls,
    tree: result.usage, // (3)
    teams: [...result.rootResult.subResults].map(([id, team]) => `${id}: ${team.usage.subtreeTokens} tokens, ${team.terminationReason}`)
  };
}

export async function main() {
  return {
    all: await tree({}),
    covered: await tree({
      verifyNode: async ({ artifact, failedChildren }) => ({ // (2)
        ok: artifact.length > 0,
        ...(failedChildren !== undefined && artifact.includes("finished review")
          ? { coveredChildren: failedChildren.map((child) => child.nodeId) }
          : {})
      })
    }),
    bestEffort: await tree({ childPolicy: "best-effort" }),
    open: await budgeted(charter("Choose a database", 2)),
    capped: await budgeted({ ...charter("Choose a database", 2), budget: { steps: 4, tokens: 60, depthRemaining: 2 } }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
