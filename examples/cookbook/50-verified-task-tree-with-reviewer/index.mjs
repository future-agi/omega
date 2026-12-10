/**
 * Cookbook 50: a verified task tree with an independent reviewer.
 *
 * The goal is the total of purchase order PO-7. A model estimates it. `runVerifiedTaskTree` accepts
 * an answer only when an executed certificate passes: here the certifier recomputes the total from
 * the price catalog. The estimate is wrong twice, so the tree decomposes the order into one node per
 * line. A pricing member solves each line; each line has its own certificate; the root is then
 * verified by a composition certificate over the lines.
 *
 * Three organs watch the tree's lifecycle without the solver knowing:
 *   audit     observe  records what happened at each point
 *   coach     advise   after a failed certificate, tells the next attempt what to fix
 *   reviewer  gate     refuses any verdict that is not backed by an executed check; it must come
 *                      from a different lineage than the solver, or it fails the tree closed
 *
 * Keyless by default: a scripted model plays the estimator. With OMEGA_LIVE_VERTEX=1 (and
 * OMEGA_VERTEX_CREDS) the estimator is Gemini on Vertex AI, capped at six calls (two attempts). If
 * the live model gets the total right, the root verifies at once and nothing is decomposed.
 *
 *     node examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs
 */
import { ORGAN_HOOK_CONTRACT_VERSION, runAgent, runVerifiedTaskTree } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. The order, the price catalog, and a price cache that has gone stale for one item.
export const CATALOG_USD = { widget: 12.5, gadget: 7.25, gizmo: 40 };
const CACHED_USD = { widget: 12.5, gadget: 7.0, gizmo: 40 };
export const ORDER = [
  { sku: "widget", qty: 3 },
  { sku: "gadget", qty: 4 },
  { sku: "gizmo", qty: 1 }
];
export const ROOT_GOAL = `Total in USD for purchase order PO-7: ${ORDER.map((line) => `${line.qty} x ${line.sku}`).join(", ")}`;
const cents = (amount) => Math.round(amount * 100) / 100;
export const ORDER_TOTAL = cents(ORDER.reduce((sum, line) => sum + CATALOG_USD[line.sku] * line.qty, 0));
const lineOf = (goal) => {
  const match = /^(\d+) x (\w+)$/.exec(goal);
  return match ? { qty: Number(match[1]), sku: match[2] } : undefined;
};

// 2. The estimator: a model asked for the whole total in one go. The scripted one is wrong twice.
export function createEstimatorModel() {
  return liveOrScripted({
    scripted: { id: "scripted-estimator", turns: ["The total is $96.50.", "Apologies, the total is $104.00."] },
    maxCalls: 6
  });
}

// 3. solve / certify / decompose / compose: the four functions the tree calls. The tree supplies the
//    control (retry, decompose, abandon); these supply the task knowledge. Every output records who
//    produced it, so a reviewer can prove it is independent of the producer.
export function createPorts({ estimator = createEstimatorModel() } = {}) {
  const solve = async (node, { feedback }) => {
    const line = lineOf(node.goal);
    if (line === undefined) {
      const ask = feedback === undefined ? node.goal : `${node.goal}\nYour previous answer was rejected: ${feedback}`;
      const run = await runAgent(
        { name: "estimator", instructions: "Answer with the order total in USD only, for example: $12.34.", model: estimator.id },
        ask,
        { providers: [estimator], maxTurns: 1 }
      );
      const amount = Number(/\$?\s*([\d,]+(?:\.\d+)?)/.exec(run.content)?.[1].replace(/,/g, ""));
      return { output: Number.isFinite(amount) ? amount : run.content, producer: { id: "estimator", lineage: ["team-pricing"] } };
    }
    // The pricing member reads its cache unless told to use the live catalog.
    const prices = /live catalog/.test(feedback ?? "") ? CATALOG_USD : CACHED_USD;
    return { output: cents(line.qty * prices[line.sku]), producer: { id: "line-pricer", lineage: ["team-pricing"] } };
  };

  // The certificate EXECUTES the check: it recomputes the answer from the catalog.
  const certify = async (node) => {
    const line = lineOf(node.goal);
    const expected = line === undefined ? ORDER_TOTAL : cents(line.qty * CATALOG_USD[line.sku]);
    const what = line === undefined ? "order total" : `${line.qty} x ${line.sku} @ ${CATALOG_USD[line.sku].toFixed(2)}`;
    return {
      verdict: node.output === expected ? "pass" : "fail",
      evidence: `${what} recomputed = ${expected.toFixed(2)}; got ${node.output}`,
      certificateKind: "execute"
    };
  };

  const decompose = async (node) => (lineOf(node.goal) === undefined ? { subgoals: ORDER.map((line) => ({ goal: `${line.qty} x ${line.sku}` })) } : { subgoals: [] });
  const compose = (_parent, children) => cents(children.reduce((sum, child) => sum + child.output, 0));
  return { solve, certify, decompose, compose, estimator };
}

// 4. The organs. The mode is a ceiling: observe may only add evidence, advise may add advice, and
//    only a gate may deny, and only at certify or verdict. Hooks get a frozen copy of the node.
const organ = (id, mode, points, lineage, invoke) => ({ version: ORGAN_HOOK_CONTRACT_VERSION, id, mode, points, producer: { id, lineage }, invoke });

export function createOrgans({ reviewerLineage = ["team-review"], auditLog = [] } = {}) {
  const audit = organ("audit", "observe", ["post-solve", "verdict", "complete"], ["ops"], (ctx) => {
    auditLog.push(`${ctx.point} ${ctx.node.goal}${ctx.certificate ? ` -> ${ctx.certificate.verdict}` : ""}`);
    return { effects: [{ kind: "evidence", evidence: `audited ${ctx.node.id} at ${ctx.point}` }] };
  });
  const coach = organ("coach", "advise", ["verdict"], ["ops"], (ctx) =>
    ctx.certificate?.verdict === "fail" && lineOf(ctx.node.goal) !== undefined
      ? { effects: [{ kind: "advice", message: "Re-read unit prices from the live catalog; the cache is stale." }] }
      : { effects: [] }
  );
  const reviewer = organ("reviewer", "gate", ["verdict"], reviewerLineage, (ctx) => {
    const executed = ctx.certificate?.certificateKind === "execute" && ctx.certificate.evidence.length > 0;
    return { effects: [{ kind: "gate", decision: executed ? "allow" : "deny", evidence: executed ? "verdict backed by an executed check" : "no executed check behind this verdict" }] };
  });
  return [audit, coach, reviewer];
}

// 5. The run. Leaves are solved two at a time; each node gets at most two attempts.
export async function priceOrder({ ports = createPorts(), hooks = createOrgans(), maxDepth = 2, onEvent } = {}) {
  const events = [];
  const result = await runVerifiedTaskTree(ROOT_GOAL, {
    solve: ports.solve,
    certify: ports.certify,
    decompose: ports.decompose,
    compose: ports.compose,
    hooks,
    maxDepth,
    maxAttemptsPerNode: 2,
    concurrency: 2,
    onEvent: (event) => {
      events.push(event);
      onEvent?.(event);
    }
  });
  return { result, events };
}

if (isMain(import.meta.url)) {
  const auditLog = [];
  const { result, events } = await priceOrder({ hooks: createOrgans({ auditLog }) });
  const label = (goal) => (lineOf(goal) === undefined ? "PO-7 total" : goal);
  for (const event of events.filter((e) => ["certify", "decompose", "compose_certify", "verified", "abandon"].includes(e.kind))) {
    console.log(`${event.kind.padEnd(15)} ${label(event.goal).padEnd(11)} ${event.detail ?? ""}`.trimEnd());
  }
  console.log(`verified=${result.verified} total=${result.root.output} (${result.root.evidence})`);
  const reviews = (result.lifecycleEvents ?? []).filter((e) => e.organId === "reviewer" && e.kind === "completed").length;
  console.log(`reviewer judged ${reviews} verdicts; audit saw ${auditLog.length} lifecycle points`);
}
