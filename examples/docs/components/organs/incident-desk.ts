// An incident desk: two agents, tools that change the world, a runbook in memory, an approval
// policy, and organs on every run. Triage hands the page to a fixer. The fixer's database restart
// is refused by the policy, its first "fixed" is refuted by a check that reads the latency, and
// what it learned about the metrics tool in the first incident reaches it before the second.
import { InMemoryMemoryStore } from "@omega/memory";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  RuntimePressure,
  RuntimeToolSkill,
  agent,
  createOmega,
  createProviderFromModel,
  tool,
  type AdversarialVerifier,
  type MemoryStore,
  type ToolApprovalHandler
} from "@omega/core";

/** What the tools act on. In production these are your metrics API and your deploy system. */
export interface World {
  p99Ms: number;
  readonly restarted: string[];
}

export function deskTools(world: World) {
  const readMetrics = tool({
    name: "read_metrics",
    description: "Read a service's p99 latency over a window.",
    inputSchema: { service: "string", window: { type: "string", enum: ["5m", "1h"] } },
    annotations: { readOnly: true },
    execute: ({ service, window }: { service: string; window: string }) => {
      if (window === "1h") throw new Error("metrics query timed out");
      return { service, window, p99Ms: world.p99Ms };
    }
  });
  const restartService = tool({
    name: "restart_service",
    description: "Restart one service.",
    inputSchema: { service: "string" },
    annotations: { risk: "high" }, // (1)
    execute: ({ service }: { service: string }) => {
      world.restarted.push(service);
      if (service === "checkout-cache") world.p99Ms = 180;
      return { service, restarted: true };
    }
  });
  return [readMetrics, restartService];
}

export const changePolicy: ToolApprovalHandler = (request) =>
  request.arguments.service === "checkout-db"
    ? { approved: false, reason: "Database restarts need the on-call lead.", reviewerId: "policy" }
    : { approved: true, reviewerId: "policy" };

export function latencyCheck(world: World): AdversarialVerifier { // (2)
  return {
    verify: async () =>
      world.p99Ms < 300
        ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
        : {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "likely_wrong",
            accept: false,
            refutation: `checkout p99 is still ${world.p99Ms} ms.`
          }
  };
}

export function createDesk(options: {
  model: string;
  world: World;
  memory: MemoryStore;
  toolSkill: RuntimeToolSkill;
}) {
  const { model, world, memory, toolSkill } = options;
  const recall = { enabled: true, scopes: ["workspace" as const] };
  return createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Hand every page to fixer with omega_handoff.",
        model,
        memory: recall,
        tools: [],
        handoffs: ["fixer"]
      }),
      agent({
        id: "fixer",
        name: "Fixer",
        instructions: "Fix the incident with the runbook in memory. Report in one sentence.",
        model,
        memory: recall,
        tools: deskTools(world)
      })
    ],
    memory,
    maxTurns: 12,
    approveTool: changePolicy, // (1)
    toolSkill, // (2)
    pressure: new RuntimePressure(),
    adversarialVerify: { verifier: latencyCheck(world), maxRetries: 2 } // (3)
  });
}

export async function main(
  memory: MemoryStore = new InMemoryMemoryStore(),
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini"
) {
  await memory.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "Runbook, checkout: a p99 spike is usually a cold checkout-cache; restart it first.",
    tags: ["runbook"],
    importance: 0.8
  });
  const toolSkill = new RuntimeToolSkill(); // (4)
  const incidents = [];
  for (const [id, page, p99Ms] of [
    ["inc-1", "checkout p99 is 900 ms.", 900],
    ["inc-2", "checkout p99 is 850 ms again.", 850]
  ] as const) {
    const world: World = { p99Ms, restarted: [] };
    const desk = createDesk({ model, world, memory, toolSkill }); // (5)
    const result = await desk.run("triage", page, {
      workspaceId: "acme",
      sessionId: id,
      maxHandoffs: 1
    });
    const route = (result.metadata?.handoffChain as string[] | undefined) ?? ["triage"];
    const check = result.metadata?.adversarialVerification as { status: string } | undefined;
    console.log(`[${id}] ${page} route: ${route.join(" -> ")}`);
    for (const call of result.toolResults) {
      console.log(`  ${call.name} ${JSON.stringify(call.content ?? call.error)}`);
    }
    console.log(`  answer: ${result.content} (check: ${check?.status}, p99 ${world.p99Ms} ms)`);
    incidents.push({ result, world });
  }
  return incidents;
}

if (process.argv[1] === import.meta.filename) await main();
