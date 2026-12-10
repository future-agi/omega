// Routes that need approval: what approveHandoff is asked, what an approval and a refusal do, and that
// a run without a handler, or a handler that returns no decision, still refuses the route.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HandoffApprovalHandler, HandoffApprovalRequest } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./approve-a-handoff-output.ts";
import { main } from "./approve-a-handoff.ts";

test("the handler is asked once, with the route and the source agent's reason", async () => {
  const asked: HandoffApprovalRequest[] = [];
  const { result } = await withReplay({ exchanges: RECORDED }, () =>
    main((request) => {
      asked.push(request);
      return { approved: true };
    })
  );
  assert.equal(result.agentId, "security");
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.fromAgentId, "triage");
  assert.equal(asked[0]!.toAgentId, "security");
  assert.equal(asked[0]!.reason, "possible account takeover");
  assert.deepEqual(asked[0]!.policy, { toAgentId: "security", requireApproval: true, purpose: "account takeover" });
});

test("a refusal leaves the handoff on the result; security never runs", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED.slice(0, 1) }, () =>
    main(() => ({ approved: false }))
  );
  assert.equal(requests.length, 1, "one model call: triage only");
  assert.equal(result.handoff?.toAgentId, "security");
  assert.deepEqual(result.metadata?.handoffBlocked, {
    toAgentId: "security",
    reason: "Handoff from triage to security was not approved."
  });
});

test("a handler that throws rejects the run", async () => {
  await assert.rejects(
    withReplay({ exchanges: RECORDED.slice(0, 1) }, () =>
      main(() => {
        throw new Error("approval service unreachable");
      })
    ),
    /approval service unreachable/
  );
});

test("a handler that returns no decision refuses the route", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED.slice(0, 1) }, () =>
    main((() => undefined) as unknown as HandoffApprovalHandler)
  );
  assert.equal(requests.length, 1, "one model call: triage only");
  assert.deepEqual(result.metadata?.handoffBlocked, {
    toAgentId: "security",
    reason: "Handoff from triage to security was not approved."
  });
});
