// The Kubernetes page's claims about the manifests and the chart, checked against the files. CI
// starts no cluster, so this is what CI can hold the page to.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CHART, K8S, REPO, helmAvailable, helmValues, main, nodeReads, read, renderChart, renderedEnv, renderedNodeContainer, serveRunStoreVariable
} from "./check-manifests.ts";

test("check that it works: one id per pod, settings the node reads, probes and per-pod state", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.replicas, "3");
  assert.equal(result.image, "omega-multinode-node:k8s");
  assert.equal(result.identity, "metadata.name");
  assert.deepEqual(result.settings, {
    OMEGA_LEASE_TTL_MS: "6000",
    OMEGA_LEASE_RENEW_MS: "2000",
    OMEGA_PORT: "8080",
    OMEGA_BIND_HOST: "0.0.0.0",
    OMEGA_STATE_DIR: "/var/lib/omega-node"
  });
  assert.deepEqual(result.unread, []);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), result.lines);
});

test("the schema job creates the tables once, through the store's own setup, before any replica starts", () => {
  const job = read(`${K8S}/20-lease-schema-job.yaml`);
  assert.match(job, /kind: Job/);
  assert.match(job, /core\.createTenantLeasePostgresStore\(\{ client \}\)/);
  assert.match(job, /OMEGA_LEASE_SCHEMA_READY/);
  const deployment = read(`${K8S}/30-node-deployment.yaml`);
  assert.match(deployment, /initContainers:\n\s+# [^\n]*\n(?:\s+#[^\n]*\n)*\s+- name: wait-for-lease-schema/);
  assert.match(deployment, /SELECT 1 FROM public\.omega_tenant_leases LIMIT 0/);
  assert.match(deployment, /maxUnavailable: 0\n\s+maxSurge: 1/);
  assert.match(deployment, /fsGroup: 1000/);
  assert.match(deployment, /imagePullPolicy: Never/);
  assert.match(read(`${K8S}/10-postgres.yaml`), /kind: StatefulSet[\s\S]*volumeClaimTemplates:[\s\S]*storage: 1Gi/);
});

test("the chart's defaults and guards are the ones the page lists", () => {
  const values = helmValues(read(`${CHART}/values.yaml`));
  assert.deepEqual(
    Object.fromEntries(["replicaCount", "image.repository", "image.tag", "image.pullPolicy", "lease.existingSecret",
      "lease.secretKey", "lease.connectionString", "lease.ttlMs", "lease.renewIntervalMs", "lease.postgres.enabled",
      "lease.postgres.image", "lease.postgres.storage", "schemaJob.enabled", "service.port", "podAntiAffinity",
      "terminationGracePeriodSeconds"].map((key) => [key, values[key]])),
    {
      replicaCount: "3", "image.repository": "omega-multinode-node", "image.tag": "k8s", "image.pullPolicy": "Never",
      "lease.existingSecret": '""', "lease.secretKey": "OMEGA_LEASE_PG", "lease.connectionString": '""',
      "lease.ttlMs": "30000", "lease.renewIntervalMs": "10000", "lease.postgres.enabled": "true",
      "lease.postgres.image": "postgres:16", "lease.postgres.storage": "1Gi", "schemaJob.enabled": "true",
      "service.port": "8080", podAntiAffinity: "preferred", terminationGracePeriodSeconds: "15"
    }
  );
  const helpers = read(`${CHART}/templates/_helpers.tpl`);
  assert.match(helpers, /replicaCount must be >= 1/);
  assert.match(helpers, /no lease control plane: set lease\.existingSecret, or lease\.connectionString, or lease\.postgres\.enabled=true/);
  assert.match(helpers, /lease\.renewIntervalMs \(%v\) must be well under lease\.ttlMs \(%v\)/);
  assert.match(read(`${CHART}/templates/schema-job.yaml`), /-schema-\{\{ \.Release\.Revision \}\}/);
});

test("the kind proof finds the repository root, the Dockerfile and the chart", async () => {
  const paths = (await import(pathToFileURL(join(REPO, K8S, "paths.mjs")).href)) as {
    REPO_ROOT: string; CHART_DIR: string; DOCKERFILE: string;
  };
  assert.ok(existsSync(join(paths.REPO_ROOT, "pnpm-workspace.yaml")), `${paths.REPO_ROOT} is the repository root`);
  assert.ok(existsSync(join(paths.REPO_ROOT, paths.DOCKERFILE)), "the Dockerfile is found from the root");
  assert.ok(existsSync(join(paths.CHART_DIR, "Chart.yaml")), `${paths.CHART_DIR} holds the chart`);
  const proof = read(`${K8S}/prove-kind-failover.mjs`);
  assert.match(proof, /from "\.\/paths\.mjs"/, "the proof takes its paths from paths.mjs");
  assert.doesNotMatch(proof, /const REPO_ROOT = /);
});

test("nodeReads lists the variables the reference node reads", () => {
  assert.ok(nodeReads().includes("OMEGA_NODE_ID"));
  assert.ok(nodeReads().includes("OMEGA_LEASE_PG"));
});

test("the chart's run store value names a Secret, and the env it sets is the one omega serve reads", () => {
  const variable = serveRunStoreVariable();
  assert.equal(variable, "OMEGA_STUDIO_RUN_STORE_URL");
  assert.match(read("packages/cli/src/serve-command.ts"), new RegExp(`SERVE_RUN_STORE_URL_ENV = "${variable}"`));
  const values = helmValues(read(`${CHART}/values.yaml`));
  assert.deepEqual(
    Object.fromEntries(["runStore.url", "runStore.urlSecretRef.name", "runStore.urlSecretRef.key"].map((key) => [key, values[key]])),
    { "runStore.url": '""', "runStore.urlSecretRef.name": '""', "runStore.urlSecretRef.key": variable }
  );
  const deployment = read(`${CHART}/templates/deployment.yaml`);
  assert.match(deployment, new RegExp(`- name: ${variable}\\n\\s+valueFrom:\\n\\s+secretKeyRef:\\n\\s+name: \\{\\{ \\$runStoreRef\\.name \\| quote \\}\\}`));
  assert.doesNotMatch(deployment, /runStore\.url \}\}|runStore\.url \|/, "the inline url value is not rendered");
  const helpers = read(`${CHART}/templates/_helpers.tpl`);
  assert.match(helpers, /runStore\.url is refused: a run store URL carries a password/);
  assert.match(helpers, /runStore\.urlSecretRef\.key is empty/);
  assert.match(helpers, /runStore\.urlSecretRef\.name must be a string/);
});

const noHelm = helmAvailable() ? false : "helm is not on PATH, so the chart is not rendered here";

test("the chart renders the run store URL from the Secret ref, and refuses an inline URL", { skip: noHelm }, () => {
  const variable = serveRunStoreVariable();
  const plain = renderChart();
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(renderedEnv(plain.stdout, variable), undefined, "no run store env without a Secret ref");

  const set = renderChart({ "runStore.urlSecretRef.name": "omega-run-store", "runStore.urlSecretRef.key": "url" });
  assert.equal(set.status, 0, set.stderr);
  assert.match(renderedNodeContainer(set.stdout), /^ +- name: node\n +image: /m);
  const env = renderedEnv(set.stdout, variable);
  assert.ok(env !== undefined, `the node container gets ${variable}`);
  assert.equal(set.stdout.split(`- name: ${variable}\n`).length, 2, "only the node container gets it");
  assert.match(env, /valueFrom:\n\s+secretKeyRef:\n\s+name: "omega-run-store"\n\s+key: "url"\n/);
  assert.doesNotMatch(env, /value: /, "the URL comes from the Secret, not from an inline value");

  const byDefaultKey = renderChart({ "runStore.urlSecretRef.name": "omega-run-store" });
  assert.match(renderedEnv(byDefaultKey.stdout, variable) ?? "", new RegExp(`key: "${variable}"`));

  const inline = renderChart({ "runStore.url": "postgres://omega@db:5432/omega" });
  assert.notEqual(inline.status, 0);
  assert.match(inline.stderr, /runStore\.url is refused: a run store URL carries a password/);
  assert.doesNotMatch(inline.stdout, /postgres:\/\/omega@db/);

  const noKey = renderChart({ "runStore.urlSecretRef.name": "omega-run-store", "runStore.urlSecretRef.key": "" });
  assert.notEqual(noKey.status, 0);
  assert.match(noKey.stderr, /runStore\.urlSecretRef\.key is empty/);

  const notString = renderChart({ "runStore.urlSecretRef.name": "0" });
  assert.notEqual(notString.status, 0);
  assert.match(notString.stderr, /runStore\.urlSecretRef\.name must be a string/);
});
