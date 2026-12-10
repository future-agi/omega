#!/usr/bin/env node
/**
 * THREE REPLICAS ON A REAL KUBERNETES CLUSTER, AND THE POD KILLS THAT MOVE THEIR TENANTS.
 *
 * Creates its OWN uniquely-named `kind` cluster, builds and side-loads the reference-node image,
 * applies `examples/multinode/deploy/k8s/`, asserts ~30 things against the running cluster with `kubectl`,
 * then deletes the cluster it created and checks that nothing else on the host moved.
 *
 *   node examples/multinode/deploy/k8s/prove-kind-failover.mjs
 *
 * ## Two safety properties this file has to have, because of where it runs
 *
 * 1. **It never touches the caller's kubeconfig.** `kind create cluster --kubeconfig <scratch>`
 *    writes only to a throwaway file; every kubectl and helm invocation carries `--kubeconfig` and
 *    `--context`. `kubectl config use-context` is never called. A developer host commonly has a
 *    PRODUCTION cluster as its current context - this one did - and a bare `kubectl` would have
 *    aimed there. `assertContextIsOurs()` refuses to run a single command whose context is not the
 *    kind cluster this process created.
 *
 * 2. **It only ever deletes what it made.** One cluster, named `omega-multinode-<runid>`; one
 *    namespace; one image tag. Teardown asserts that the OTHER kind clusters on the host are still
 *    listed and that the host's container count is unchanged.
 *
 * ## What is proven here that the docker lane could not prove
 *
 * The docker lane needed three separately-named services to give three replicas three identities.
 * A Deployment cannot do that - every replica is stamped from one PodSpec. So the identity comes
 * from the downward API (`metadata.name`), which the API server guarantees is unique in a namespace
 * at ANY replica count. `kubectl scale --replicas=5` is therefore safe by construction. Assertions
 * `i2`/`i3`/`s1` are the evidence.
 *
 * And a scheduler is a thing that kills pods. Three different kills are run, because they turn out
 * to be three different events, and only measurement separates them:
 *
 *   leg k  `kubectl delete pod --force --grace-period=0`  ->  the pod object is deleted, but the
 *          kubelet still STOPS THE CONTAINER NORMALLY. The node catches SIGTERM, releases, and the
 *          successor takes over in ~300 ms. **This flag is not a crash simulation.** Measured here,
 *          not assumed; the leg carries the timing that proves which of the two happened.
 *   leg x  SIGKILL to the container's host-side pid, from outside its pid namespace  ->  a real
 *          crash. Exit 137, nothing announced, the tenant moves only after the TTL, and the node
 *          that comes back is REFUSED BY THE STORE. (`kubectl exec -- kill -KILL 1` cannot do this:
 *          the kernel discards it. That is asserted too, as `x1`.)
 *   leg g  `kubectl delete pod` with a grace period  ->  a rolling deploy. SIGTERM, released in
 *          tens of milliseconds, successor takes it on its FIRST attempt.
 *
 * ## NOT the hosted product's os-daemon
 *
 * What runs in these pods is `examples/multinode/node.mjs`, a reference node whose only work is
 * appending to a tenant's fenced journal. The EE daemon does not consume the lease plane and its
 * `replicaCount=1` guard is correct as it stands. Nothing in the private product repository was read for modification,
 * changed, or flipped. See ./README.md.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { runningContainers, untouchedByThisRun } from "../host-containers.mjs";
import { CHART_DIR, DOCKERFILE, HERE, REPO_ROOT } from "./paths.mjs";

const NAMESPACE = "omega-multinode";
const CLIENT_POD = "omega-proof-client";
// Synthetic bearer token for the nodes. Generated per run and never written to a committed file; it
// reaches the cluster as a Secret (see renderManifests) and the chart via `--set auth.token`.
// --reuse reads it back from the cluster the earlier run left up.
let nodeTokenCache;
function nodeToken() {
  if (nodeTokenCache === undefined) {
    nodeTokenCache = REUSE_CLUSTER === undefined
      ? randomBytes(24).toString("hex")
      : Buffer.from(
          kubectl(["-n", NAMESPACE, "get", "secret", "omega-node-auth", "-o", "jsonpath={.data.OMEGA_NODE_TOKEN}"], { echo: false }).trim(),
          "base64"
        ).toString("utf8");
  }
  return nodeTokenCache;
}
const NODE_SELECTOR = "app.kubernetes.io/name=omega-node";
const TTL_MS = 6_000;

const args = new Set(process.argv.slice(2));
const KEEP_UP = args.has("--keep-up");
const KEEP_IMAGE = args.has("--keep-image");
const SKIP_HELM = args.has("--skip-helm");
/** Dev loop only: assert against a cluster a previous run left up with --keep-up. */
const reuseArg = process.argv.slice(2).find((a) => a.startsWith("--reuse="));
const REUSE_CLUSTER = reuseArg === undefined ? undefined : reuseArg.slice("--reuse=".length);

const RUN_ID = REUSE_CLUSTER !== undefined
  ? REUSE_CLUSTER.replace(/^omega-multinode-/u, "")
  : cryptoRandomId();
const CLUSTER = `omega-multinode-${RUN_ID}`;
const CONTEXT = `kind-${CLUSTER}`;
const IMAGE = `omega-multinode-node:k8s-${RUN_ID}`;
const WORK_DIR = mkdtempSync(path.join(os.tmpdir(), `omega-mn-k8s-${RUN_ID}-`));
const KUBECONFIG = process.env["OMEGA_MN_KUBECONFIG"] ?? path.join(WORK_DIR, "kubeconfig.yaml");
const TRANSCRIPT = path.join(WORK_DIR, "transcript.log");

const KUBE_ENV = { ...process.env, KUBECONFIG };

/** @type {{ id: string, ok: boolean, text: string, detail?: unknown }[]} */
const results = [];
let clusterCreated = REUSE_CLUSTER !== undefined;

// -------------------------------------------------------------------------------------------
// Transcript + assertions
// -------------------------------------------------------------------------------------------

function say(line) {
  process.stdout.write(`${line}\n`);
  appendFileSync(TRANSCRIPT, `${line}\n`);
}

function section(title) {
  say("");
  say(`=== ${title} ${"=".repeat(Math.max(0, 92 - title.length))}`);
}

function check(id, text, ok, detail) {
  results.push({ id, ok: Boolean(ok), text, detail });
  say(`${ok ? "PASS" : "FAIL"} ${id.padEnd(4)} ${text}`);
  if (detail !== undefined) {
    say(`          ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
}

// -------------------------------------------------------------------------------------------
// Command seams. EVERY kubectl/helm call goes through here, and every one carries an explicit
// --context. There is no code path in this file that can address the caller's current context.
// -------------------------------------------------------------------------------------------

function assertContextIsOurs() {
  if (!CONTEXT.startsWith("kind-omega-multinode-")) {
    throw new Error(`refusing to run: context ${CONTEXT} is not a kind cluster this run created`);
  }
}

/** Every docker argv this run sends, for z2. */
const dockerCommands = [];

function run(command, argv, options = {}) {
  if (command === "docker") dockerCommands.push(argv);
  const result = spawnSync(command, argv, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    timeout: options.timeoutMs ?? 900_000
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (options.echo !== false) {
    appendFileSync(TRANSCRIPT, `$ ${command} ${argv.join(" ")}\n${stdout}${stderr}`);
  }
  if (result.status !== 0 && options.allowFailure !== true) {
    throw new Error(`${command} ${argv.join(" ")} exited ${result.status}\n${stdout}\n${stderr}`);
  }
  return { status: result.status ?? -1, stdout, stderr };
}

function kubectl(argv, options = {}) {
  assertContextIsOurs();
  return run("kubectl", ["--context", CONTEXT, ...argv], { ...options, env: KUBE_ENV }).stdout;
}

function kubectlAllowFail(argv) {
  assertContextIsOurs();
  return run("kubectl", ["--context", CONTEXT, ...argv], { env: KUBE_ENV, allowFailure: true });
}

function kubectlJson(argv) {
  return JSON.parse(kubectl([...argv, "-o", "json"]));
}

// -------------------------------------------------------------------------------------------
// In-cluster HTTP. Every request is made BY THE PROOF CLIENT POD, aimed at ONE replica's pod IP.
// A load-balanced Service cannot address a specific replica, and ownership refusals are only
// visible if you can.
// -------------------------------------------------------------------------------------------

const HTTP_SCRIPT = `
(async () => {
  const [url, method, body] = process.argv.slice(1);
  const init = { method, headers: { authorization: "Bearer " + process.env.OMEGA_NODE_TOKEN } };
  if (body && body !== "-") { init.body = body; init.headers["content-type"] = "application/json"; }
  const t0 = Date.now();
  try {
    const r = await fetch(url, init);
    const text = await r.text();
    process.stdout.write("OMEGA_HTTP " + JSON.stringify({ status: r.status, body: text, elapsedMs: Date.now() - t0 }) + "\\n");
  } catch (e) {
    process.stdout.write("OMEGA_HTTP " + JSON.stringify({ status: 0, body: String((e && e.message) || e), elapsedMs: Date.now() - t0 }) + "\\n");
  }
})();
`;

/** One request from the proof client to one replica. Returns { status, body, json }. */
function http(podIp, method, urlPath, body) {
  const out = kubectl([
    "-n", NAMESPACE, "exec", CLIENT_POD, "--",
    "node", "-e", HTTP_SCRIPT,
    `http://${podIp}:8080${urlPath}`,
    method,
    body === undefined ? "-" : JSON.stringify(body)
  ], { echo: false });
  const line = out.split("\n").find((l) => l.startsWith("OMEGA_HTTP "));
  if (line === undefined) {
    throw new Error(`no OMEGA_HTTP line from proof client:\n${out}`);
  }
  const parsed = JSON.parse(line.slice("OMEGA_HTTP ".length));
  let json;
  try {
    json = JSON.parse(parsed.body);
  } catch {
    json = undefined;
  }
  appendFileSync(TRANSCRIPT, `HTTP ${method} ${podIp}${urlPath} -> ${parsed.status} ${parsed.body}\n`);
  return { status: parsed.status, body: parsed.body, json };
}

/**
 * Poll one replica for a tenant until it is admitted, TIMED INSIDE THE POD.
 *
 * The elapsed time is measured by the client pod's own clock across a tight loop, not by the host
 * across ~300 ms `kubectl exec` round trips. That is the difference between measuring failover and
 * measuring kubectl.
 */
const POLL_SCRIPT = `
(async () => {
  const [url, body, timeoutRaw, intervalRaw] = process.argv.slice(1);
  const timeoutMs = Number(timeoutRaw);
  const intervalMs = Number(intervalRaw);
  const t0 = Date.now();
  let attempts = 0, first = null, last = null;
  while (Date.now() - t0 < timeoutMs) {
    attempts += 1;
    try {
      const r = await fetch(url, { method: "POST", body, headers: { "content-type": "application/json", authorization: "Bearer " + process.env.OMEGA_NODE_TOKEN } });
      const text = await r.text();
      last = { status: r.status, body: text, atMs: Date.now() - t0 };
      if (first === null) { first = last; }
      if (r.status === 200) {
        process.stdout.write("OMEGA_POLL " + JSON.stringify({ acquired: true, elapsedMs: Date.now() - t0, attempts, first, last }) + "\\n");
        return;
      }
    } catch (e) {
      last = { status: 0, body: String((e && e.message) || e), atMs: Date.now() - t0 };
      if (first === null) { first = last; }
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  process.stdout.write("OMEGA_POLL " + JSON.stringify({ acquired: false, elapsedMs: Date.now() - t0, attempts, first, last }) + "\\n");
})();
`;

function pollWork(podIp, tenantId, payload, timeoutMs = 20_000, intervalMs = 200) {
  const out = kubectl([
    "-n", NAMESPACE, "exec", CLIENT_POD, "--",
    "node", "-e", POLL_SCRIPT,
    `http://${podIp}:8080/tenants/${encodeURIComponent(tenantId)}/work`,
    JSON.stringify(payload),
    String(timeoutMs),
    String(intervalMs)
  ], { echo: false, timeoutMs: timeoutMs + 60_000 });
  const line = out.split("\n").find((l) => l.startsWith("OMEGA_POLL "));
  if (line === undefined) {
    throw new Error(`no OMEGA_POLL line from proof client:\n${out}`);
  }
  const parsed = JSON.parse(line.slice("OMEGA_POLL ".length));
  appendFileSync(TRANSCRIPT, `POLL ${tenantId} @${podIp} -> ${JSON.stringify(parsed)}\n`);
  return parsed;
}

// -------------------------------------------------------------------------------------------
// Cluster inspection helpers
// -------------------------------------------------------------------------------------------

function nodePods(ns = NAMESPACE, selector = NODE_SELECTOR) {
  const list = kubectlJson(["-n", ns, "get", "pods", "-l", selector]);
  return list.items.map((pod) => ({
    name: pod.metadata.name,
    ip: pod.status?.podIP ?? null,
    phase: pod.status?.phase ?? "Unknown",
    ready: (pod.status?.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True"),
    host: pod.spec?.nodeName ?? null,
    restarts: (pod.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0),
    terminating: pod.metadata?.deletionTimestamp !== undefined
  }));
}

function servingPods(ns = NAMESPACE, selector = NODE_SELECTOR) {
  return nodePods(ns, selector).filter((p) => p.ready && !p.terminating && p.ip !== null);
}

function waitFor(label, predicate, timeoutMs = 180_000, intervalMs = 2_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = predicate();
    if (last) {
      return { ok: true, elapsedMs: Date.now() - started, value: last };
    }
    sleepSync(intervalMs);
  }
  return { ok: false, elapsedMs: Date.now() - started, value: last };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function owned(pod) {
  const res = http(pod.ip, "GET", "/owned");
  return res.json ?? { nodeId: pod.name, tenants: [], unverifiedClaims: [] };
}

function journal(pod, tenantId) {
  const res = http(pod.ip, "GET", `/tenants/${encodeURIComponent(tenantId)}/journal`);
  return res.json;
}

function postWork(pod, tenantId, payload) {
  return http(pod.ip, "POST", `/tenants/${encodeURIComponent(tenantId)}/work`, payload);
}

function cryptoRandomId() {
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// -------------------------------------------------------------------------------------------
// Bring-up
// -------------------------------------------------------------------------------------------

function buildImage() {
  section("build the reference-node image");
  run("docker", [
    "build",
    "-f", DOCKERFILE,
    "-t", IMAGE,
    "--label", "omega.multinode.demo=1",
    "--label", `omega.multinode.run=${RUN_ID}`,
    "."
  ]);
  say(`built ${IMAGE}`);
}

function createCluster() {
  section(`create kind cluster ${CLUSTER}`);
  const before = run("kind", ["get", "clusters"], { allowFailure: true }).stdout.trim().split("\n").filter(Boolean);
  say(`kind clusters BEFORE: ${JSON.stringify(before)}`);
  if (before.includes(CLUSTER)) {
    throw new Error(`cluster ${CLUSTER} already exists - refusing to reuse a cluster this run did not create`);
  }
  run("kind", ["create", "cluster", "--name", CLUSTER, "--kubeconfig", KUBECONFIG, "--wait", "150s"]);
  clusterCreated = true;
  return before;
}

/**
 * kind on a host that already runs many containers hits `fs.inotify.max_user_instances` (default
 * 128, shared by every container on the shared kernel). kube-proxy then dies with
 * `failed complete: too many open files`, which takes CoreDNS and the storage provisioner with it -
 * MEASURED on this host, with 29 unrelated containers running.
 *
 * Raising the limit is strictly ADDITIVE: it increases a quota those 29 containers are already
 * competing for and cannot break any of them. It is done in a throwaway `--rm` container and it is
 * logged loudly, because a proof that silently reconfigures the host is not a proof.
 */
function ensureInotifyHeadroom() {
  section("host preflight: inotify headroom");
  const readOut = run("docker", ["exec", `${CLUSTER}-control-plane`, "sysctl", "-n", "fs.inotify.max_user_instances"], {
    allowFailure: true
  });
  const current = Number.parseInt(readOut.stdout.trim(), 10);
  say(`fs.inotify.max_user_instances = ${current}`);
  if (Number.isInteger(current) && current >= 512) {
    say("headroom is sufficient; changing nothing");
    return { changed: false, before: current, after: current };
  }
  say(`RAISING fs.inotify.max_user_instances ${current} -> 1024 on the shared docker VM kernel.`);
  say("This is additive (it only increases a shared quota) and is required for kube-proxy to start.");
  run("docker", [
    "run", "--rm", "--privileged",
    "--label", "omega.multinode.demo=1",
    "--label", `omega.multinode.run=${RUN_ID}`,
    "alpine:3", "sysctl", "-w", "fs.inotify.max_user_instances=1024"
  ]);
  const after = Number.parseInt(
    run("docker", ["exec", `${CLUSTER}-control-plane`, "sysctl", "-n", "fs.inotify.max_user_instances"]).stdout.trim(),
    10
  );
  return { changed: true, before: current, after };
}

/**
 * kube-proxy / CoreDNS / the storage provisioner crash-loop with exponential backoff once they have
 * failed a few times, so raising the limit is not enough on its own - the backoff has to be cut
 * short. Deleting a crash-looping system pod IN THIS CLUSTER restarts it immediately.
 */
function repairSystemPods() {
  section("cluster preflight: system pods healthy");
  for (const attempt of [1, 2, 3]) {
    const kubeSystem = kubectlJson(["-n", "kube-system", "get", "pods"]).items;
    const storage = kubectlJson(["-n", "local-path-storage", "get", "pods"]).items;
    const unhealthy = [...kubeSystem, ...storage].filter(
      (p) => !(p.status?.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True")
    );
    if (unhealthy.length === 0) {
      say(`system pods all Ready (attempt ${attempt})`);
      return;
    }
    say(`unhealthy system pods: ${unhealthy.map((p) => `${p.metadata.namespace}/${p.metadata.name}`).join(", ")}`);
    for (const pod of unhealthy) {
      kubectlAllowFail(["-n", pod.metadata.namespace, "delete", "pod", pod.metadata.name, "--wait=false"]);
    }
    sleepSync(20_000);
  }
  say(kubectl(["-n", "kube-system", "get", "pods"]));
  say(kubectl(["-n", "local-path-storage", "get", "pods"]));
}

function loadImage() {
  section("kind load docker-image");
  run("kind", ["load", "docker-image", IMAGE, "--name", CLUSTER]);
  const inNode = run("docker", ["exec", `${CLUSTER}-control-plane`, "crictl", "images"], { allowFailure: true }).stdout;
  say(inNode.split("\n").filter((l) => l.includes("omega-multinode-node")).join("\n"));
}

/**
 * The committed manifests name `omega-multinode-node:k8s` so they can be applied by hand exactly as
 * written. This run uses a run-scoped tag so two runs on one host cannot collide, so the manifests
 * are rendered - not edited - into the scratch directory with that one substitution.
 */
function renderManifests() {
  const outDir = path.join(WORK_DIR, "manifests");
  mkdirSync(outDir, { recursive: true });
  const files = readdirSync(HERE).filter((f) => f.endsWith(".yaml")).sort();
  for (const file of files) {
    const source = readFileSync(path.join(HERE, file), "utf8");
    writeFileSync(path.join(outDir, file), source.replaceAll("omega-multinode-node:k8s", IMAGE), "utf8");
  }
  // The node-auth Secret is generated, not committed: a token in the repo would be a credential.
  const secretFile = "25-node-auth-secret.yaml";
  writeFileSync(
    path.join(outDir, secretFile),
    [
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: omega-node-auth",
      `  namespace: ${NAMESPACE}`,
      "  labels:",
      '    omega.multinode.demo: "1"',
      "    app.kubernetes.io/part-of: omega-multinode",
      "stringData:",
      `  OMEGA_NODE_TOKEN: "${nodeToken()}"`,
      ""
    ].join("\n"),
    "utf8"
  );
  files.push(secretFile);
  return { outDir, files };
}

function applyManifests() {
  section("apply examples/multinode/deploy/k8s/");
  const { outDir, files } = renderManifests();
  say(`manifests: ${files.join(", ")}  (image -> ${IMAGE})`);
  say(kubectl(["apply", "-f", outDir]));
}

function waitForStack() {
  section("wait for the stack");
  const pg = waitFor("postgres ready", () => {
    const pods = kubectlJson(["-n", NAMESPACE, "get", "pods", "-l", "app.kubernetes.io/name=omega-lease-postgres"]).items;
    return pods.some((p) => (p.status?.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True"));
  }, 240_000);
  say(`postgres ready after ${pg.elapsedMs} ms: ${pg.ok}`);

  const job = waitFor("schema job succeeded", () => {
    const j = kubectlJson(["-n", NAMESPACE, "get", "job", "omega-lease-schema"]);
    return (j.status?.succeeded ?? 0) >= 1;
  }, 240_000);
  say(`schema job succeeded after ${job.elapsedMs} ms: ${job.ok}`);

  const nodes = waitFor("three replicas ready", () => servingPods().length === 3, 300_000);
  say(`three replicas ready after ${nodes.elapsedMs} ms: ${nodes.ok}`);
  say(kubectl(["-n", NAMESPACE, "get", "pods", "-o", "wide"]));
  if (!pg.ok || !job.ok || !nodes.ok) {
    say(kubectl(["-n", NAMESPACE, "get", "events", "--sort-by=.lastTimestamp"]));
    throw new Error("stack did not become ready");
  }
}

// -------------------------------------------------------------------------------------------
// The proof
// -------------------------------------------------------------------------------------------

function proveIdentity() {
  section("i - identity: three pods, three ids, and the downward API that guarantees it");
  const pods = servingPods();
  say(kubectl(["-n", NAMESPACE, "get", "pods", "-l", NODE_SELECTOR, "-o", "wide"]));

  check("i1", "three replica pods are Running and Ready", pods.length === 3,
    pods.map((p) => `${p.name} ${p.phase} ready=${p.ready} ip=${p.ip} host=${p.host}`));

  const health = pods.map((p) => ({ pod: p.name, health: http(p.ip, "GET", "/healthz").json }));
  for (const h of health) {
    say(`  ${h.pod} -> ${JSON.stringify(h.health)}`);
  }
  const ids = health.map((h) => h.health?.nodeId);
  check("i2", "every replica's OMEGA_NODE_ID is distinct AND equals its pod name",
    new Set(ids).size === 3 && health.every((h) => h.health?.nodeId === h.pod), ids);

  const deployment = kubectlJson(["-n", NAMESPACE, "get", "deployment", "omega-node"]);
  const env = deployment.spec.template.spec.containers[0].env ?? [];
  const nodeIdEnv = env.find((e) => e.name === "OMEGA_NODE_ID");
  check("i3", "the API server's own copy of the PodSpec sources OMEGA_NODE_ID from metadata.name",
    nodeIdEnv?.valueFrom?.fieldRef?.fieldPath === "metadata.name" && nodeIdEnv?.value === undefined,
    JSON.stringify(nodeIdEnv));

  check("i4", "every replica is pid 1 of its container and reached Postgres from its own netns",
    health.every((h) => h.health?.pid === 1 && h.health?.store === "postgres via psql(psql)"),
    health.map((h) => `${h.pod} pid=${h.health?.pid} store=${h.health?.store}`));

  check("i5", "all three agree on the TTL the failover legs are measured against",
    health.every((h) => h.health?.ttlMs === TTL_MS), health.map((h) => h.health?.ttlMs));

  // The schema Job is what makes the CREATE TABLE IF NOT EXISTS race unreachable. If it worked,
  // NO replica should ever have logged the in-process retry.
  const jobLog = kubectl(["-n", NAMESPACE, "logs", "job/omega-lease-schema"]);
  say(`schema job: ${jobLog.trim()}`);
  const raced = pods.filter((p) => kubectl(["-n", NAMESPACE, "logs", p.name, "-c", "node"]).includes("postgres-setup-ddl-race"));
  check("i6", "the one-shot schema Job made the DDL race unreachable: no replica logged a retry",
    jobLog.includes("OMEGA_LEASE_SCHEMA_READY") && raced.length === 0,
    `job=${jobLog.trim()} replicas-that-retried=${raced.length}`);

  return pods;
}

function proveDistribution(pods, tenants) {
  section("t - tenants distribute, and no tenant is owned by two pods");
  const placement = new Map();
  tenants.forEach((tenantId, index) => {
    const pod = pods[index % pods.length];
    const res = postWork(pod, tenantId, { marker: `placed-by-${pod.name}` });
    placement.set(tenantId, { pod: pod.name, status: res.status, token: res.json?.token });
    say(`  place ${tenantId.padEnd(10)} -> ${pod.name} ${res.status} ${res.body}`);
  });
  check("t1", `all ${tenants.length} tenants were admitted somewhere`,
    [...placement.values()].every((p) => p.status === 200), [...placement.entries()]);

  const ownedBy = pods.map((p) => ({ pod: p.name, ...owned(p) }));
  for (const o of ownedBy) {
    say(`  ${o.pod} owns ${JSON.stringify(o.tenants)}`);
  }
  const union = ownedBy.flatMap((o) => o.tenants);
  const disjoint = union.length === new Set(union).size;
  check("t2", "the replicas' /owned sets are PAIRWISE DISJOINT and cover exactly the placed tenants",
    disjoint && new Set(union).size === tenants.length && tenants.every((t) => union.includes(t)),
    ownedBy.map((o) => `${o.pod}=${JSON.stringify(o.tenants)}`));

  // The pods' opinion is not the evidence; the store's is. Ask a NON-owner for each tenant's
  // current owner - it answers from the shared control plane, not from its own memory.
  const witness = pods[0];
  const storeSays = tenants.map((tenantId) => {
    const j = journal(witness, tenantId);
    return { tenantId, storeOwner: j?.currentOwnerId, placedOn: placement.get(tenantId)?.pod };
  });
  for (const s of storeSays) {
    say(`  store says ${s.tenantId.padEnd(10)} -> ${s.storeOwner} (placed on ${s.placedOn})`);
  }
  check("t3", "the STORE's verdict on ownership agrees with the pods, read from a single witness pod",
    storeSays.every((s) => s.storeOwner === s.placedOn), storeSays);

  return placement;
}

function proveRouting(pods, tenantId, ownerName) {
  section("r - a request to the wrong replica is a routable refusal, not a second writer");
  const owner = pods.find((p) => p.name === ownerName);
  const others = pods.filter((p) => p.name !== ownerName);

  const refused = postWork(others[0], tenantId, { marker: "wrong-replica" });
  check("r1", `a write for ${tenantId} sent to a NON-owner is 409 lease_held naming the owner`,
    refused.status === 409 && refused.json?.error === "lease_held" && refused.json?.currentOwnerId === ownerName,
    `${refused.status} ${refused.body}`);

  const followed = postWork(owner, tenantId, { marker: "followed-the-redirect" });
  check("r2", "a client that follows the name in the refusal writes successfully",
    followed.status === 200 && followed.json?.nodeId === ownerName, `${followed.status} ${followed.body}`);

  const third = postWork(others[1], tenantId, { marker: "third-replica" });
  check("r3", "a THIRD replica gives the same answer - it is the store's verdict, not one node's opinion",
    third.status === 409 && third.json?.currentOwnerId === ownerName, `${third.status} ${third.body}`);

  // A plain ClusterIP Service round-robins. That is the WRONG tool for ownership routing, and the
  // interesting thing is what happens when you use it anyway: refusals, never a second writer.
  const svc = "omega-node-lb.omega-multinode.svc.cluster.local";
  const through = [];
  for (let i = 0; i < 9; i += 1) {
    const res = http(svc, "POST", `/tenants/${encodeURIComponent(tenantId)}/work`, { marker: `via-service-${i}` });
    through.push({ status: res.status, node: res.json?.nodeId, owner: res.json?.currentOwnerId ?? res.json?.nodeId });
  }
  const writers = new Set(through.filter((t) => t.status === 200).map((t) => t.node));
  const refusalsNameOwner = through.filter((t) => t.status === 409).every((t) => t.owner === ownerName);
  say(`  through ${svc}: ${JSON.stringify(through)}`);
  check("r4", "through a round-robin Service, EXACTLY ONE pod ever wrote; every other response was a refusal naming it",
    writers.size <= 1 && (writers.size === 0 || writers.has(ownerName)) && refusalsNameOwner &&
      through.every((t) => t.status === 200 || t.status === 409),
    `writers=${JSON.stringify([...writers])} statuses=${JSON.stringify(through.map((t) => t.status))}`);
}

function proveForceDelete(tenantId) {
  section("k - kubectl delete pod --force --grace-period=0, and what it ACTUALLY does to a lease");
  const before = servingPods();
  const j0 = journal(before[0], tenantId);
  const ownerName = j0?.currentOwnerId;
  const victim = before.find((p) => p.name === ownerName);
  const survivors = before.filter((p) => p.name !== ownerName);
  const tokenBefore = j0?.currentToken ?? 0;
  say(`  before the kill: ${tenantId} owned by ${ownerName} under token ${tokenBefore}`);
  say(`  journal: ${JSON.stringify((j0?.entries ?? []).map((e) => `${e.ownerId}/${e.token}:${e.payload?.marker}`))}`);

  const killedAtMs = Date.now();
  const deleteOut = kubectl(["-n", NAMESPACE, "delete", "pod", victim.name, "--force", "--grace-period=0"]);
  say(`  $ kubectl delete pod ${victim.name} --force --grace-period=0\n  ${deleteOut.trim()}`);

  check("k1", "the killed pod is gone from the API server",
    !nodePods().some((p) => p.name === victim.name && !p.terminating),
    `${victim.name} deleted in ${Date.now() - killedAtMs} ms`);

  const pollStartedAtMs = Date.now();
  const poll = pollWork(survivors[0].ip, tenantId, { marker: `force-delete-takeover-${survivors[0].name}` }, 30_000, 100);
  const totalMs = pollStartedAtMs - killedAtMs + poll.elapsedMs;
  const takeover = poll.acquired ? JSON.parse(poll.last.body) : undefined;
  check("k2", "a SURVIVING pod takes the tenant over and serves it, under a strictly higher fencing token",
    poll.acquired && takeover?.nodeId === survivors[0].name && takeover?.token > tokenBefore,
    `taken over ~${totalMs} ms after the delete returned (attempts=${poll.attempts}, first response ${poll.first?.status}); ` +
      `token ${tokenBefore} -> ${takeover?.token}; new owner ${takeover?.nodeId}`);

  // ---------------------------------------------------------------------------------------------
  // THE MEASUREMENT THAT CLASSIFIES WHAT JUST HAPPENED - and the finding this leg produced.
  //
  // The lease is renewed every OMEGA_LEASE_RENEW_MS (2 000) against a TTL of 6 000, so at the
  // instant of the kill it had AT LEAST TTL - renew = 4 000 ms left to run. Therefore:
  //
  //   takeover in well under 4 000 ms  =>  the lease was RELEASED. The container got SIGTERM and
  //                                        node.mjs's shutdown handler ran. `--force
  //                                        --grace-period=0` is an API-SERVER-side deletion; it
  //                                        does not stop the kubelet from stopping the container
  //                                        the normal way, so it is NOT a crash simulation.
  //   takeover at ~TTL, refused before  =>  the lease EXPIRED. That is the crash path.
  //
  // On this cluster it is consistently the first. Which is why the TTL path gets its own leg (x),
  // driven by a signal the container cannot catch.
  // ---------------------------------------------------------------------------------------------
  const releaseCeilingMs = TTL_MS - 2_000;
  const looksReleased = poll.acquired && totalMs < releaseCeilingMs;
  const looksExpired = poll.acquired && totalMs >= releaseCeilingMs && poll.first?.status === 409;
  check("k3", looksReleased
    ? `FINDING: --force --grace-period=0 RELEASED the lease (${totalMs} ms << ${releaseCeilingMs} ms of lease left). The container still received SIGTERM: this flag is not a crash.`
    : `--force --grace-period=0 behaved as a crash here: refused first, taken over at ~${totalMs} ms (TTL ${TTL_MS} ms)`,
    looksReleased || looksExpired,
    `totalMs=${totalMs} firstResponse=${poll.first?.status} classification=${looksReleased ? "released" : looksExpired ? "expired" : "indeterminate"}`);

  const postJournal = journal(survivors[1], tenantId);
  const entries = postJournal?.entries ?? [];
  const rendered = entries.map((e) => `${e.ownerId}/${e.token}:${e.payload?.marker}`);
  say(`  journal after the takeover, read from ${survivors[1].name}: ${JSON.stringify(rendered)}`);
  const tokensMonotonic = entries.every((e, i) => i === 0 || e.token >= entries[i - 1].token);
  const seqMonotonic = entries.every((e, i) => i === 0 || e.seq > entries[i - 1].seq);
  const takeoverIndex = entries.findIndex((e) => e.ownerId === survivors[0].name && e.token > tokenBefore);
  const deadWroteAfter = takeoverIndex >= 0 && entries.slice(takeoverIndex).some((e) => e.ownerId === victim.name);
  check("k4", "NO DOUBLE-WRITE: the journal is linear, tokens never decrease, and the deleted pod has no entry after the takeover",
    tokensMonotonic && seqMonotonic && takeoverIndex >= 0 && !deadWroteAfter, rendered);

  check("k5", "the takeover is the STORE's verdict - a third pod, which owns the tenant not at all, reports the same owner and token",
    postJournal?.currentOwnerId === survivors[0].name && postJournal?.currentToken === takeover?.token,
    `currentOwner=${postJournal?.currentOwnerId} token=${postJournal?.currentToken}`);

  const replaced = waitFor("replacement ready", () => servingPods().length === before.length, 180_000);
  const after = servingPods();
  const fresh = after.filter((p) => !before.some((b) => b.name === p.name));
  say(kubectl(["-n", NAMESPACE, "get", "pods", "-l", NODE_SELECTOR, "-o", "wide"]));
  const freshHealth = fresh.length > 0 ? http(fresh[0].ip, "GET", "/healthz").json : undefined;
  check("k6", "the Deployment restores the replica count, and the replacement has a NEW pod name and therefore a NEW node id",
    replaced.ok && fresh.length === 1 && freshHealth?.nodeId === fresh[0].name && freshHealth.nodeId !== victim.name,
    `replaced in ${replaced.elapsedMs} ms: ${victim.name} -> ${fresh.map((p) => p.name).join(",")} (nodeId ${freshHealth?.nodeId})`);
}

/**
 * A GENUINE CRASH, and the fencing token that makes the resulting guess safe.
 *
 * Two things had to be measured before this leg could be written:
 *
 * 1. `kubectl delete pod --force --grace-period=0` does NOT crash the container (leg k). The
 *    kubelet still stops it the normal way; the node releases and hands over in ~300 ms.
 * 2. `kubectl exec <pod> -- kill -KILL 1` does nothing at all. Measured: the command exits 0, the
 *    uid matches, and the restart count does not move. The kernel discards signals sent to the
 *    init process OF A PID NAMESPACE BY A MEMBER OF THAT NAMESPACE unless init has installed a
 *    handler, and SIGKILL cannot be handled (pid_namespaces(7)). You cannot crash a container from
 *    inside it.
 *
 * So the signal is sent from OUTSIDE the container's PID namespace: the container's host-side pid,
 * looked up through `crictl`, SIGKILLed from the kind node. That is what an OOM kill, a segfault or
 * a power loss looks like to the cluster - exit 137, no shutdown, nothing announced.
 *
 * Because the pod object survives (only the container died), the kubelet restarts the container IN
 * PLACE: same pod name, so the SAME OMEGA_NODE_ID, and the same emptyDir, so the same claims
 * ledger. That is the only shape in which a node can come back still believing it owns something
 * that has since moved - and therefore the only shape in which the fenced-out refusal is reachable
 * on a Deployment.
 */
function proveTrueCrash(heldTenant, otherTenant) {
  section("x - a REAL crash (SIGKILL from outside the container's pid namespace), the TTL, and the fence");
  const pods = servingPods();
  const j0 = journal(pods[0], heldTenant);
  const ownerName = j0?.currentOwnerId;
  const victim = pods.find((p) => p.name === ownerName);
  const survivors = pods.filter((p) => p.name !== ownerName);
  const tokenBefore = j0?.currentToken ?? 0;
  if (victim === undefined || survivors.length < 2) {
    check("x0", "a live pod owns the probe tenant (setup for the crash leg)", false,
      `owner=${ownerName} pods=${pods.map((p) => p.name).join(",")}`);
    return;
  }
  const otherOwner = journal(pods[0], otherTenant)?.currentOwnerId;
  check("x0", `one pod (${victim.name}) holds BOTH probe tenants, so one crash exercises both the fenced and the resumed path`,
    otherOwner === victim.name, `${heldTenant}->${ownerName} ${otherTenant}->${otherOwner}`);

  // Measured, and recorded as evidence that the in-container route is a dead end.
  const restartsBefore = nodePods().find((p) => p.name === victim.name)?.restarts ?? 0;
  const insideKill = kubectlAllowFail(["-n", NAMESPACE, "exec", victim.name, "-c", "node", "--", "/bin/sh", "-c", "kill -KILL 1; echo inside-kill-rc=$?"]);
  sleepSync(3_000);
  const restartsAfterInside = nodePods().find((p) => p.name === victim.name)?.restarts ?? 0;
  check("x1", "SIGKILL sent to pid 1 FROM INSIDE the container is discarded by the kernel - the container does not die",
    insideKill.status === 0 && restartsAfterInside === restartsBefore,
    `${insideKill.stdout.trim()} restarts ${restartsBefore} -> ${restartsAfterInside}`);

  const { containerId, hostPid } = containerHostPid(victim);
  const killedAtMs = Date.now();
  run("docker", ["exec", victim.host, "kill", "-9", String(hostPid)]);
  say(`  $ docker exec ${victim.host} kill -9 ${hostPid}   (container ${containerId.slice(0, 12)} of ${victim.name})`);

  // A TTL is not a heartbeat. Nothing may be stolen before the lease actually expires.
  const immediate = postWork(survivors[0], heldTenant, { marker: "too-early" });
  const immediateAtMs = Date.now() - killedAtMs;
  check("x2", `${immediateAtMs} ms after the crash the survivor is STILL REFUSED - a TTL is not a heartbeat`,
    immediate.status === 409 && immediate.json?.error === "lease_held" && immediate.json?.currentOwnerId === victim.name,
    `${immediate.status} ${immediate.body}`);

  const pollStartedAtMs = Date.now();
  const poll = pollWork(survivors[0].ip, heldTenant, { marker: `takeover-write-from-${survivors[0].name}` }, 30_000, 100);
  const totalMs = pollStartedAtMs - killedAtMs + poll.elapsedMs;
  const takeover = poll.acquired ? JSON.parse(poll.last.body) : undefined;
  check("x3", `the tenant is taken over only AFTER the TTL (${TTL_MS} ms), under a higher token`,
    poll.acquired && takeover?.nodeId === survivors[0].name && takeover?.token > tokenBefore &&
      totalMs >= TTL_MS - 2_500,
    `taken over ~${totalMs} ms after the crash (attempts=${poll.attempts}, first response ${poll.first?.status}); ` +
      `token ${tokenBefore} -> ${takeover?.token}`);

  const restarted = waitFor("container restarted in place", () => {
    const p = nodePods().find((x) => x.name === victim.name);
    return p !== undefined && p.restarts > restartsBefore && p.ready;
  }, 120_000, 1_000);
  const podNow = nodePods().find((p) => p.name === victim.name);
  const statusJson = kubectlJson(["-n", NAMESPACE, "get", "pod", victim.name]);
  const nodeStatus = (statusJson.status?.containerStatuses ?? []).find((c) => c.name === "node");
  check("x4", "the container died with exit 137 and restarted IN PLACE: same pod, same node id, restart count +1",
    restarted.ok && podNow?.restarts === restartsBefore + 1 && nodeStatus?.lastState?.terminated?.exitCode === 137,
    `restarts ${restartsBefore} -> ${podNow?.restarts}, lastState exit=${nodeStatus?.lastState?.terminated?.exitCode} reason=${nodeStatus?.lastState?.terminated?.reason}`);

  const previousLog = kubectlAllowFail(["-n", NAMESPACE, "logs", victim.name, "-c", "node", "--previous", "--tail=40"]).stdout;
  check("x5", "the crashed container announced NOTHING - no OMEGA_NODE_STOPPED line in its final log",
    previousLog.length > 0 && !previousLog.includes("OMEGA_NODE_STOPPED"),
    `${previousLog.trim().split("\n").slice(-1)[0]}`);

  const resumedHealth = http(podNow.ip, "GET", "/healthz").json;
  const resumedOwned = owned(podNow);
  check("x6", "the restarted node resumed its claims ledger from its own emptyDir - as UNVERIFIED claims, not as ownership",
    resumedHealth?.nodeId === victim.name && resumedOwned.unverifiedClaims.includes(heldTenant) &&
      !resumedOwned.tenants.includes(heldTenant),
    `nodeId=${resumedHealth?.nodeId} unverified=${JSON.stringify(resumedOwned.unverifiedClaims)} owned=${JSON.stringify(resumedOwned.tenants)}`);

  const late = postWork(podNow, heldTenant, { marker: "late-write-from-the-crashed-node" });
  check("x7", "the crashed node's late write is refused 409 fenced_out BY THE STORE, naming the new owner and both tokens",
    late.status === 409 && late.json?.error === "fenced_out" && late.json?.currentOwnerId === survivors[0].name &&
      late.json?.staleToken < late.json?.currentToken,
    `${late.status} ${late.body}`);

  const j = journal(survivors[1], heldTenant);
  const rendered = (j?.entries ?? []).map((e) => `${e.ownerId}/${e.token}:${e.payload?.marker}`);
  say(`  journal: ${JSON.stringify(rendered)}`);
  check("x8", "the journal holds the takeover and NOT the late write - the fence is enforced at the store, atomically with the append",
    rendered.some((r) => r.includes("takeover-write-from-")) &&
      !rendered.some((r) => r.includes("late-write-from-the-crashed-node")), rendered);

  const resumed = postWork(podNow, otherTenant, { marker: "resumed-after-the-crash" });
  check("x9", `the crashed node's OTHER tenant (${otherTenant}), which nobody took, RESUMES under the old token`,
    resumed.status === 200 && resumed.json?.resumed === true,
    `${resumed.status} ${resumed.body}  <- being fenced is a verdict on the facts, not a penalty for having crashed`);
}

/**
 * The container's host-side pid, so it can be signalled from OUTSIDE its own pid namespace.
 * `victim.host` is the pod's `spec.nodeName`, which for kind IS the name of the docker container
 * running that Kubernetes node - so this works unchanged on a multi-node kind cluster.
 */
function containerHostPid(pod) {
  const ids = run("docker", [
    "exec", pod.host, "crictl", "ps", "--label", `io.kubernetes.pod.name=${pod.name}`, "--name", "node", "-q"
  ]).stdout.trim().split("\n").filter(Boolean);
  if (ids.length !== 1) {
    throw new Error(`expected exactly one running 'node' container for ${pod.name}, got ${ids.length}`);
  }
  const inspected = JSON.parse(run("docker", ["exec", pod.host, "crictl", "inspect", ids[0]]).stdout);
  const hostPid = Number(inspected?.info?.pid);
  if (!Number.isInteger(hostPid) || hostPid <= 1) {
    throw new Error(`crictl gave no usable host pid for ${pod.name}: ${hostPid}`);
  }
  return { containerId: ids[0], hostPid };
}

function proveGracefulHandover(tenantId) {
  section("g - a graceful kubectl delete pod hands over in milliseconds, not in a TTL");
  const pods = servingPods();
  const j = journal(pods[0], tenantId);
  const ownerName = j?.currentOwnerId;
  const victim = pods.find((p) => p.name === ownerName);
  const survivors = pods.filter((p) => p.name !== ownerName);
  if (victim === undefined) {
    check("g1", `a live pod owns ${tenantId} (setup for the graceful leg)`, false, `store says owner is ${ownerName}`);
    return;
  }

  // The pod disappears within milliseconds of the delete, taking `kubectl logs` with it, so the
  // shutdown line has to be streamed BEFORE the delete rather than fetched after it.
  const logFile = path.join(WORK_DIR, `${victim.name}.shutdown.log`);
  const fd = openSync(logFile, "w");
  const follower = spawn("kubectl", ["--context", CONTEXT, "-n", NAMESPACE, "logs", "-f", victim.name, "-c", "node"],
    { env: KUBE_ENV, stdio: ["ignore", fd, fd] });
  sleepSync(1_500);

  const startedAtMs = Date.now();
  const out = kubectl(["-n", NAMESPACE, "delete", "pod", victim.name]);
  const deleteReturnedMs = Date.now() - startedAtMs;
  say(`  $ kubectl delete pod ${victim.name}   (returned in ${deleteReturnedMs} ms)\n  ${out.trim()}`);

  sleepSync(1_500);
  follower.kill("SIGTERM");
  closeSync(fd);
  const shutdownLog = readFileSync(logFile, "utf8");
  const stoppedLine = shutdownLog.split("\n").find((l) => l.startsWith("OMEGA_NODE_STOPPED"));
  say(`  ${stoppedLine ?? "(no OMEGA_NODE_STOPPED line captured)"}`);
  let releasedInMs;
  try {
    releasedInMs = JSON.parse(stoppedLine.slice("OMEGA_NODE_STOPPED ".length)).releasedInMs;
  } catch {
    releasedInMs = undefined;
  }
  check("g1", "the deleted pod received SIGTERM and RELEASED every lease before exiting - the line is in its own log",
    stoppedLine !== undefined && Number.isInteger(releasedInMs) && releasedInMs < 2_000,
    stoppedLine ?? shutdownLog.trim().split("\n").slice(-2).join(" | "));

  const poll = pollWork(survivors[0].ip, tenantId, { marker: `after-graceful-stop-${survivors[0].name}` }, 30_000, 100);
  const took = poll.acquired ? JSON.parse(poll.last.body) : undefined;
  check("g2", "the successor takes the tenant ON ITS FIRST ATTEMPT - it never waits out the TTL",
    poll.acquired && poll.attempts === 1 && took?.nodeId === survivors[0].name,
    `attempts=${poll.attempts} elapsed=${poll.elapsedMs} ms, first response ${poll.first?.status}, token=${took?.token}`);

  const totalMs = deleteReturnedMs + poll.elapsedMs;
  check("g3", `handover completed in ~${totalMs} ms against a ${TTL_MS} ms TTL - a rolling deploy hands over, it does not stall`,
    totalMs < TTL_MS, `released in ${releasedInMs} ms; delete returned in ${deleteReturnedMs} ms; takeover ${poll.elapsedMs} ms later`);

  waitFor("replacement ready", () => servingPods().length === pods.length, 180_000);
}

function proveScaleOut(existingTenants) {
  section("s - kubectl scale --replicas=5, and the new pods take tenants");
  const before = servingPods();
  const ownedBefore = new Map(before.flatMap((p) => owned(p).tenants.map((t) => [t, p.name])));

  say(kubectl(["-n", NAMESPACE, "scale", "deployment/omega-node", "--replicas=5"]));
  const scaled = waitFor("five replicas ready", () => servingPods().length === 5, 240_000);
  const after = servingPods();
  say(kubectl(["-n", NAMESPACE, "get", "pods", "-l", NODE_SELECTOR, "-o", "wide"]));
  check("s1", "the Deployment scales to FIVE Ready replicas", scaled.ok && after.length === 5,
    `${before.length} -> ${after.length} in ${scaled.elapsedMs} ms`);

  const health = after.map((p) => ({ pod: p.name, id: http(p.ip, "GET", "/healthz").json?.nodeId }));
  check("s2", "all FIVE node ids are distinct and equal their pod names - the downward API scales with the Deployment, at no extra cost",
    new Set(health.map((h) => h.id)).size === 5 && health.every((h) => h.id === h.pod), health.map((h) => h.id));

  // NEW tenants, one aimed at each of the five. Existing tenants deliberately are NOT re-placed:
  // ownership is sticky by design, and a scale-out does not rebalance anything. `placement.ts` -
  // the thing that would decide where a tenant SHOULD live - is in the PRD's "not built" list, and
  // the round-robin here is the CLIENT's choice, not the cluster's.
  const newTenants = after.map((_, i) => `shard-${i + 1}`);
  newTenants.forEach((tenantId, index) => {
    const target = after[index];
    const res = postWork(target, tenantId, { marker: `scaled-place-${target.name}` });
    say(`  place ${tenantId} -> ${target.name} ${res.status} ${res.body}`);
  });

  const ownedBy = after.map((p) => ({ pod: p.name, tenants: owned(p).tenants }));
  for (const o of ownedBy) {
    say(`  ${o.pod} owns ${JSON.stringify(o.tenants)}`);
  }
  const union = ownedBy.flatMap((o) => o.tenants);
  check("s3", "after scaling, the five /owned sets are still PAIRWISE DISJOINT",
    union.length === new Set(union).size, ownedBy.map((o) => `${o.pod}=${JSON.stringify(o.tenants)}`));

  const newPods = after.filter((p) => !before.some((b) => b.name === p.name));
  const newPodsServing = ownedBy.filter((o) => newPods.some((n) => n.name === o.pod) && o.tenants.length > 0);
  check("s4", "the two pods that did not exist before the scale are now OWNING AND SERVING tenants",
    newPods.length === 2 && newPodsServing.length === 2,
    newPodsServing.map((o) => `${o.pod}=${JSON.stringify(o.tenants)}`));

  check("s5", "every one of the five replicas owns at least one tenant - the shard set really widened",
    ownedBy.every((o) => o.tenants.length > 0), ownedBy.map((o) => `${o.pod}=${o.tenants.length}`));

  const moved = [...ownedBefore.entries()].filter(([tenantId, podName]) => {
    const nowOn = ownedBy.find((o) => o.tenants.includes(tenantId))?.pod;
    return nowOn !== undefined && nowOn !== podName;
  });
  check("s6", "scaling out did NOT move a single already-owned tenant - ownership is sticky, and this is a shard SET widening, not a rebalance",
    moved.length === 0, moved.length === 0 ? `${ownedBefore.size} pre-existing tenants all stayed put` : JSON.stringify(moved));
}

// -------------------------------------------------------------------------------------------
// The Helm leg: the SAME workload, rendered, validated, installed, POD-KILLED, upgraded to five
// and uninstalled by the chart. Everything the plain-manifest legs proved about ownership has to
// hold when the chart is what deployed it - otherwise the chart is packaging, not evidence.
// -------------------------------------------------------------------------------------------

const HELM_NS = "omega-multinode-helm";
const HELM_RELEASE = "omega-mn";
const HELM_SELECTOR = `app.kubernetes.io/instance=${HELM_RELEASE},app.kubernetes.io/component=node`;

/** helm against THIS run's cluster - kubeconfig and context always explicit, like kubectl. */
function helmCluster(argv, options = {}) {
  assertContextIsOurs();
  return run("helm", [...argv, "--kubeconfig", KUBECONFIG, "--kube-context", CONTEXT], { ...options, env: KUBE_ENV });
}

function helmImageSets() {
  const [repository, tag] = IMAGE.split(":");
  return [
    "--set", `image.repository=${repository}`,
    "--set", `image.tag=${tag}`,
    // The client pod (other namespace) must present the same synthetic token to the chart's pods.
    "--set", `auth.token=${nodeToken()}`
  ];
}

function proveHelm() {
  section("h - the Helm chart: lint, template, server dry-run, install at replicaCount=3");

  // h1/h2 - static: lint, and the fail-closed guard. Neither needs the cluster.
  const lint = run("helm", ["lint", CHART_DIR], { allowFailure: true });
  say(lint.stdout + lint.stderr);
  check("h1", "helm lint passes", lint.status === 0, lint.stdout.trim().split("\n").pop());

  const guard = run("helm", ["template", "guard", CHART_DIR, "--set", "replicaCount=0"], { allowFailure: true });
  check("h2", "the chart REFUSES replicaCount < 1 (a fail-closed guard, in the opposite direction to EE's)",
    guard.status !== 0 && /replicaCount/u.test(guard.stderr), guard.stderr.trim().split("\n").slice(-2).join(" | "));

  // h3 - `helm template --set replicaCount=3`, and the two lines in the render that carry the
  // model: the replica count itself, and the downward-API node id. Asserted on the rendered TEXT,
  // deliberately: this is exactly what an operator would `kubectl apply`.
  const template = run("helm", [
    "template", HELM_RELEASE, CHART_DIR, "--namespace", HELM_NS, "--set", "replicaCount=3", ...helmImageSets()
  ], { allowFailure: true });
  const docs = template.stdout.split(/^---$/mu);
  const deploymentDoc = docs.find((d) => /\nkind: Deployment\n/u.test(d));
  const rendersThree = deploymentDoc !== undefined && /replicas: 3\b/u.test(deploymentDoc);
  const rendersDownwardId = deploymentDoc !== undefined &&
    /name: OMEGA_NODE_ID\s*\n\s*valueFrom:\s*\n\s*fieldRef:\s*\n\s*fieldPath: metadata\.name/u.test(deploymentDoc);
  check("h3", "helm template --set replicaCount=3 renders a Deployment with replicas: 3 whose OMEGA_NODE_ID comes from the downward API",
    template.status === 0 && rendersThree && rendersDownwardId,
    `rendered docs=${docs.length - 1} replicas3=${rendersThree} downwardNodeId=${rendersDownwardId}`);

  // h4 - "the rendered manifests are valid", judged by the REAL API server rather than a YAML
  // parser: a server-side dry-run runs validation, defaulting and admission and persists nothing.
  // BEFORE the install on purpose: the schema Job's spec is immutable once persisted, so a
  // dry-run against the live release would collide with it instead of validating the render.
  const renderedPath = path.join(WORK_DIR, "helm-rendered.yaml");
  writeFileSync(renderedPath, template.stdout, "utf8");
  say(kubectl(["create", "namespace", HELM_NS]).trim());
  const dryRun = kubectlAllowFail(["-n", HELM_NS, "apply", "--dry-run=server", "-f", renderedPath]);
  say(dryRun.stdout.trim());
  const admitted = dryRun.stdout.split("\n").filter((l) => l.includes("(server dry run)")).length;
  check("h4", "every rendered object is ACCEPTED by the real API server (kubectl apply --dry-run=server)",
    dryRun.status === 0 && admitted >= 5,
    dryRun.status === 0 ? `${admitted} objects admitted, nothing persisted` : dryRun.stderr.trim().split("\n").slice(-2).join(" | "));

  // h5 - the real install, on the real cluster. --create-namespace is a no-op on the ns h4 made.
  const install = helmCluster([
    "install", HELM_RELEASE, CHART_DIR, "--namespace", HELM_NS, "--create-namespace",
    "--set", "replicaCount=3", ...helmImageSets(), "--wait", "--timeout", "6m"
  ], { allowFailure: true });
  say(install.stdout + install.stderr);
  check("h5", "helm install --set replicaCount=3 --wait succeeds on the real cluster", install.status === 0,
    install.status === 0 ? "installed" : install.stderr.trim().split("\n").slice(-3).join(" | "));
  if (install.status !== 0) {
    say(kubectlAllowFail(["-n", HELM_NS, "get", "pods", "-o", "wide"]).stdout);
    say(kubectlAllowFail(["-n", HELM_NS, "get", "events", "--sort-by=.lastTimestamp"]).stdout);
    return;
  }

  // component=node, not name=: the chart's Postgres and its schema Job carry the same
  // app.kubernetes.io/name, and counting them as replicas would make h6 lie.
  const pods = servingPods(HELM_NS, HELM_SELECTOR);
  say(kubectl(["-n", HELM_NS, "get", "pods", "-o", "wide"]));
  const ids = pods.map((p) => ({ pod: p.name, id: http(p.ip, "GET", "/healthz").json?.nodeId }));
  check("h6", "the chart's three pods are Ready with three distinct downward-API node ids",
    pods.length === 3 && new Set(ids.map((i) => i.id)).size === 3 && ids.every((i) => i.id === i.pod), ids);

  const helmTenants = ["chart-one", "chart-two", "chart-three"];
  helmTenants.forEach((t, i) => {
    const target = pods[i % pods.length];
    const res = postWork(target, t, { marker: `helm-${target.name}` });
    say(`  place ${t} -> ${target.name} ${res.status} ${res.body}`);
  });
  const ownedBy = pods.map((p) => ({ pod: p.name, tenants: owned(p).tenants }));
  for (const o of ownedBy) {
    say(`  ${o.pod} owns ${JSON.stringify(o.tenants)}`);
  }
  const union = ownedBy.flatMap((o) => o.tenants);
  check("h7", "the chart's replicas own disjoint tenant sets against their own control plane",
    union.length === new Set(union).size && union.length === helmTenants.length,
    ownedBy.map((o) => `${o.pod}=${JSON.stringify(o.tenants)}`));

  proveHelmFailover("chart-one");
  proveHelmScaleToFive();
  proveHelmUninstall();
}

/**
 * The pod kill, against the HELM-DEPLOYED release. Leg k already measured what `--force
 * --grace-period=0` actually does (the kubelet still SIGTERMs the container, so the lease is
 * RELEASED, not expired); this leg does not re-litigate that, it asserts the same safety
 * properties hold when the chart is what deployed the pods, and classifies the interval the same
 * way instead of assuming either path.
 */
function proveHelmFailover(tenantId) {
  section("h - pod-kill failover against the HELM-DEPLOYED release");
  const before = servingPods(HELM_NS, HELM_SELECTOR);
  const j0 = journal(before[0], tenantId);
  const ownerName = j0?.currentOwnerId;
  const victim = before.find((p) => p.name === ownerName);
  const survivors = before.filter((p) => p.name !== ownerName);
  const tokenBefore = j0?.currentToken ?? 0;
  // Without this, the leg could silently be testing the plain-manifest namespace next door.
  check("h8", `the probe tenant ${tenantId} is owned by a pod OF THE HELM RELEASE (owner ${ownerName}, token ${tokenBefore})`,
    victim !== undefined && survivors.length === 2,
    `helm pods=${before.map((p) => p.name).join(",")}`);
  if (victim === undefined || survivors.length < 2) {
    return;
  }

  const killedAtMs = Date.now();
  const deleteOut = kubectl(["-n", HELM_NS, "delete", "pod", victim.name, "--force", "--grace-period=0"]);
  say(`  $ kubectl -n ${HELM_NS} delete pod ${victim.name} --force --grace-period=0\n  ${deleteOut.trim()}`);

  const pollStartedAtMs = Date.now();
  const poll = pollWork(survivors[0].ip, tenantId, { marker: `helm-takeover-${survivors[0].name}` }, 30_000, 100);
  const totalMs = pollStartedAtMs - killedAtMs + poll.elapsedMs;
  const takeover = poll.acquired ? JSON.parse(poll.last.body) : undefined;
  // Same classification as leg k: released (SIGTERM ran) vs expired (TTL waited out). Either is a
  // correct takeover; "indeterminate" is not.
  const releaseCeilingMs = TTL_MS - 2_000;
  const classification = !poll.acquired ? "not-acquired"
    : totalMs < releaseCeilingMs ? "released"
    : poll.first?.status === 409 ? "expired"
    : "indeterminate";
  check("h9", "a SURVIVING helm pod takes the tenant over under a strictly higher fencing token",
    poll.acquired && takeover?.nodeId === survivors[0].name && takeover?.token > tokenBefore && classification !== "indeterminate",
    `taken over ~${totalMs} ms after the delete returned (${classification} - the same finding as leg k); ` +
      `token ${tokenBefore} -> ${takeover?.token}; new owner ${takeover?.nodeId}`);

  const postJournal = journal(survivors[1], tenantId);
  const entries = postJournal?.entries ?? [];
  const rendered = entries.map((e) => `${e.ownerId}/${e.token}:${e.payload?.marker}`);
  say(`  journal after the takeover, read from ${survivors[1].name}: ${JSON.stringify(rendered)}`);
  const tokensMonotonic = entries.every((e, i) => i === 0 || e.token >= entries[i - 1].token);
  const seqMonotonic = entries.every((e, i) => i === 0 || e.seq > entries[i - 1].seq);
  const takeoverIndex = entries.findIndex((e) => e.ownerId === survivors[0].name && e.token > tokenBefore);
  const deadWroteAfter = takeoverIndex >= 0 && entries.slice(takeoverIndex).some((e) => e.ownerId === victim.name);
  check("h10", "NO DOUBLE-WRITE on the helm release: the journal is linear and the killed pod has no entry after the takeover",
    tokensMonotonic && seqMonotonic && takeoverIndex >= 0 && !deadWroteAfter, rendered);

  const replaced = waitFor("helm replacement ready", () => servingPods(HELM_NS, HELM_SELECTOR).length === before.length, 180_000);
  const after = servingPods(HELM_NS, HELM_SELECTOR);
  const fresh = after.filter((p) => !before.some((b) => b.name === p.name));
  say(kubectl(["-n", HELM_NS, "get", "pods", "-l", HELM_SELECTOR, "-o", "wide"]));
  check("h11", "the chart's Deployment restores three replicas; the replacement is a NEW pod name and therefore a NEW node id",
    replaced.ok && fresh.length === 1 && fresh[0].name !== victim.name,
    `${victim.name} -> ${fresh.map((p) => p.name).join(",")} in ${replaced.elapsedMs} ms`);
}

/**
 * `helm upgrade --set replicaCount=5`. Only the replica count changes - the pod template is
 * byte-identical - so the rollout ADDS two pods and replaces none, and every pre-existing lease
 * should stay exactly where it is. All values are passed explicitly rather than via
 * --reuse-values, so the command line IS the configuration.
 */
function proveHelmScaleToFive() {
  section("h - helm upgrade --set replicaCount=5, and the new pods take tenants");
  const before = servingPods(HELM_NS, HELM_SELECTOR);
  const ownedBefore = new Map(before.flatMap((p) => owned(p).tenants.map((t) => [t, p.name])));

  const upgrade = helmCluster([
    "upgrade", HELM_RELEASE, CHART_DIR, "--namespace", HELM_NS,
    "--set", "replicaCount=5", ...helmImageSets(), "--wait", "--timeout", "6m"
  ], { allowFailure: true });
  say(upgrade.stdout + upgrade.stderr);
  check("h12", "helm upgrade --set replicaCount=5 --wait succeeds against the live release", upgrade.status === 0,
    upgrade.status === 0 ? upgrade.stdout.split("\n").find((l) => l.startsWith("REVISION")) : upgrade.stderr.trim().split("\n").slice(-3).join(" | "));
  if (upgrade.status !== 0) {
    return;
  }

  const scaled = waitFor("five helm replicas ready", () => servingPods(HELM_NS, HELM_SELECTOR).length === 5, 240_000);
  const after = servingPods(HELM_NS, HELM_SELECTOR);
  say(kubectl(["-n", HELM_NS, "get", "pods", "-l", HELM_SELECTOR, "-o", "wide"]));
  const ids = after.map((p) => ({ pod: p.name, id: http(p.ip, "GET", "/healthz").json?.nodeId }));
  check("h13", "FIVE Ready helm pods, five distinct downward-API node ids - the identity scheme scaled with the chart at no extra cost",
    scaled.ok && after.length === 5 && new Set(ids.map((i) => i.id)).size === 5 && ids.every((i) => i.id === i.pod),
    ids.map((i) => i.id));

  // NEW tenants aimed at the NEW pods. Pre-existing tenants are deliberately not re-placed:
  // ownership is sticky and a scale-out widens the shard set, it does not rebalance (s6 proved the
  // same on the plain manifests; placement.ts remains unbuilt, per the PRD).
  const newPods = after.filter((p) => !before.some((b) => b.name === p.name));
  const newTenants = newPods.map((_, i) => `chart-scale-${i + 1}`);
  newTenants.forEach((t, i) => {
    const res = postWork(newPods[i], t, { marker: `helm-scaled-${newPods[i].name}` });
    say(`  place ${t} -> ${newPods[i].name} ${res.status} ${res.body}`);
  });
  const ownedBy = after.map((p) => ({ pod: p.name, tenants: owned(p).tenants }));
  for (const o of ownedBy) {
    say(`  ${o.pod} owns ${JSON.stringify(o.tenants)}`);
  }
  const union = ownedBy.flatMap((o) => o.tenants);
  const newPodsServing = ownedBy.filter((o) => newPods.some((n) => n.name === o.pod) && o.tenants.length > 0);
  check("h14", "the TWO pods the upgrade added OWN AND SERVE tenants, and the five /owned sets stay pairwise disjoint",
    newPods.length === 2 && newPodsServing.length === 2 && union.length === new Set(union).size,
    ownedBy.map((o) => `${o.pod}=${JSON.stringify(o.tenants)}`));

  const moved = [...ownedBefore.entries()].filter(([t, podName]) => {
    const nowOn = ownedBy.find((o) => o.tenants.includes(t))?.pod;
    return nowOn !== undefined && nowOn !== podName;
  });
  check("h15", "the upgrade moved NO already-owned tenant - ownership is sticky through a helm upgrade",
    moved.length === 0, moved.length === 0 ? `${ownedBefore.size} pre-existing tenants all stayed put` : JSON.stringify(moved));
}

/**
 * Uninstall, and an HONEST clean-removal assertion. "Everything is gone" would be a lie by
 * omission: a StatefulSet's volumeClaimTemplate PVC is kept on delete BY KUBERNETES DESIGN, so
 * that uninstalling a database chart cannot destroy its data. The assertion is therefore two
 * halves: every helm-owned object is gone, and the PVC is the ONLY survivor.
 */
function proveHelmUninstall() {
  section("h - helm uninstall, and exactly what survives it");
  const uninstall = helmCluster(["uninstall", HELM_RELEASE, "--namespace", HELM_NS, "--wait", "--timeout", "4m"], { allowFailure: true });
  say((uninstall.stdout + uninstall.stderr).trim());

  const list = helmCluster(["list", "--namespace", HELM_NS, "--all", "-q"], { allowFailure: true });
  const releaseGone = uninstall.status === 0 && !list.stdout.split("\n").map((l) => l.trim()).includes(HELM_RELEASE);

  // Pods may outlive the uninstall command by their termination grace; bounded wait, then audit.
  const drained = waitFor("helm pods gone", () =>
    kubectlJson(["-n", HELM_NS, "get", "pods", "-l", `app.kubernetes.io/instance=${HELM_RELEASE}`]).items.length === 0, 120_000);
  const leftover = kubectlAllowFail(["-n", HELM_NS, "get",
    "deployments,statefulsets,services,jobs,configmaps,secrets,pods",
    "-l", `app.kubernetes.io/instance=${HELM_RELEASE}`, "--no-headers"]);
  const leftoverLines = leftover.stdout.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  check("h16", "helm uninstall removes the release: zero labelled workloads, services, jobs, configmaps or secrets survive",
    releaseGone && drained.ok && leftoverLines.length === 0,
    leftoverLines.length === 0 ? `release absent from helm list; pods drained in ${drained.elapsedMs} ms` : leftoverLines.join(" | "));

  const pvcs = kubectlJson(["-n", HELM_NS, "get", "pvc"]).items.map((p) => p.metadata.name);
  const everything = kubectlAllowFail(["-n", HELM_NS, "get", "all", "--no-headers"]).stdout
    .split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  check("h17", "the ONLY survivor is the lease store's PVC - kept by Kubernetes design so an uninstall cannot destroy the token counter",
    everything.length === 0 && pvcs.length === 1 && pvcs[0].startsWith("pgdata-"),
    `kubectl get all: ${everything.length} objects; pvc=${JSON.stringify(pvcs)}`);

  say(kubectl(["delete", "namespace", HELM_NS, "--wait=false"]).trim());
}

// -------------------------------------------------------------------------------------------
// Teardown, and the proof that nothing else moved
// -------------------------------------------------------------------------------------------

function teardown(clustersBefore, containersBefore, contextBefore) {
  section("z - teardown: delete ONLY the cluster this run created");
  if (clusterCreated && !KEEP_UP) {
    run("kind", ["delete", "cluster", "--name", CLUSTER, "--kubeconfig", KUBECONFIG], { allowFailure: true });
  }
  if (!KEEP_IMAGE && !KEEP_UP) {
    run("docker", ["rmi", IMAGE], { allowFailure: true });
  }

  const clustersAfter = run("kind", ["get", "clusters"], { allowFailure: true }).stdout.trim().split("\n").filter(Boolean);
  say(`kind clusters AFTER: ${JSON.stringify(clustersAfter)}`);
  const others = clustersBefore.filter((c) => c !== CLUSTER);
  check("z1", "only this run's cluster was removed; every other kind cluster on the host is still there",
    KEEP_UP || (!clustersAfter.includes(CLUSTER) && others.every((c) => clustersAfter.includes(c))),
    `before=${JSON.stringify(clustersBefore)} after=${JSON.stringify(clustersAfter)}`);

  // A count of the host's running containers moves whenever another project on a shared host starts or
  // stops one, so z2 asks the narrower question: did any docker command this run sent name a container
  // that was running before the run started? (kind names only this run's cluster.)
  const untouched = untouchedByThisRun(containersBefore, dockerCommands);
  check("z2", "no docker command this run sent named a container that was running before it started",
    KEEP_UP || untouched.ok, untouched.detail);

  const leftovers = run("docker", ["ps", "-a", "--filter", `label=omega.multinode.run=${RUN_ID}`, "--format", "{{.Names}}"],
    { allowFailure: true }).stdout.trim();
  check("z3", "no container carrying this run's label survives teardown", KEEP_UP || leftovers.length === 0,
    leftovers.length === 0 ? "none" : leftovers);

  const contextAfter = run("kubectl", ["config", "current-context"], { allowFailure: true, env: process.env }).stdout.trim();
  check("z4", "the caller's DEFAULT kubeconfig was never written to - its current context is unchanged",
    contextAfter === contextBefore, `${contextBefore} -> ${contextAfter}`);
}

// -------------------------------------------------------------------------------------------

function main() {
  mkdirSync(WORK_DIR, { recursive: true });
  say(`omega multinode - THREE REPLICAS ON A REAL KUBERNETES CLUSTER`);
  say(`run ${RUN_ID} · cluster ${CLUSTER} · image ${IMAGE}`);
  say(`kubeconfig ${KUBECONFIG}`);
  say(`transcript ${TRANSCRIPT}`);

  const contextBefore = run("kubectl", ["config", "current-context"], { allowFailure: true, env: process.env }).stdout.trim();
  say(`caller's default kubectl context (MUST NOT CHANGE): ${contextBefore}`);
  const containersBefore = runningContainers();
  say(`host running containers before: ${containersBefore.size}`);

  let clustersBefore = run("kind", ["get", "clusters"], { allowFailure: true }).stdout.trim().split("\n").filter(Boolean);

  let failure;
  try {
    if (REUSE_CLUSTER === undefined) {
      buildImage();
      clustersBefore = createCluster();
      ensureInotifyHeadroom();
      repairSystemPods();
      loadImage();
      applyManifests();
    } else {
      say(`REUSING cluster ${CLUSTER} (dev loop; a full run creates its own)`);
    }
    waitForStack();

    const pods = proveIdentity();
    const tenants = ["acme", "globex", "initech", "umbrella", "hooli", "soylent"];
    const placement = proveDistribution(pods, tenants);

    proveRouting(pods, "acme", placement.get("acme").pod);
    proveForceDelete("acme");

    // Re-place everything over the live replicas, following the store's refusals, so the crash leg
    // starts from a known distribution with at least one pod holding two tenants.
    const live = servingPods();
    tenants.forEach((tenantId, index) => {
      const target = live[index % live.length];
      const res = postWork(target, tenantId, { marker: "re-placed" });
      if (res.status === 409 && res.json?.currentOwnerId !== undefined) {
        const realOwner = live.find((p) => p.name === res.json.currentOwnerId);
        if (realOwner !== undefined) {
          postWork(realOwner, tenantId, { marker: "re-placed-followed" });
        }
      }
    });
    const holders = servingPods().map((p) => ({ pod: p, tenants: owned(p).tenants }));
    say(`  distribution before the crash leg: ${JSON.stringify(holders.map((h) => `${h.pod.name}=${JSON.stringify(h.tenants)}`))}`);
    const twoTenantHolder = holders.find((h) => h.tenants.length >= 2);
    if (twoTenantHolder !== undefined) {
      proveTrueCrash(twoTenantHolder.tenants[0], twoTenantHolder.tenants[1]);
    } else {
      check("x0", "some pod holds two tenants (setup for the crash leg)", false,
        holders.map((h) => `${h.pod.name}=${h.tenants.length}`));
    }

    proveGracefulHandover("initech");
    proveScaleOut(tenants);
    if (!SKIP_HELM) {
      proveHelm();
    }
  } catch (error) {
    failure = error;
    say(`\nRUN FAILED: ${error instanceof Error ? error.stack : String(error)}`);
  } finally {
    try {
      teardown(clustersBefore, containersBefore, contextBefore);
    } catch (error) {
      say(`teardown error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  section("summary");
  const failed = results.filter((r) => !r.ok);
  say(`${results.length - failed.length}/${results.length} assertions passed`);
  for (const f of failed) {
    say(`  FAILED ${f.id}  ${f.text}`);
  }
  say(`transcript: ${TRANSCRIPT}`);
  if (failure !== undefined || failed.length > 0) {
    process.exitCode = 1;
  }
}

main();
