// An on-call team whose memory lives in a database. Two agents in one app share one store: triage
// recalls the tenant's runbook and hands the incident to a fixer, the fixer's restart waits for an
// approval, and a tool writes what happened back to the store. The process then restarts, and the
// next shift recalls yesterday's incident from the same file. Another tenant sees none of it.
import {
  agent,
  createOmega,
  createProviderFromModel,
  SqliteVectorMemoryStore,
  tool,
  type MemoryStore,
  type RunInput,
  type ToolApprovalHandler
} from "@omega/core";

export const restartService = tool({
  name: "restart_service",
  description: "Restart a service in one environment.",
  inputSchema: { service: "string", environment: { type: "string", enum: ["staging", "prod"] } },
  annotations: {
    risk: "high",
    approval: { mode: "always", reason: "A restart drops in-flight requests." } // (1)
  },
  execute: ({ service, environment }: { service: string; environment: string }) => ({
    service,
    environment,
    restarted: true
  })
});

export const recordIncident = tool({
  name: "record_incident",
  description: "Save what happened and what fixed it, for the next on-call shift.",
  inputSchema: { summary: "string" },
  execute: async ({ summary }: { summary: string }, context) => {
    if (context.workspaceId === undefined) throw new Error("record_incident needs a workspace.");
    await context.remember({ // (2)
      scope: "workspace",
      workspaceId: context.workspaceId, // (3)
      content: summary,
      tags: ["incident"],
      importance: 0.9
    });
    return { recorded: true };
  }
});

export const changePolicy: ToolApprovalHandler = (request) => {
  if (request.arguments.environment === "prod") {
    const reason = "Prod restarts need the on-call lead.";
    return { approved: false, reason, reviewerId: "change-policy" }; // (4)
  }
  return { approved: true, reviewerId: "change-policy" };
};

function onCallTeam(model: string) {
  const memory = { enabled: true, scopes: ["workspace" as const] }; // (1)
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions:
      "Hand a live incident to fixer with omega_handoff. Answer questions about past incidents " +
      "yourself, from memory.",
    model,
    memory,
    tools: [], // (2)
    handoffs: ["fixer"]
  });
  const fixer = agent({
    id: "fixer",
    name: "Fixer",
    instructions:
      "Fix the incident with the runbook in memory. Record what happened with record_incident, " +
      "then report in one sentence.",
    model,
    memory,
    tools: [restartService, recordIncident]
  });
  return [triage, fixer];
}

type Store = MemoryStore & { close(): Promise<void> };
type Shift = Pick<RunInput, "workspaceId" | "sessionId">;

export async function main(
  openStore: () => Promise<Store> = () => SqliteVectorMemoryStore.open("oncall-memory.db"), // (1)
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini" // (2)
) {
  const startApp = (memory: Store) =>
    createOmega({
      providers: [createProviderFromModel(model)],
      agents: onCallTeam(model),
      memory, // (3)
      approveTool: changePolicy
    });
  const page = async (app: ReturnType<typeof startApp>, input: string, shift: Shift) => {
    const result = await app.run("triage", input, { ...shift, maxHandoffs: 1 }); // (4)
    const route = (result.metadata?.handoffChain as string[] | undefined) ?? ["triage"];
    console.log(`[${shift.workspaceId} ${shift.sessionId}] ${input}`);
    console.log(`  route: ${route.join(" -> ")}, recalled ${result.memoriesRecalled?.length ?? 0}`);
    for (const call of result.toolResults) {
      console.log(`  ${call.name} ${JSON.stringify(call.content)}`);
    }
    console.log(`  answer: ${result.content}`);
    return result;
  };

  let store = await openStore();
  await store.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "Runbook, checkout-api: 502s mean stale payment-gateway connections; restart it.",
    tags: ["runbook"],
    importance: 0.8
  });
  const monday = startApp(store);
  const first = await page(monday, "checkout-api is returning 502s in staging.", {
    workspaceId: "acme",
    sessionId: "inc-101"
  });
  await store.close(); // (5)

  store = await openStore();
  const tuesday = startApp(store);
  const second = await page(tuesday, "checkout-api is returning 502s in prod.", {
    workspaceId: "acme",
    sessionId: "inc-102"
  });
  const other = await page(tuesday, "Has checkout-api had incidents before?", {
    workspaceId: "globex",
    sessionId: "q-7"
  }); // (6)
  const incidents = (await store.list("workspace")).filter((r) => r.tags.includes("incident"));
  console.log(`incidents on file: ${incidents.length}`);
  await store.close();
  return { runs: [first, second, other], incidents };
}

if (process.argv[1] === import.meta.filename) await main();
