/**
 * Cookbook 14: a default-deny tool firewall. Every tool call is checked before it runs.
 *
 * A support agent can look up orders, issue refunds and close accounts. A pre-action authorizer
 * stands in front of every call, whether or not the tool has annotations: lookups are trusted,
 * refunds are allowed only up to $50 each, anything else is denied. A second authorizer caps the
 * total refunded in one run. Both must allow a call; the first deny wins, and a denied call never
 * reaches the tool body. The model is told why, and every decision is in the trace.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_VERTEX=1 it runs on Gemini
 * through Vertex AI, capped at three model calls: a tool turn, an answer turn and one answer retry.
 *
 *     node examples/cookbook/14-default-deny-tool-firewall/index.mjs
 */
import { InMemoryTraceSink, composePreActionAuthorizers, createDefaultDenyPreActionAuthorizer, runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const ORDERS = {
  "A-1001": { customerId: "C-77", totalUsd: 20, status: "delivered" },
  "A-1002": { customerId: "C-77", totalUsd: 45, status: "delivered" },
  "A-1003": { customerId: "C-77", totalUsd: 400, status: "delivered" }
};

// 1. Three tools with no approval annotations: the firewall is the only gate in this recipe.
export function createSupportTools(actions = []) {
  return [
    tool({
      name: "lookup_order",
      description: "Look up an order by id.",
      inputSchema: { orderId: "string" },
      annotations: { readOnly: true },
      execute: ({ orderId }) => {
        actions.push(`lookup_order ${orderId}`);
        return { orderId, ...(ORDERS[orderId] ?? { status: "not found" }) };
      }
    }),
    tool({
      name: "issue_refund",
      description: "Refund an amount in USD on an order.",
      inputSchema: { orderId: "string", amountUsd: { type: "number", minimum: 0.01 } },
      execute: ({ orderId, amountUsd }) => {
        actions.push(`issue_refund ${orderId} $${amountUsd}`);
        return { orderId, refundedUsd: amountUsd };
      }
    }),
    tool({
      name: "close_account",
      description: "Close a customer's account and delete their data.",
      inputSchema: { customerId: "string" },
      execute: ({ customerId }) => {
        actions.push(`close_account ${customerId}`);
        return { customerId, closed: true };
      }
    })
  ];
}

// 2. The policy: default-deny. Trusted tools pass; `allow` is the lease for everything else, and it
//    sees the call's arguments. Returning false denies with the default reason; returning a decision
//    object denies (or allows) with your own reason.
export function supportPolicy({ refundLimitUsd = 50 } = {}) {
  return createDefaultDenyPreActionAuthorizer({
    trustedTools: ["lookup_order"],
    allow: ({ toolName, arguments: args }) => {
      if (toolName !== "issue_refund") return false;
      if (args.amountUsd <= refundLimitUsd) return true;
      return { allowed: false, reason: `Refunds over $${refundLimitUsd} need a person: $${args.amountUsd} requested.` };
    }
  });
}

// 3. A second authorizer: a refund budget for the run. It reserves each refund it allows, so the
//    total can never pass the cap, however the model splits it.
export function refundBudget({ maxUsd = 60, seen = [] } = {}) {
  let reservedUsd = 0;
  return {
    authorize({ toolName, toolCallId, arguments: args }) {
      seen.push(toolCallId);
      if (toolName !== "issue_refund") return { allowed: true };
      if (reservedUsd + args.amountUsd > maxUsd) {
        return { allowed: false, reason: `Refund budget: $${args.amountUsd} more would pass $${maxUsd} for this run ($${reservedUsd} used).` };
      }
      reservedUsd += args.amountUsd;
      return { allowed: true, leaseId: `refund-budget:${toolCallId}` };
    }
  };
}

// 4. The firewall: both must allow a call. The first deny wins, and later authorizers are not asked.
export function createFirewall({ refundLimitUsd, maxUsd, seen } = {}) {
  return composePreActionAuthorizers(supportPolicy({ refundLimitUsd }), refundBudget({ maxUsd, seen }));
}

// 5. The scripted model asks for five calls in one turn, then answers from what came back. A blocked
//    call comes back as { error: "pre-action authorization denied", reason }.
export const QUESTION =
  "Customer C-77 wants refunds on orders A-1001, A-1002 and A-1003 in full, and then wants their account closed.";

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-support",
      turns: [
        {
          content: "",
          toolCalls: [
            { id: "call_lookup", name: "lookup_order", arguments: { orderId: "A-1001" } },
            { id: "call_refund_20", name: "issue_refund", arguments: { orderId: "A-1001", amountUsd: 20 } },
            { id: "call_refund_45", name: "issue_refund", arguments: { orderId: "A-1002", amountUsd: 45 } },
            { id: "call_refund_400", name: "issue_refund", arguments: { orderId: "A-1003", amountUsd: 400 } },
            { id: "call_close", name: "close_account", arguments: { customerId: "C-77" } }
          ]
        },
        (request) => {
          const outputs = toolOutputs(request);
          const refunded = outputs.filter((item) => item.output.refundedUsd).map((item) => `${item.output.orderId} ($${item.output.refundedUsd})`);
          const blocked = outputs.filter((item) => item.output.error === "pre-action authorization denied").length;
          return { content: `Refunded ${refunded.join(", ")}. ${blocked} other actions were blocked by policy and need a person.` };
        }
      ]
    },
    maxCalls: 3
  });
}

// 6. The agent. `preActionAuthorizer` is a runtime option, so it works the same on createOmega.
export async function runSupportAgent({
  model = createModel(),
  question = QUESTION,
  firewall = createFirewall(),
  maxTurns,
  actions = [],
  trace = new InMemoryTraceSink()
} = {}) {
  const result = await runAgent(
    {
      id: "support-agent",
      name: "Support agent",
      instructions: "You resolve customer requests with the tools. Call every tool you need in one turn, then report what happened.",
      model: model.id,
      tools: createSupportTools(actions)
    },
    question,
    { providers: [model], trace, preActionAuthorizer: firewall, ...(maxTurns !== undefined ? { maxTurns } : {}) }
  );
  return { result, actions, trace };
}

/** The firewall's decisions from the trace, in call order. */
export function firewallLog(trace) {
  return trace.events.filter((event) => event.kind === "tool.preaction.authorized").map((event) => event.data);
}

if (isMain(import.meta.url)) {
  const { result, actions, trace } = await runSupportAgent(isLive() ? { maxTurns: 1 } : {});
  console.log("answer:", result.content);
  for (const decision of firewallLog(trace)) {
    console.log(`firewall ${decision.name} ${decision.callId}: ${decision.allowed ? "allowed" : `denied (${decision.reason})`}`);
  }
  console.log("ran:", actions.join("; "));
}
