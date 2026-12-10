// Roll a deployment back from a CI job, through the deployments API of a control plane that
// speaks omega-deploy/1. The job's environment gives CONTROL_PLANE (the base URL) and
// OMEGA_CONTROL_PLANE_TOKEN (the workspace token).
import { randomUUID } from "node:crypto";

interface Revision {
  readonly revision: number;
  readonly status: string;
}

interface Deployment {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly liveRevision: number | null;
  readonly revisions: readonly Revision[];
}

export async function main(name = "support-bot"): Promise<Deployment> {
  const base = `${process.env.CONTROL_PLANE}/workspace/deployments`;
  // One key for this change: retry it with the same key, and the control plane does it once.
  const key = `ci-rollback-${randomUUID()}`;

  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${process.env.OMEGA_CONTROL_PLANE_TOKEN}`,
        accept: "application/json",
        ...(body === undefined
          ? {}
          : { "content-type": "application/json", "idempotency-key": key })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const answer = (await response.json()) as T & { readonly error?: { readonly code: string } };
    if (!response.ok) {
      throw new Error(`${method} ${path}: HTTP ${response.status} ${answer.error?.code ?? ""}`);
    }
    return answer;
  }

  const { deployments } = await call<{ deployments: Deployment[] }>("GET", "");
  const found = deployments.find((item) => item.name === name);
  if (found === undefined) throw new Error(`No deployment named ${name}.`);
  const current = await call<Deployment>("GET", `/${found.id}`);
  // The newest revision that served before the live one.
  const previous = current.revisions
    .filter((item) => item.status === "superseded")
    .sort((left, right) => right.revision - left.revision)[0];
  if (previous === undefined || current.liveRevision === null) {
    throw new Error(`${name} has nothing to roll back to.`);
  }
  // expectedRevision is the fence: the control plane refuses if another revision went live first.
  const path = `/${found.id}/revisions/${previous.revision}/rollback`;
  const after = await call<Deployment>("POST", path, { expectedRevision: current.liveRevision });
  const from = current.liveRevision;
  const to = previous.revision;
  console.log(`${name}: rolling back from revision ${from} to ${to} (${after.status})`);
  return after;
}

if (process.argv[1] === import.meta.filename) await main();
