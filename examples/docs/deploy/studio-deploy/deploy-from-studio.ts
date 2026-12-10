// Studio's Deploy action over its real authenticated HTTP API. `omega dev` wires the deployer to local Docker or
// to an operator's control plane; here a synthetic deployer stands in, so nothing is built and no network is used.
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { startStudioServer, type StudioServerOptions } from "@omega/studio";

type Snapshot = { attemptId?: string; attempt: number; state: string; logs: string[]; url: string | null };
const TOKEN = "docs-studio-deploy-session-token-0000000000";
const ACCESS = "docs-synthetic-deployment-access-token";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "input-final", source: "input", target: "final" }]
};
const project: NonNullable<StudioServerOptions["project"]> = {
  name: "whole-project", root: "/docs-fixture/whole-project", source: "manifest", secretValues: [],
  entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./entry.js", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow } } }]
};

export async function main(resultUrl = "https://agent.example/proxy/app") {
  const deployerArguments: number[] = [];
  const server = await startStudioServer({
    project, token: TOKEN, store: new InMemoryWorkflowRunStore(),
    // The deployer gets only a progress callback: no entry, path or command comes from the browser.
    deploy: async (...args) => {
      deployerArguments.push(args.length);
      const [emit] = args;
      emit({ phase: "building" });
      emit({ phase: "health" });
      emit({ accessToken: ACCESS });
      emit({ url: resultUrl });
      return 0;
    }
  });
  const api = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
    fetch(`${server.url}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init.headers } });
  try {
    const started = await api("/studio/v1/deploy", { method: "POST", body: "{}" });
    const accepted = { status: started.status, body: await started.json() as Snapshot };
    let finished: Snapshot | undefined;
    for (let tries = 0; tries < 200 && finished === undefined; tries++) {
      const current = await (await api("/studio/v1/deploy")).json() as Snapshot;
      if (current.state !== "running") finished = current;
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (finished === undefined) throw new Error("the deployment did not finish");
    const identity = encodeURIComponent(finished.attemptId ?? "");
    const reveal = await api(`/studio/v1/deploy/token?attempt=${finished.attempt}&attemptId=${identity}`, { headers: { origin: server.url } });
    const withoutIdentity = await api(`/studio/v1/deploy/token?attempt=${finished.attempt}`);
    return {
      deployerArguments,
      accepted,
      finished,
      snapshotShowsToken: JSON.stringify(finished).includes(ACCESS),
      reveal: { status: reveal.status, body: await reveal.json() as { token?: string },
        cacheControl: reveal.headers.get("cache-control"), pragma: reveal.headers.get("pragma") },
      withoutIdentityStatus: withoutIdentity.status,
      access: ACCESS
    };
  } finally {
    await server.close();
  }
}
