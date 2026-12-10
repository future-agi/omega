// "Route tickets to specialist agents": each ticket reaches every specialist whose branch matches,
// the fallback takes a ticket no branch matched, and each specialist is shown its own instructions
// and only the ticket text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output } from "./route-to-specialists-output.ts";
import { REPLIES, classifiedExchanges, routedExchanges } from "./route-to-specialists-replies.ts";
import { TICKETS, classifier, main, routeByModel, router, specialists } from "./route-to-specialists.ts";

test("step 1: every specialist runs on the same model and is offered no tools", () => {
  for (const spec of Object.values(specialists)) {
    assert.equal(spec.model, MODELS.openai);
    assert.deepEqual(spec.tools, []);
  }
});

test("step 2: the router's branch edges test one field each, and one edge is the fallback", () => {
  const edges = router.workflow.edges.filter((edge) => edge.source === "route");
  assert.deepEqual(edges.map((edge) => [edge.target, edge.kind, edge.condition]), [
    ["oncall", "branch", { path: "output.priority", equals: "urgent" }],
    ["billing", "branch", { path: "output.category", equals: "billing" }],
    ["general", "fallback", undefined]
  ]);
});

test("check that it works: every ticket reaches the specialists its fields match", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: routedExchanges }, () => main());

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "T-1001 -> billing (succeeded)",
    "T-1002 -> oncall (succeeded)",
    "T-1003 -> oncall + billing (succeeded)",
    "T-1004 -> general (succeeded)"
  ]);

  // An urgent billing ticket matches both branches: both specialists run in the same superstep.
  const both = result[2]!;
  const superstep = Object.fromEntries(both.steps.map((step) => [step.nodeId, step.superstep]));
  assert.deepEqual(superstep, { input: 0, route: 1, oncall: 2, billing: 2, final: 3 });
  assert.deepEqual(both.output, {
    ticket: "T-1003",
    oncall: REPLIES.oncall,
    billing: REPLIES.billing,
    general: null
  });

  // The decision step's output is exactly the routed fields.
  const route = result[0]!.steps.find((step) => step.nodeId === "route");
  assert.deepEqual(route?.output, { priority: "normal", category: "billing" });

  // What each model call was shown: the specialist's instructions, and the ticket text only.
  assert.deepEqual(requests.map((request) => request.view.system), [
    specialists.billing.instructions,
    specialists.oncall.instructions,
    specialists.oncall.instructions,
    specialists.billing.instructions,
    specialists.general.instructions
  ]);
  assert.deepEqual(requests[0]!.view.messages, [{ role: "user", text: "I was charged twice in March." }]);
  assert.ok(requests.every((request) => request.view.tools.length === 0));
});

test("conditions compare JSON exactly: 'Urgent' and a missing field both fall back", async (t) => {
  t.mock.method(console, "log", () => {});
  const tickets = [
    { id: "T-2001", priority: "Urgent", category: "outage", text: "Site down." },
    { id: "T-2002", text: "Hello?" }
  ];
  const exchanges = tickets.map((ticket, index) =>
    replyExchange(MODELS.openai, { id: `g${index}`, text: REPLIES.general }, {
      system: specialists.general.instructions,
      userIncludes: [ticket.text]
    })
  );
  const { result } = await withReplay({ exchanges }, () =>
    main(tickets as unknown as typeof TICKETS)
  );
  assert.deepEqual(
    result.map((run) => run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId)),
    [["general"], ["general"]]
  );
  // A missing field renders as null in the decision output.
  const route = result[1]!.steps.find((step) => step.nodeId === "route");
  assert.deepEqual(route?.output, { priority: null, category: null });
});

test("an app with no provider for the agents' model fails the run at the first specialist", async () => {
  const run = await createOmega().runWorkflow(router, TICKETS[0]!);
  assert.equal(run.status, "failed");
  const billing = run.steps.find((step) => step.nodeId === "billing");
  assert.equal(billing?.status, "failed");
  assert.match(String(billing?.error), /No provider is registered for model 'openai:gpt-4o-mini'\./);
});

test("the output script prints the routing and the output of the two-branch ticket", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[2], "T-1003 -> oncall + billing (succeeded)");
  assert.deepEqual(JSON.parse(lines.at(-1)!), {
    ticket: "T-1003",
    oncall: REPLIES.oncall,
    billing: REPLIES.billing,
    general: null
  });
});

test("variation: a classifier names the category, and the decision step routes on its answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: classifiedExchanges }, () => routeByModel());

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "T-1001 -> classify + billing (succeeded)",
    "T-1002 -> classify + oncall (succeeded)",
    "T-1003 -> classify + general (succeeded)",
    "T-1004 -> classify + general (succeeded)"
  ]);
  // The decision step's output is the classifier's text, compared exactly: "Billing." is no match.
  const routes = result.map((run) => run.steps.find((step) => step.nodeId === "route")?.output);
  assert.deepEqual(routes, [
    { category: "billing" }, { category: "outage" }, { category: "Billing." }, { category: "other" }
  ]);
  // The classifier and then one specialist per ticket, each shown only the ticket text.
  assert.deepEqual(requests.filter((_, index) => index % 2 === 0).map((r) => r.view.system),
    TICKETS.map(() => classifier.instructions));
});
