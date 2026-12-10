/**
 * Cookbook 49: a society tree and an elastic crew of workers.
 *
 * Part 1, `runSocietyTree`: pick a widget vendor that can deliver within 14 days. Two teams research
 * one vendor each, in parallel, as sub-societies. Then the root society reads what the teams handed
 * back and recommends one vendor. An independent verifier checks every node. When the root's
 * recommendation breaks the deadline, the verifier rejects it and the tree grows a helper
 * sub-society that fixes it.
 *
 * Part 2, `runElasticSociety`: write release notes with one section per changed package. The number
 * of workers is the number of packages. Sections are written in parallel (at most two at a time),
 * joined, and verified. A worker that fails leaves a gap. The verifier names the gap, and the next
 * round forks workers only for the missing sections.
 *
 * Keyless by default: scripted models play the planner and the workers. With OMEGA_LIVE_VERTEX=1
 * (and OMEGA_VERTEX_CREDS), Part 2's section writers run on Gemini through Vertex AI for two
 * packages: usually two model calls, six at most. Part 1 always stays scripted: one tree run makes nine to twelve
 * model calls.
 *
 *     node examples/cookbook/49-society-tree-and-elastic-workers/index.mjs
 */
import { runAgent, runElasticSociety, runSocietyTree } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, scriptedModel } from "@omega/core/testing";

// ---------------------------------------------------------------------------------------------
// Part 1: a society tree
// ---------------------------------------------------------------------------------------------

// 1. What the "research" finds, the deadline, and the candidate agents. The mock role bidding (the
//    default emergence provider) scores word overlap between a candidate's capabilities and each
//    fixed role's description (roleSource: "fixed", below), so they fill researcher, implementer and critic.
export const VENDOR_QUOTES = { Acme: { unitUsd: 12.5, leadDays: 9 }, Bolt: { unitUsd: 11, leadDays: 21 } };
export const DEADLINE_DAYS = 14;
export const ROOT_GOAL = `Recommend one widget vendor that can deliver within ${DEADLINE_DAYS} days`;

export const CANDIDATES = [
  { id: "analyst", name: "Analyst", capabilities: "gathers information explores problem space" },
  { id: "builder", name: "Builder", capabilities: "implements solution" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews critiques correctness" }
];

// 2. The planner. Every node's society asks it to split the node's goal into subtasks. The runtime
//    puts the goal on a "Society goal:" line; the reply is the decomposition JSON the runtime parses.
export function plan(goal) {
  const vendor = /^Research vendor (\w+)/.exec(goal)?.[1];
  const subtasks = vendor
    ? [
        { id: "subtask-1", objective: `Collect the unit price and lead time quoted by ${vendor}`, role: "explore", dependsOn: [], successCriterion: `a QUOTE line for ${vendor}` },
        { id: "subtask-2", objective: `Check the ${vendor} quote against the catalog`, role: "review", dependsOn: ["subtask-1"], successCriterion: `a CHECKED line for ${vendor}` }
      ]
    : [
        { id: "subtask-1", objective: "Tabulate every vendor quote", role: "explore", dependsOn: [], successCriterion: "one QUOTE line per vendor" },
        { id: "subtask-2", objective: `Recommend one vendor. Goal: ${goal}`, role: "review", dependsOn: ["subtask-1"], successCriterion: "one RECOMMEND line" }
      ];
  return { mode: "society", rationale: "gather, then decide", subtasks };
}

export function createPlannerModel() {
  return scriptedModel({
    id: "scripted-planner",
    turns: Array.from({ length: 12 }, () => (request) => {
      const goal = /^Society goal: (.*)$/m.exec(request.messages.at(-1).content)[1];
      return JSON.stringify(plan(goal));
    })
  });
}

// 3. The workers. Each call is one subtask: the objective is the first line of the user message,
//    followed by the subtask contract, the children's handed-back artifacts and the prior subtask's
//    artifact. `ignoreDeadline` makes the recommender pick the cheapest vendor (a plausible mistake)
//    until a verifier's rejection reaches it through the goal text.
const quoteLine = (vendor) => `QUOTE ${vendor} unit=$${VENDOR_QUOTES[vendor].unitUsd.toFixed(2)} lead=${VENDOR_QUOTES[vendor].leadDays}d`;
const QUOTE = /QUOTE (\w+) unit=\$([\d.]+) lead=(\d+)d/g;
export const quotesIn = (text) => [...new Map([...text.matchAll(QUOTE)].map((m) => [m[1], { vendor: m[1], unitUsd: Number(m[2]), leadDays: Number(m[3]) }])).values()];

export function work(objective, context, { ignoreDeadline }) {
  let match;
  if ((match = /^Collect the unit price and lead time quoted by (\w+)/.exec(objective))) return quoteLine(match[1]);
  if ((match = /^Check the (\w+) quote/.exec(objective))) {
    const [quote] = quotesIn(context);
    return quote?.unitUsd === VENDOR_QUOTES[match[1]]?.unitUsd ? `CHECKED ${match[1]} matches the catalog` : `CHECK FAILED ${match[1]}`;
  }
  if (objective.startsWith("Tabulate every vendor quote")) {
    // Read what the child teams handed back; with no children (a grown helper), research afresh.
    const seen = quotesIn(context);
    return (seen.length > 0 ? seen.map((q) => q.vendor) : Object.keys(VENDOR_QUOTES)).map(quoteLine).join("\n");
  }
  if (objective.startsWith("Recommend one vendor")) {
    const quotes = quotesIn(context);
    const toldAboutDeadline = !ignoreDeadline || /verification failed/.test(objective);
    const pick = quotes
      .filter((q) => !toldAboutDeadline || q.leadDays <= DEADLINE_DAYS)
      .sort((a, b) => a.unitUsd - b.unitUsd)[0];
    return pick ? `RECOMMEND ${pick.vendor} unit=$${pick.unitUsd.toFixed(2)} lead=${pick.leadDays}d` : "NO VENDOR FITS";
  }
  return "ACK";
}

export function createWorkerModel({ ignoreDeadline = false } = {}) {
  return scriptedModel({
    id: "scripted-workers",
    turns: Array.from({ length: 16 }, () => (request) => {
      const text = request.messages.find((message) => message.role === "user").content;
      const [objective, ...rest] = text.split("\n");
      return work(objective, rest.join("\n"), { ignoreDeadline });
    })
  });
}

// 4. The verifier: independent of the workers, it re-derives the answer from the node's artifact.
//    A team node must produce a QUOTE; the root must end with a RECOMMEND that meets the deadline.
export async function verifyNode({ goal, artifact }) {
  const vendor = /^Research vendor (\w+)/.exec(goal)?.[1];
  if (vendor) return artifact.includes(`QUOTE ${vendor} `) ? { ok: true } : { ok: false, reason: `no QUOTE for ${vendor}` };
  const last = [...artifact.matchAll(/RECOMMEND (\w+) unit=\$[\d.]+ lead=(\d+)d/g)].at(-1);
  if (last === undefined) return { ok: false, reason: "no RECOMMEND line" };
  const leadDays = Number(last[2]);
  return leadDays <= DEADLINE_DAYS ? { ok: true } : { ok: false, reason: `${last[1]} lead time ${leadDays}d misses the ${DEADLINE_DAYS}-day deadline` };
}

// 5. The tree: one root charter, two seeded team charters, one shared wall-clock budget.
const charter = (goal, depthRemaining) => ({ goal, successCriteria: [goal], budget: { steps: 4, depthRemaining }, authorityScope: ["execute", "decompose", "delegate"] });

export async function runVendorTree({ planner = createPlannerModel(), workers = createWorkerModel(), verify = verifyNode, onEvent } = {}) {
  let nextId = 0;
  return runSocietyTree(charter(ROOT_GOAL, 2), CANDIDATES, { societyId: "vendor-choice" }, {
    runId: "vendor-choice-run",
    idGen: () => `node-${++nextId}`,
    maxWallClockMs: 60_000,
    initialSubSocietyCharters: Object.keys(VENDOR_QUOTES).map((vendor) => charter(`Research vendor ${vendor}`, 1)),
    ...(verify !== null ? { verifyNode: verify } : {}),
    ...(onEvent !== undefined ? { onEvent } : {}),
    runtimeOptions: { decompositionProvider: planner, workerProvider: workers, maxPeerRounds: 0, roleSource: "fixed" }
  });
}

// ---------------------------------------------------------------------------------------------
// Part 2: an elastic society
// ---------------------------------------------------------------------------------------------

// 6. The work: one release-notes section per changed package of a (made-up) web shop. The number of
//    packages is the number of workers the society forks.
export const CHANGES = {
  api: ["orders endpoint returns 409 on a duplicate idempotency key", "rate limit raised to 200 requests per minute"],
  billing: ["invoices show the tax rate per line"],
  search: ["typo-tolerant matching for product names"],
  web: ["checkout keeps the cart after a session timeout"],
  mobile: ["push notifications for shipped orders"]
};

export function sectionTask(pkg) {
  return `Write the release-notes section for the ${pkg} package. Start with the line "## ${pkg}", then one bullet per change:\n${CHANGES[pkg].map((change) => `- ${change}`).join("\n")}`;
}

// 7. The section writer. Scripted: it formats the changes it was given. `failFirst` names packages
//    whose first call fails the way a rate-limited provider does.
export function createSectionModel({ failFirst = ["billing"] } = {}) {
  const failed = new Set();
  return liveOrScripted({
    scripted: {
      id: "scripted-section-writer",
      turns: Array.from({ length: 12 }, () => (request) => {
        const task = request.messages.at(-1).content;
        const pkg = /the (\w+) package/.exec(task)[1];
        if (failFirst.includes(pkg) && !failed.has(pkg)) {
          failed.add(pkg);
          return new Error("429 Too Many Requests");
        }
        return [`## ${pkg}`, ...task.split("\n").filter((line) => line.startsWith("- "))].join("\n");
      })
    },
    maxCalls: 6
  });
}

// 8. The elastic loop. decomposeParallel decides how many workers this round needs: every package on
//    round 1, then only the packages the verifier reported missing. solveMember runs one worker (a
//    one-turn agent). collaborate joins the sections; verify checks that every package has one.
export async function runReleaseNotes({ model = createSectionModel(), packages = Object.keys(CHANGES), maxConcurrent = 2, maxMembers = 8 } = {}) {
  const sections = new Map();
  const trace = { rounds: [], feedback: [], peakInFlight: 0, progress: [] };
  let inFlight = 0;
  const result = await runElasticSociety({
    decomposeParallel: async (feedback, round) => {
      trace.feedback.push(feedback);
      const missing = /^missing sections: (.+)$/m.exec(feedback ?? "")?.[1].split(", ") ?? packages;
      trace.rounds.push({ round, units: missing });
      return missing.map((pkg) => ({ id: pkg, subtask: sectionTask(pkg) }));
    },
    solveMember: async (unit) => {
      trace.peakInFlight = Math.max(trace.peakInFlight, ++inFlight);
      try {
        const run = await runAgent(
          { name: `notes-${unit.id}`, instructions: "You write release notes. Follow the requested format exactly.", model: model.id },
          unit.subtask,
          { providers: [model], maxTurns: 1 }
        );
        return run.content;
      } finally {
        inFlight -= 1;
      }
    },
    collaborate: async (results) => {
      for (const member of results) if (member.error === undefined && member.output.trim() !== "") sections.set(member.unit.id, member.output.trim());
    },
    verify: async () => {
      const missing = packages.filter((pkg) => !sections.has(pkg));
      return missing.length === 0
        ? { passed: true, reason: `all ${packages.length} sections present` }
        : { passed: false, reason: `missing sections: ${missing.join(", ")}`, observed: `have: ${[...sections.keys()].join(", ") || "none"}` };
    },
    maxMembers,
    maxConcurrent,
    onProgress: (stage, meta) => trace.progress.push({ stage, ...meta })
  });
  const notes = packages.filter((pkg) => sections.has(pkg)).map((pkg) => sections.get(pkg)).join("\n\n");
  return { result, notes, trace };
}

// 9. The tree's expansions and verdicts as summary lines. Children are labelled in expansion order
//    (node-1, node-2, …), because the runtime id counter is also used inside each society. The seeded
//    teams run in parallel, so their verdicts are listed in charter order, not finish order; the rest
//    keep event order.
export function treeSummary(tree) {
  const events = tree.events.filter((e) => e.kind === "agent.society.expanded" || e.metadata?.kind === "verify");
  const children = events.filter((e) => e.kind === "agent.society.expanded");
  const labels = new Map(children.map((child, i) => [child.nodeId, `node-${i + 1}`]));
  const seeds = children.filter((child) => child.metadata.growth === undefined);
  const initial = [...seeds, ...seeds.flatMap((seed) => events.filter((e) => e.metadata?.kind === "verify" && e.nodeId === seed.nodeId))];
  return [...initial, ...events.filter((e) => !initial.includes(e))].map((event) => {
    const label = labels.get(event.nodeId) ?? event.nodeId;
    return event.kind === "agent.society.expanded"
      ? `expanded ${label}: ${event.metadata.growth ?? "seeded"} "${event.metadata.goal.length > 72 ? `${event.metadata.goal.slice(0, 72)}…` : event.metadata.goal}"`
      : `verify ${label} (${event.metadata.phase}): ${event.metadata.verifiedOk ? "ok" : `rejected, ${event.metadata.reason}`}`;
  });
}

if (isMain(import.meta.url)) {
  const tree = await runVendorTree({ workers: createWorkerModel({ ignoreDeadline: true }) });
  console.log(`tree: ${tree.metrics.totalNodes} nodes, depth ${tree.metrics.maxDepthReached}, succeeded=${tree.rootResult.succeeded}`);
  for (const line of treeSummary(tree)) console.log(`  ${line}`);
  console.log(`  final: ${[...tree.rootResult.mergedArtifact.matchAll(/^RECOMMEND .*$/gm)].at(-1)[0]}`);

  const live = isLive();
  const { result, notes, trace } = await runReleaseNotes(live ? { packages: ["api", "web"] } : {});
  console.log(`elastic: accepted=${result.accepted} rounds=${result.rounds} peakMembers=${result.peakMembers} peakInFlight=${trace.peakInFlight}`);
  for (const round of trace.rounds) console.log(`  round ${round.round}: ${round.units.join(", ")}`);
  console.log(notes);
}
