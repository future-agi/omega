// Where prove-kind-failover.mjs finds the repository and the chart. Kept apart so a test can check
// the paths without starting a cluster.
import path from "node:path";
import { fileURLToPath } from "node:url";

/** This directory: examples/multinode/deploy/k8s. */
export const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The repository root, four levels up: the image is built from here. */
export const REPO_ROOT = path.resolve(HERE, "..", "..", "..", "..");
/** The Helm chart, examples/multinode/deploy/helm/omega-multinode-node. */
export const CHART_DIR = path.resolve(HERE, "..", "helm", "omega-multinode-node");
/** The reference-node Dockerfile, relative to REPO_ROOT (the build context). */
export const DOCKERFILE = "examples/multinode/deploy/Dockerfile";
