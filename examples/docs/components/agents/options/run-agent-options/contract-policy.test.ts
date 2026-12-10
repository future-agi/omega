// `contractPolicy`: the release policy refuses an agent with no sandbox before any model call.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel, resolveAgentContractPolicy } from "@omega/core";
import { installReplayFetch, replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./contract-policy.ts";

test("the release policy fails the run before the first model call", async () => {
  const replay = installReplayFetch({ exchanges: [{ request: { url: "https://api.openai.com/v1/responses" }, response: { json: {} } }] });
  try {
    await assert.rejects(main(), {
      message:
        "Agent contract policy 'release' failed:\n" +
        "policy.sandbox_mode_denied $.sandbox.mode: Sandbox mode 'none' is not allowed by policy 'Release Contract Policy'."
    });
    assert.equal(replay.requests.length, 0, "no request reached the vendor");
  } finally {
    replay.restore();
  }
});

test("at run time the release policy passes an agent whose handoff target is registered, and blocks one whose target is not", async () => {
  const sandbox = { mode: "local" as const, root: tmpdir() };
  const triage = agent({ id: "triage", name: "Triage", instructions: "Route requests.", model: "echo", handoffs: ["billing"], sandbox });
  const billing = agent({ id: "billing", name: "Billing", instructions: "Resolve billing requests.", model: "echo", sandbox });
  const release = resolveAgentContractPolicy("release");

  const app = createOmega({ contractPolicy: release, agents: [triage, billing] });
  const result = await app.run("triage", "I was charged twice.");
  assert.match(String(result.content), /I was charged twice\./);

  const withoutBilling = createOmega({ contractPolicy: release, agents: [triage] });
  await assert.rejects(withoutBilling.run("triage", "I was charged twice."), /No handoff target agent is available for 'billing'\./);
});

test("the enterprise policy turns every contract warning into an error, such as an agent with no tools", async () => {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    contractPolicy: resolveAgentContractPolicy("enterprise"),
    agents: [
      agent({
        name: "Support",
        instructions: "Answer in one sentence.",
        model,
        sandbox: { mode: "docker", image: "node:22", root: tmpdir(), commandAllowlist: ["ls"] }
      })
    ]
  });
  await assert.rejects(app.run("Where is order A-1042?"), {
    message:
      "Agent contract policy 'enterprise' failed:\n" +
      "tools.empty $.tools: Agent declares no tools; serious agents should expose governed capabilities even if narrow."
  });
});
