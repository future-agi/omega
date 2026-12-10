// Showcase "An engineering team of agents". A planner splits a feature request into a verified
// task tree; engineers build their subtasks in parallel, each in its own sandboxed checkout; a docs
// crew grows to one writer per helper; the maintainers' checks, run by the CI runner, decide
// whether each result counts; risky tool calls need approval; each subtask spends from its own
// ledger; verified work stays on disk, so a killed run resumes; each CI verdict leaves a receipt.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FileVerifiedTreeMemory,
  OmegaSpendBudgetExceededError,
  ORGAN_HOOK_CONTRACT_VERSION,
  agent,
  createGroundTruthReceipt,
  createOmega,
  createPromotionLedger,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  decidePromotion,
  jsonObjectOutput,
  runAgent,
  runVerifiedTaskTree,
  type ChildComposer,
  type ModelProvider,
  type NodeCertifier,
  type NodeDecomposer,
  type NodeSolver,
  type OmegaSpendBudgetLedger,
  type OrganHook,
  type PromotionLedger,
  type TaskLifecycleNode,
  type TaskNode,
  type VerifiedTaskTreeOptions
} from "@omega/core";
import { checksFor, green, patchOf, readScope, runCi, summarize } from "./ci.ts";
import { providerFor } from "./live.ts";
import { approvals, docsCrew, engineer, workspaceSandbox } from "./members.ts";
import { REPO_FILES, alignDocPaths, checkout, createRepo, tempDir } from "./repo.ts";
import { readTrace, report, teamLog, type TeamLog } from "./trace.ts";

export const MODEL = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini";
export const REQUEST =
  "Share cards: src/share-card.js calls slugify, truncate and readingTime, which do not exist " +
  "yet. Implement the three helpers so the tests pass, and document each one under docs/.";
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

/** One subtask of the plan: who owns it, the files it may change, and whether it stands alone. */
export interface Subtask {
  readonly name: string;
  readonly goal: string;
  readonly files: readonly string[];
  readonly owner: "engineer" | "docs-crew";
  readonly independent: boolean;
}

/** What one run of the team shares: its files, trace, receipts, budgets, plan and deadline. */
export interface Team {
  readonly dir: string;
  readonly run: string;
  readonly base: string;
  readonly log: TeamLog;
  readonly promotions: PromotionLedger;
  readonly budgets: Map<string, OmegaSpendBudgetLedger>;
  readonly subtasks: Map<string, Subtask>;
  readonly capUsd: number;
  readonly signal: AbortSignal;
}

// The planner reads the request and the repository and returns the subtasks.
const planOutput = jsonObjectOutput({
  subtasks: {
    type: "array",
    items: {
      type: "object",
      properties: {
        name: { type: "string" },
        goal: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        owner: { type: "string", enum: ["engineer", "docs-crew"] },
        independent: { type: "boolean" }
      },
      required: ["name", "goal", "files", "owner", "independent"]
    }
  }
});

export const PLANNER_INSTRUCTIONS = [
  "You are the tech lead. Split the feature request into at most 4 subtasks people can do at once.",
  "Give each subtask the files it may change; no file may be in two subtasks. Mark it independent",
  "when it needs no other subtask's result. The owner is docs-crew for docs, otherwise engineer.",
  "Files under test/ and scripts/ belong to the maintainers and are in no subtask."
].join(" ");

export function planner(team: Team): NodeDecomposer {
  return async (node) => {
    const file = join(team.dir, "plan.json");
    const kept = existsSync(file);
    const subtasks = kept ? JSON.parse(readFileSync(file, "utf8")) as Subtask[]
      : await askPlanner(team, node.goal);
    if (!kept) {
      writeFileSync(`${file}.tmp`, JSON.stringify(subtasks, null, 2));
      renameSync(`${file}.tmp`, file); // (1)
    }
    for (const subtask of subtasks) {
      team.subtasks.set(subtask.goal, subtask); // (2)
      const text = [subtask.name, subtask.owner, ...subtask.files].join("\t");
      if (!kept) team.log({ node: "plan", kind: "plan", text });
    }
    if (kept) team.log({ node: "plan", kind: "recall", text: "kept the plan in plan.json" });
    return {
      subgoals: subtasks.map((subtask) => ({
        goal: subtask.goal,
        assignee: subtask.owner,
        independent: subtask.independent, // (3)
        scope: [...subtask.files]
      }))
    };
  };
}

async function askPlanner(team: Team, goal: string): Promise<Subtask[]> {
  const model = modelFor(team, "planner", 0.1);
  const app = createOmega({
    providers: [model],
    agents: [agent({ name: "Planner", instructions: PLANNER_INSTRUCTIONS, model: model.id,
      output: planOutput })]
  });
  const repository = `Repository files:\n${Object.keys(REPO_FILES).join("\n")}\n\n` +
    `src/share-card.js:\n${REPO_FILES["src/share-card.js"]}`;
  const { value } = await app.runJson(`${goal}\n\n${repository}`, { signal: team.signal });
  const { subtasks } = value as unknown as { subtasks: Subtask[] };
  return subtasks.map((subtask) => ({ ...subtask, files: alignDocPaths(subtask.files) }));
}

// Solve a node: its owner works in a checkout of its own and spends from its own ledger.
export function solver(team: Team): NodeSolver {
  return async (node, { feedback, siblings }) => {
    const name = nameOf(team, node);
    const scope = scopeOf(team, node);
    const workspace = join(team.dir, "work", team.run, name);
    if (!existsSync(workspace)) checkout(team.base, workspace);
    const model = modelFor(team, name, team.capUsd); // (1)
    const task = [node.goal, ...teammatesWork(node, siblings),
      ...(feedback === undefined ? [] : [`Your last attempt was rejected by CI: ${feedback}`])
    ].join("\n\n"); // (2)
    try {
      if (node.assignee === "docs-crew") await docsCrew(team, workspace, model, task);
      else {
        await runAgent(engineer(node.goal, scope, model), task, {
          providers: [model],
          sandboxFactory: () => workspaceSandbox(workspace),
          approveTool: approvals(team, name, scope),
          maxTurns: 8,
          run: { signal: team.signal } // (3)
        });
      }
    } catch (error) {
      if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
      return { output: { files: {}, stopped: `out of budget: ${error.message}` } }; // (4)
    }
    const producer = { id: `${node.assignee}:${name}`, lineage: ["engineering"] }; // (5)
    return { output: { files: readScope(workspace, scope) }, producer };
  };
}

/** For a subtask the plan marks dependent: the files its teammates already had verified. */
function teammatesWork(node: TaskNode, siblings: readonly TaskNode[]): string[] {
  if (node.fanOut?.independent !== false) return []; // independent subtasks run at the same time
  return siblings.flatMap((sibling) => Object.entries(patchOf(sibling).files))
    .map(([path, text]) => `Verified by a teammate, ${path}:\n${text}`);
}

/** A model bound to one ledger: every call it makes is reserved and charged there first. */
export function modelFor(team: Team, name: string, capUsd: number): ModelProvider {
  let ledger = team.budgets.get(name);
  if (ledger === undefined) {
    ledger = createSpendBudgetLedger({
      id: `budget:${name}`,
      policy: { maxRunUsd: capUsd, reserveOutputTokens: 4096, priceTable: { [MODEL]: PRICE } }
    });
    ledger.subscribe((event) => {
      if (event.kind !== "settled") return;
      team.log({ node: name, kind: "spend", text: String(event.settlement.chargedSpend.usd) });
    });
    team.budgets.set(name, ledger);
  }
  return createSpendBudgetedModelProvider(providerFor(MODEL), ledger);
}

// The check: the CI runner decides; its result becomes a receipt and a promotion decision.
export function ciCertifier(team: Team): NodeCertifier {
  return async (node) => {
    const name = nameOf(team, node);
    const patch = patchOf(node);
    if (patch.stopped !== undefined) {
      const text = `no deliverable (${patch.stopped}) -> insufficient`;
      team.log({ node: name, kind: "ci", text });
      return { verdict: "insufficient", evidence: patch.stopped, certificateKind: "none" };
    }
    const ci = await runCi(team.base, patch, scopeOf(team, node), checksOf(node, team));
    const subject = { kind: "code", id: name };
    const receipt = createGroundTruthReceipt({
      subject,
      verifier: { id: "ci-runner", kind: "execution", trustTier: "strong", independent: true },
      checks: ci.runs.map((run) => ({
        id: run.check,
        status: green(run) ? "passed" : "failed",
        assertions: [`${run.check}: ${run.passed} of ${run.total} passed`]
      }))
    });
    const producer = { id: node.producer?.id ?? "engineering-team" };
    team.promotions.record(decidePromotion({ subject, producer, receipts: [receipt] })); // (1)
    const verdict = ci.runs.length === 0 ? "insufficient" : ci.passed ? "pass" : "fail";
    const [counts, ...failures] = summarize(ci).split("\n");
    const recalled = node.recalled === true; // (2)
    const text = [`${recalled ? "recalled; ci re-ran" : "ci"} ${counts} -> ${verdict}`, ...failures].join("\n");
    team.log({ node: name, kind: recalled ? "recall" : "ci", text });
    return { verdict, evidence: summarize(ci), certificateKind: "execute" };
  };
}

// The reviewer accepts a pass only from an executed check.
export function reviewer(_team: Team): OrganHook {
  const gate = (decision: "allow" | "deny", evidence: string) => ({
    effects: [{ kind: "gate" as const, decision, evidence }]
  });
  return {
    version: ORGAN_HOOK_CONTRACT_VERSION,
    id: "reviewer",
    mode: "gate",
    points: ["verdict"],
    producer: { id: "reviewer", lineage: ["review"] }, // (3)
    budget: { timeoutMs: 60_000, maxInvocations: 100 },
    invoke: async ({ certificate }) => {
      if (certificate?.verdict !== "pass") return gate("allow", "nothing to accept");
      if (certificate.certificateKind !== "execute") return gate("deny", "no executed check");
      return gate("allow", "backed by the CI run");
    }
  };
}

// The merge: a parent's patch is its children's patches; the CI then runs every check on it.
export function merger(team: Team): ChildComposer {
  return (_parent, children) => {
    const files = Object.assign({}, ...children.map((child) => patchOf(child).files));
    team.log({ node: "feature", kind: "merge", text: `merged ${children.length} patches` });
    return { files };
  };
}

// The run: plan first, one gate, verified work kept on disk, one deadline.
export async function runTeam(options: {
  dir: string;
  run?: string;
  capUsd?: number;
  deadlineMs?: number;
}, adjust = (tree: VerifiedTaskTreeOptions, _team: Team) => tree) {
  const runs = readTrace(join(options.dir, "trace.jsonl")).map((entry) => Number(entry.run));
  const run = options.run ?? String(Math.max(0, ...runs) + 1); // run 1, or the next one
  const team: Team = {
    dir: options.dir,
    run,
    base: createRepo(join(options.dir, "base")),
    log: teamLog(join(options.dir, "trace.jsonl"), run),
    promotions: createPromotionLedger(() => new Date().toISOString(), {
      filePath: join(options.dir, "promotions.jsonl") // (1)
    }),
    budgets: new Map(),
    subtasks: new Map(),
    capUsd: options.capUsd ?? 0.5,
    signal: AbortSignal.timeout(options.deadlineMs ?? 10 * 60_000) // (2)
  };
  const result = await runVerifiedTaskTree(REQUEST, adjust({ // (3)
    decompose: planner(team),
    fanOut: { decide: () => ({ kind: "fan-out", reason: "plan before any code" }) }, // (4)
    solve: solver(team),
    certify: ciCertifier(team),
    compose: merger(team),
    hooks: [reviewer(team)],
    memory: new FileVerifiedTreeMemory(join(options.dir, "verified.json")), // (5)
    contextOf: (node) => (node.fanOut === undefined ? undefined : [...node.fanOut.scope]), // (6)
    maxDepth: 1,
    deadRouteThreshold: 3, // (7)
    onEvent: ({ kind, detail = "", ...node }) => {
      if (kind === "fanout_decided") team.log({ node: "plan", kind: "fanout", text: detail });
      if (kind === "abandon") team.log({ node: nameOf(team, node), kind, text: detail });
    }
  }, team));
  team.log({ node: "feature", kind: "result", text: `feature verified: ${result.verified}` });
  return { result, team };
}

export async function main(dir = tempDir("omega-engineering-team-")) {
  const { result } = await runTeam({ dir });
  for (const line of report(dir)) console.log(line);
  return { result, dir };
}

// Names, scopes and checks: a subtask by its plan entry, the feature by what the plan covers.
type NodeLike = { goal?: string } & Partial<Pick<TaskLifecycleNode, "depth" | "fanOut" | "output">>;

export function nameOf(team: Team, node: NodeLike): string {
  return team.subtasks.get(node.goal ?? "")?.name ?? "feature";
}

export function scopeOf(team: Team, node: NodeLike): readonly string[] {
  if (node.fanOut !== undefined) return node.fanOut.scope;
  const planned = [...team.subtasks.values()].flatMap((subtask) => subtask.files);
  return planned.length > 0 ? planned : Object.keys(patchOf(node).files); // a recalled feature
}

export function checksOf(node: NodeLike, team: Team): string[] {
  return node.depth === 0 ? checksFor("all") : checksFor(scopeOf(team, node));
}

if (process.argv[1] === import.meta.filename) {
  providerFor(MODEL); // a live run stops here, before any work, when the vendor's key is missing
  console.log(`run files: ${(await main(process.argv[2])).dir}`);
}
