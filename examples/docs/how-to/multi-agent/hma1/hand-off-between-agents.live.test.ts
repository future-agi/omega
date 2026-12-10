// Hand off between agents, live: the page's triage desk on a real model. A billing question is
// handed to billing; an account takeover is held for approval, and runs on security once approved.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega, type RunOutput } from "@omega/core";
import { aliasProvider } from "../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { billing, security, triage, type BlockedHandoff } from "./hand-off-between-agents.ts";

const live = liveModel();

function desk() {
  return createOmega({ providers: [aliasProvider(live.provider!, "openai:gpt-4o-mini")], agents: [triage, billing, security] });
}

test("a billing question is handed to billing", { skip: live.skip }, async () => {
  const result = await desk().run("triage", "I was charged twice for May.", { maxHandoffs: 1 });
  liveLog(`model: ${live.label}`);
  liveLog(`${result.agentId}: ${liveText(result.content)}`);
  assert.equal(result.agentId, "billing");
});

test("a takeover is held for approval, then security runs", { skip: live.skip }, async () => {
  const app = desk();
  const first: RunOutput = await app.run("triage", "Someone took over my account and changed the password.", { maxHandoffs: 1 });
  const blocked = first.metadata?.handoffBlocked as BlockedHandoff | undefined;
  liveLog(`blocked: ${blocked?.toAgentId} (${blocked?.reason})`);
  assert.equal(blocked?.toAgentId, "security");
  const second = await app.run("security", `Continue this task. Approved handoff: ${first.handoff?.reason ?? "approved"}`, {
    history: first.messages.filter((message) => message.role !== "system")
  });
  liveLog(`${second.agentId}: ${liveText(second.content)}`);
  assert.equal(second.agentId, "security");
  assert.match(liveText(second.content), /lock/i);
});
