/**
 * The multinode page's check: two reference nodes (`examples/multinode/node.mjs`) on one SQLite
 * lease store and a router (`examples/multinode/router.mjs`) in front, started as real processes
 * with the environment the page's steps set. Then one graceful stop hands a tenant over. Prints
 * lines with no times or paths in them, so CI can compare them. From the repository root:
 *   node --import tsx examples/docs/deploy/multinode/cluster.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const NODE_SCRIPT = join(REPO, "examples/multinode/node.mjs");
export const ROUTER_SCRIPT = join(REPO, "examples/multinode/router.mjs");

export interface Started {
  readonly child: ChildProcess;
  readonly ready: Record<string, unknown>;
  readonly stdout: () => string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly url: string;
}

/** Start a script with this environment only, and wait for its `<prefix> {json}` ready line. */
export function start(script: string, env: Record<string, string>, prefix: string): Promise<Started> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_NO_WARNINGS: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
      child.on("exit", (code, signal) => done({ code, signal }));
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${script} was not ready in 20 s:\n${out}${err}`));
    }, 20_000);
    child.stderr!.on("data", (chunk) => (err += chunk));
    child.stdout!.on("data", (chunk) => {
      out += chunk;
      const line = out.split("\n").find((candidate) => candidate.startsWith(`${prefix} `));
      if (line === undefined) return;
      clearTimeout(timer);
      const ready = JSON.parse(line.slice(prefix.length + 1)) as Record<string, unknown>;
      resolve({ child, ready, stdout: () => out, exited, url: `http://127.0.0.1:${String(ready.port)}` });
    });
    void exited.then(({ code, signal }) => {
      clearTimeout(timer);
      reject(new Error(`${script} exited (${code ?? signal}) before it was ready:\n${out}${err}`));
    });
  });
}

/** The environment of one node, as the page's first step sets it. */
export function nodeEnv(id: string, database: string, stateDir: string): Record<string, string> {
  return {
    OMEGA_NODE_ID: id,
    OMEGA_PORT: "0",
    OMEGA_LEASE_SQLITE: database,
    OMEGA_STATE_DIR: stateDir,
    OMEGA_LEASE_TTL_MS: "3000",
    OMEGA_LEASE_RENEW_MS: "1000"
  };
}

export interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly routedTo: string | null;
  readonly hops: string | null;
}

/** POST one unit of work for a tenant. */
export async function work(url: string, tenant: string, payload: unknown): Promise<Reply> {
  const response = await fetch(`${url}/tenants/${encodeURIComponent(tenant)}/work`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    routedTo: response.headers.get("x-omega-routed-to"),
    hops: response.headers.get("x-omega-route-hops")
  };
}

const describe = (reply: Reply) =>
  reply.status === 200
    ? `200 token ${String(reply.body.token)}`
    : `${reply.status} ${String(reply.body.error)}, owner ${String(reply.body.currentOwnerId)}`;

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-multinode-"));
  const database = join(dir, "leases.sqlite");
  const children: Started[] = [];
  const lines: string[] = [];
  const say = (line: string) => (lines.push(line), console.log(line));
  try {
    const a = await start(NODE_SCRIPT, nodeEnv("node-a", database, join(dir, "node-a")), "OMEGA_NODE_READY");
    children.push(a);
    const b = await start(NODE_SCRIPT, nodeEnv("node-b", database, join(dir, "node-b")), "OMEGA_NODE_READY");
    children.push(b);
    const router = await start(
      ROUTER_SCRIPT,
      { OMEGA_ROUTER_NODES: `node-a=${a.url},node-b=${b.url}`, OMEGA_ROUTER_PORT: "0" },
      "OMEGA_ROUTER_READY"
    );
    children.push(router);

    say(`node-a, work for acme: ${describe(await work(a.url, "acme", { step: 1 }))}`);
    say(`node-b, work for acme: ${describe(await work(b.url, "acme", { step: 2 }))}`);
    const routed = await work(router.url, "acme", { step: 3 });
    say(`router, work for acme: ${describe(routed)}, answered by ${routed.routedTo} in ${routed.hops} hop(s)`);
    const owned = (await (await fetch(`${a.url}/owned`)).json()) as { tenants: string[] };
    say(`node-a owns: ${owned.tenants.join(", ")}`);

    a.child.kill("SIGTERM");
    const exit = await a.exited;
    const stopped = a.stdout().includes("OMEGA_NODE_STOPPED");
    say(`node-a stopped with SIGTERM: exit ${exit.code}, released its leases: ${stopped}`);
    say(`node-b, work for acme: ${describe(await work(b.url, "acme", { step: 4 }))}`);
    const journal = (await (await fetch(`${b.url}/tenants/acme/journal`)).json()) as {
      entries: { ownerId: string; token: number }[];
    };
    say(`acme journal: ${journal.entries.map((entry) => `${entry.ownerId}#${entry.token}`).join(" ")}`);
    return { lines };
  } finally {
    for (const child of children) child.child.kill("SIGKILL");
    await Promise.all(children.map((child) => child.exited));
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
