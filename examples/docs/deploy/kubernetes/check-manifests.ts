/**
 * What the repository's Kubernetes manifests and Helm chart configure, read from the files, and
 * checked against the variables the reference node reads. CI starts no cluster: this is the part of
 * the Kubernetes page it can check. From the repository root:
 *   node --import tsx examples/docs/deploy/kubernetes/check-manifests.ts
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const K8S = "examples/multinode/deploy/k8s";
export const CHART = "examples/multinode/deploy/helm/omega-multinode-node";

export const read = (path: string) => readFileSync(join(REPO, path), "utf8");

/** `key: "value"` or `key: value` pairs under a manifest's `data:` block, in order. */
export function configMapData(text: string, name: string): Record<string, string> {
  const start = text.indexOf(`name: ${name}\n`);
  const block = text.slice(text.indexOf("data:", start)).split("\n---")[0]!;
  const data: Record<string, string> = {};
  for (const match of block.matchAll(/^ {2}([A-Z_]+): "?([^"\n]*)"?$/gm)) data[match[1]!] = match[2]!;
  return data;
}

/** The environment variables the reference node reads. */
export function nodeReads(): string[] {
  const source = read("examples/multinode/node.mjs");
  return [...new Set([...source.matchAll(/process\.env\["([A-Z_]+)"\]/g)].map((match) => match[1]!))].sort();
}

/** Top-level and nested `key: value` scalars of a values file, as dotted paths. */
export function helmValues(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  const parents: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^( *)([A-Za-z][A-Za-z0-9]*):(?: (.*))?$/.exec(line);
    if (match === null) continue;
    const depth = match[1]!.length / 2;
    parents.length = depth;
    const value = (match[3] ?? "").replace(/\s+#.*$/, "").trim();
    if (value === "") parents[depth] = match[2]!;
    else values[[...parents.slice(0, depth), match[2]!].join(".")] = value;
  }
  return values;
}

/** The variable `omega serve` reads its Postgres run store URL from, as the deploy code names it. */
export function serveRunStoreVariable(): string {
  const source = read("packages/agent-server/src/deploy/local-run-store.ts");
  return /export const RUN_STORE_URL_ENV = "([A-Z_]+)";/.exec(source)![1]!;
}

/** `helm template` of the chart with `--set` values: the exit status and what helm printed. */
export function renderChart(values: Readonly<Record<string, string>> = {}): { status: number | null; stdout: string; stderr: string } {
  const sets = Object.entries(values).flatMap(([key, value]) => ["--set", `${key}=${value}`]);
  const result = spawnSync("helm", ["template", "check", join(REPO, CHART), ...sets], { encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Whether `helm` runs here; the render checks need it. */
export function helmAvailable(): boolean {
  const result = spawnSync("helm", ["version", "--short"], { encoding: "utf8" });
  return result.error === undefined && result.status === 0;
}

/** The `node` container of the rendered Deployment, as text: from `- name: node` under `containers:` to its last line. */
export function renderedNodeContainer(rendered: string): string {
  const match = /^( +)containers:\n\1  - name: node\n((?:\1    .*\n|\n)*)/m.exec(rendered);
  return match === null ? "" : match[0];
}

/** The node container's env entry for one variable in rendered chart output, as text, or undefined. */
export function renderedEnv(rendered: string, name: string): string | undefined {
  return new RegExp(`^( +)- name: ${name}\\n((?:\\1  .*\\n)*)`, "m").exec(renderedNodeContainer(rendered))?.[0];
}

export async function main() {
  const deployment = read(`${K8S}/30-node-deployment.yaml`);
  const settings = configMapData(deployment, "omega-node-config");
  const secret = configMapData(read(`${K8S}/10-postgres.yaml`).replace("stringData:", "data:"), "omega-lease-postgres");
  const replicas = /kind: Deployment[\s\S]*?replicas: (\d+)/.exec(deployment)![1];
  const image = /- name: node\n[\s\S]*?image: (\S+)/.exec(deployment)![1];
  const identity = /name: OMEGA_NODE_ID\n\s+valueFrom:\n\s+fieldRef:\n\s+fieldPath: (\S+)/.exec(deployment)![1];
  const set = [...Object.keys(settings), ...Object.keys(secret).filter((key) => key.startsWith("OMEGA_")), "OMEGA_NODE_ID"];
  const unread = set.filter((name) => !nodeReads().includes(name));
  const values = helmValues(read(`${CHART}/values.yaml`));

  const lines = [
    `Deployment omega-node: ${replicas} replicas of ${image}`,
    `  OMEGA_NODE_ID from the pod's ${identity}`,
    `  ConfigMap omega-node-config: ${Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(" ")}`,
    `  Secret omega-lease-postgres: ${Object.keys(secret).join(" ")}`,
    `  readiness and liveness probes: ${(deployment.match(/path: \/healthz/g) ?? []).length} on /healthz; ` +
      `node state: ${/emptyDir: \{\}/.test(deployment) ? "an emptyDir per pod" : "a volume"}`,
    `variables the node does not read: ${unread.length === 0 ? "none" : unread.join(" ")}`,
    `Helm defaults: replicaCount ${values.replicaCount}, lease.ttlMs ${values["lease.ttlMs"]}, ` +
      `lease.renewIntervalMs ${values["lease.renewIntervalMs"]}, lease.postgres.enabled ${values["lease.postgres.enabled"]}`,
    `Helm run store: runStore.urlSecretRef.name ${values["runStore.urlSecretRef.name"]}, ` +
      `runStore.urlSecretRef.key ${values["runStore.urlSecretRef.key"]}, read by omega serve as ${serveRunStoreVariable()}`
  ];
  for (const line of lines) console.log(line);
  return { settings, secret, replicas, image, identity, unread, values, lines };
}

if (process.argv[1] === import.meta.filename) await main();
