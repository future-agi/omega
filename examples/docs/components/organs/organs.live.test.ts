// The organs page, live: the smallest example's adversarialVerify organ on a real model. The checker
// looks at the world, not at the answer: it accepts only when billing@2.4.1 is really live.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/organs/organs.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, runAgent, tool, type AdversarialVerifier } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model's final answer passes the organ's check only after the deploy ran", { skip: live.skip }, async () => {
  const deployed = new Set<string>();
  const deploy = tool({
    name: "deploy",
    description: "Deploy one version of a service.",
    inputSchema: { service: "string", version: "string" },
    execute: ({ service, version }: { service: string; version: string }) => {
      deployed.add(`${service}@${version}`);
      return { deployed: `${service}@${version}` };
    }
  });
  let checks = 0;
  const isLive: AdversarialVerifier = {
    verify: async () => {
      checks += 1;
      return deployed.has("billing@2.4.1")
        ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
        : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "billing@2.4.1 is not live." };
    }
  };
  const result = await runAgent(
    { name: "Release", instructions: "Deploy what you are asked to, then confirm in one sentence.", model: live.id!, tools: [deploy] },
    "Deploy billing 2.4.1.",
    { providers: [live.provider!], adversarialVerify: { verifier: isLive, maxRetries: 1 } }
  );
  const check = result.metadata?.adversarialVerification as { status: string } | undefined;
  liveLog(`model: ${live.label}`);
  liveLog(`live:   ${[...deployed].join(", ")}`);
  liveLog(`answer: ${liveText(result.content)}`);
  liveLog(`check:  ${check?.status} after ${checks} check(s)`);
  assert.ok(deployed.has("billing@2.4.1"));
  assert.ok(checks >= 1);
  assert.equal(check?.status, "verified");
});
