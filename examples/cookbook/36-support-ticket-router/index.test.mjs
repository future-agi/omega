// Keyless test for cookbook 36. Run: node --test examples/cookbook/36-support-ticket-router/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { AGENT_SPECS, SPECIALIST_IDS, TICKETS, createModel, createRouterWorkflow, routeTickets } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
const HERE = fileURLToPath(new URL("./", import.meta.url));
const ticket = (id) => TICKETS.find((item) => item.id === id);

test("each ticket reaches the specialists its fields match, and the fallback takes the rest", async () => {
  const model = createModel();
  const results = await routeTickets(TICKETS, { model });

  assert.deepEqual(results.map((result) => [result.ticket, result.status, result.handledBy]), [
    ["T-1001", "succeeded", ["billing"]],
    ["T-1002", "succeeded", ["oncall"]],
    ["T-1003", "succeeded", ["oncall", "billing"]],
    ["T-1004", "succeeded", ["general"]]
  ]);

  // An urgent billing ticket matches both branch edges: both specialists run, in the same superstep.
  const urgentBilling = results[2].run;
  const superstepOf = Object.fromEntries(urgentBilling.steps.map((step) => [step.nodeId, step.superstep]));
  assert.equal(superstepOf.oncall, 2);
  assert.equal(superstepOf.billing, 2);
  assert.deepEqual(urgentBilling.checkpoints.at(-1).matchedEdgeIds.filter((edge) => edge.startsWith("route-")).sort(), [
    "route-billing",
    "route-oncall"
  ]);

  // The output node's template reads every specialist; one that did not run reads as null.
  assert.equal(results[0].output.ticket, "T-1001");
  assert.equal(results[0].output.oncall, null);
  assert.equal(results[0].output.general, null);
  assert.match(results[0].output.billing, /^Billing here: .*\(Re: "I was charged twice for the March invoice\."\)$/);
  assert.equal(results[3].output.billing, null);
  assert.match(results[3].output.general, /^Support here: /);
});

test("the decision node outputs only the routed fields, and each specialist sees its instructions and the ticket text", async () => {
  const model = createModel();
  const [result] = await routeTickets([ticket("T-1002")], { model });

  const route = result.run.steps.find((step) => step.nodeId === "route");
  assert.deepEqual(route.output, { priority: "urgent", category: "outage" });

  assert.equal(model.calls, 1);
  assert.deepEqual(
    model.requests[0].messages.map((message) => [message.role, message.content]),
    [["system", AGENT_SPECS.oncall.instructions], ["user", ticket("T-1002").text]]
  );
});

test("equals is exact JSON equality: 'Urgent' is not 'urgent', and a missing field matches nothing", async () => {
  const results = await routeTickets(
    [
      { id: "T-2001", priority: "Urgent", category: "outage", text: "Site down." },
      { id: "T-2002", category: "billing", text: "Where is my receipt?" },
      { id: "T-2003", text: "Hello?" }
    ],
    { model: createModel({ turns: 3 }) }
  );
  assert.deepEqual(results.map((result) => result.handledBy), [["general"], ["billing"], ["general"]]);
  // A missing field renders as null in the decision output.
  assert.deepEqual(results[2].run.steps.find((step) => step.nodeId === "route").output, { priority: null, category: null });
});

test("router.workflow.json is exactly the graph the recipe builds", () => {
  const committed = JSON.parse(readFileSync(new URL("./router.workflow.json", import.meta.url), "utf8"));
  const specialists = Object.fromEntries(SPECIALIST_IDS.map((id) => [id, AGENT_SPECS[id]]));
  assert.deepEqual(committed, createRouterWorkflow(specialists).workflow);
  // Nodes reference agents by id only, so the file does not depend on which model runs them.
  assert.deepEqual(committed.nodes.filter((node) => node.kind === "agent").map((node) => node.config.agentId), SPECIALIST_IDS);
});

function omega(args) {
  const home = tempDir("omega-cookbook-36-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_LIVE_VERTEX;
  return spawnSync(process.execPath, [CLI, ...args], { cwd: REPO, env, encoding: "utf8" });
}

const specArgs = SPECIALIST_IDS.flatMap((id) => ["--spec", `${HERE}agents/${id}.agent.json`]);

test("the CLI runs the same graph: --spec loads the agents, --input-json passes the ticket as JSON", () => {
  const validate = omega(["workflow", "validate", `${HERE}router.workflow.json`]);
  assert.equal(validate.status, 0, validate.stderr);
  assert.match(validate.stdout, /^Validation: ready$/m);
  assert.match(validate.stdout, /^Issues: 0 error\(s\), 0 warning\(s\)/m);

  const input = JSON.stringify(ticket("T-1003"));
  const run = omega(["workflow", "run", `${HERE}router.workflow.json`, ...specArgs, "--input-json", input, "--no-run-store", "--json"]);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout).run;
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.steps.map((step) => step.nodeId), ["input", "route", "oncall", "billing", "final"]);
  // The CLI's default provider is echo, and the spec files say "model": "echo".
  assert.deepEqual(result.output, {
    ticket: "T-1003",
    oncall: "Echo: Checkout fails for every EU customer.",
    billing: "Echo: Checkout fails for every EU customer.",
    general: null
  });
});

test("without --spec, the CLI fails the run at the first agent node and exits 1", () => {
  const input = JSON.stringify(ticket("T-1004"));
  const run = omega(["workflow", "run", `${HERE}router.workflow.json`, "--input-json", input, "--no-run-store"]);
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^Status: failed$/m);
  assert.match(run.stdout, /references unknown agent: general/);
});

test("node examples/cookbook/36-support-ticket-router/index.mjs prints where each ticket went", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^T-1001 -> billing \(succeeded\)$/m);
  assert.match(run.stdout, /^T-1002 -> oncall \(succeeded\)$/m);
  assert.match(run.stdout, /^T-1003 -> oncall \+ billing \(succeeded\)$/m);
  assert.match(run.stdout, /^T-1004 -> general \(succeeded\)$/m);
  assert.match(run.stdout, /^ {2}general: Support here: the Export page in Settings covers this step by step\. \(Re: "How do I export my data as CSV\?"\)$/m);
});
