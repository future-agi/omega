// What each AgentContractOptions field changes in the contract.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderRegistry, agent, createAgentContract } from "@omega/core";
import { main } from "./contract.ts";

const statuses = (contract: ReturnType<typeof main>["declared"]) => ({
  model: contract.model.status,
  tools: contract.tools.map((t) => `${t.id}:${t.status}`),
  skills: contract.skills.map((s) => `${s.id}:${s.status}`),
  handoffs: contract.handoffs.map((h) => `${h.id}:${h.status}`)
});

test("no registries: every capability is declared, and the contract has no errors", () => {
  const { declared } = main();
  assert.deepEqual(statuses(declared), {
    model: "declared",
    tools: ["lookup_ticket:declared", "refund_order:declared"],
    skills: ["tone-guide:declared"],
    handoffs: ["billing:declared"]
  });
  assert.equal(declared.issues.some((issue) => issue.severity === "error"), false);
  assert.equal(declared.status, "ready");
});

test("each registry resolves what it holds and blocks the contract on what it lacks", () => {
  const { checked } = main();
  assert.deepEqual(statuses(checked), {
    model: "resolved",
    tools: ["lookup_ticket:resolved", "refund_order:missing"],
    skills: ["tone-guide:resolved"],
    handoffs: ["billing:resolved"]
  });
  // A resolved tool carries its annotations: risk, and whether it needs approval.
  assert.deepEqual([checked.tools[0]?.risk, checked.tools[0]?.requiresApproval], ["low", false]);
  assert.deepEqual(checked.model.supportedModalities, ["text"]);
  assert.deepEqual(checked.issues.map((issue) => `${issue.code} ${issue.path}`), ["tool.missing $.tools[1]"]);
  assert.equal(checked.status, "blocked");
});

test("generatedAt stamps the contract and changes neither its id nor its fingerprint", () => {
  const { declared, later } = main();
  assert.equal(later.generatedAt, "2026-09-26T09:00:00.000Z");
  assert.deepEqual([later.id, later.fingerprint], [declared.id, declared.fingerprint]);
});

test("a model no provider serves is an error only when providers is passed", () => {
  const other = agent({ name: "Other", instructions: "x", model: "openai:gpt-4o-mini" });
  const contract = createAgentContract(other.spec, { providers: new ProviderRegistry() });
  assert.equal(contract.model.status, "missing");
  assert.ok(contract.issues.some((issue) => issue.code === "model.missing_provider"));
  assert.equal(createAgentContract(other.spec).model.status, "declared");
});
