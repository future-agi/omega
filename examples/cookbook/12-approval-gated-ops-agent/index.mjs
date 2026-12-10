/**
 * Cookbook 12: an approval-gated ops agent. Risky tools ask before they run; safe ones don't.
 *
 * The agent can read a service's health, restart it, deploy a release and post a note to the team.
 * Each tool's annotations say what it can break. The runtime asks your approval handler before any
 * call whose annotations require it, and a denied call never reaches the tool body. With no handler
 * at all, those calls are denied (fail closed). Every request and decision lands in the trace.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_VERTEX=1 it runs on Gemini
 * through Vertex AI, capped at three model calls: a tool turn, an answer turn and one answer retry.
 *
 *     node examples/cookbook/12-approval-gated-ops-agent/index.mjs
 */
import { InMemoryTraceSink, runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const SERVICES = { checkout: { status: "degraded", errorRate: 0.12, version: "2.3.0" } };

// 1. Four tools, annotated by what they can break. `actions` records every tool body that actually
//    ran, so you can see which calls the gate stopped.
export function createOpsTools(actions = []) {
  const getServiceStatus = tool({
    name: "get_service_status",
    description: "Current health of a service: status, error rate and deployed version.",
    inputSchema: { service: "string" },
    annotations: { readOnly: true, risk: "low" },
    execute: ({ service }) => {
      actions.push(`get_service_status ${service}`);
      return { service, ...(SERVICES[service] ?? { status: "unknown" }) };
    }
  });

  const restartService = tool({
    name: "restart_service",
    description: "Restart every instance of a service. Users see a few seconds of errors.",
    inputSchema: { service: "string" },
    annotations: { risk: "medium", approval: { mode: "on-risk" } },
    execute: ({ service }) => {
      actions.push(`restart_service ${service}`);
      return { service, restarted: true };
    }
  });

  const deployRelease = tool({
    name: "deploy_release",
    description: "Deploy a release of a service to staging or prod.",
    inputSchema: { service: "string", version: "string", environment: { type: "string", enum: ["staging", "prod"] } },
    annotations: { risk: "high", destructive: true, approval: { mode: "always", reason: "Deploys change what customers run." } },
    execute: ({ service, version, environment }) => {
      actions.push(`deploy_release ${service}@${version} -> ${environment}`);
      return { service, version, environment, deployed: true };
    }
  });

  // No annotations on purpose. The approval gate only looks at annotated tools, so this one always runs.
  const postStatusNote = tool({
    name: "post_status_note",
    description: "Post a one-line status note to the #ops channel.",
    inputSchema: { text: "string" },
    execute: ({ text }) => {
      actions.push(`post_status_note "${text}"`);
      return { posted: true, text };
    }
  });

  return [getServiceStatus, restartService, deployRelease, postStatusNote];
}

// 2. The approval handler: your change policy, or a person answering a prompt. It gets one request
//    per gated call and approves (optionally with edited arguments) or denies. This one allows staging, refuses prod.
export function changePolicyApprover(asked = []) {
  return async (request) => {
    asked.push(request);
    if (request.toolName === "deploy_release" && request.arguments.environment === "prod") {
      return { approved: false, reason: "Prod is frozen until the Thursday change window.", reviewerId: "change-policy" };
    }
    return { approved: true, reason: "Allowed by the change policy.", reviewerId: "change-policy" };
  };
}

// 3. The scripted model asks for all five calls in one turn, then answers from what came back. A
//    denied call comes back as { approval: "rejected", reason }, so the answer can say why.
export const QUESTION =
  "Checkout is degraded. Check it, restart it, ship hotfix 2.3.1 to staging and prod, and post a note in #ops.";

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-ops",
      turns: [
        {
          content: "",
          toolCalls: [
            { id: "call_status", name: "get_service_status", arguments: { service: "checkout" } },
            { id: "call_restart", name: "restart_service", arguments: { service: "checkout" } },
            { id: "call_staging", name: "deploy_release", arguments: { service: "checkout", version: "2.3.1", environment: "staging" } },
            { id: "call_prod", name: "deploy_release", arguments: { service: "checkout", version: "2.3.1", environment: "prod" } },
            { id: "call_note", name: "post_status_note", arguments: { text: "checkout: restarted, 2.3.1 rolling out" } }
          ]
        },
        (request) => {
          const deploys = toolOutputs(request).filter((item) => item.name === "deploy_release");
          const shipped = deploys.filter((item) => item.output.deployed).map((item) => item.output.environment);
          const refused = deploys.find((item) => item.output.approval === "rejected");
          return {
            content:
              `Restarted checkout and shipped 2.3.1 to ${shipped.join(" and ")}.` +
              (refused ? ` The prod deploy was not approved: ${refused.output.reason}` : "")
          };
        }
      ]
    },
    maxCalls: 3
  });
}

// 4. The agent. `approveTool` is the handler; leave it out and every gated call is denied.
//    `approvalRiskThreshold` (default "high") decides which `on-risk` tools need approval.
export async function runOpsAgent({
  model = createModel(),
  question = QUESTION,
  approveTool,
  approvalRiskThreshold,
  maxTurns,
  actions = [],
  trace = new InMemoryTraceSink()
} = {}) {
  const result = await runAgent(
    {
      id: "ops-agent",
      name: "Ops agent",
      instructions:
        "You operate production services. Use the tools for every action, call all the tools you need in one turn, " +
        "and report plainly what happened, including any action that was not approved.",
      model: model.id,
      tools: createOpsTools(actions)
    },
    question,
    {
      providers: [model],
      trace,
      ...(approveTool !== undefined ? { approveTool } : {}),
      ...(approvalRiskThreshold !== undefined ? { approvalRiskThreshold } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {})
    }
  );
  return { result, actions, trace };
}

/** The approval requests and decisions a run recorded, paired by approval id. */
export function approvalLog(trace) {
  const resolved = new Map(
    trace.events.filter((event) => event.kind === "tool.approval.resolved").map((event) => [event.data.approvalId, event.data])
  );
  return trace.events
    .filter((event) => event.kind === "tool.approval.requested")
    .map((event) => ({ request: event.data, decision: resolved.get(event.data.approvalId) }));
}

if (isMain(import.meta.url)) {
  const { result, actions, trace } = await runOpsAgent({
    approveTool: changePolicyApprover(),
    ...(isLive() ? { maxTurns: 1 } : {})
  });
  console.log("answer:", result.content);
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} ->`, call.ok ? JSON.stringify(call.content) : call.error);
  }
  for (const { request, decision } of approvalLog(trace)) {
    const verdict = decision.approved ? "approved" : "denied";
    console.log(`approval ${request.toolName} ${request.callId}: ${verdict} by ${decision.reviewerId ?? "nobody"} (${decision.reason})`);
  }
  console.log("ran:", actions.join("; "));
}
