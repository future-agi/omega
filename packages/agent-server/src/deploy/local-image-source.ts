// Admission for standalone, caller-owned Omega serving images; never build or retag.
import { dockerOk, type DockerRunner } from "./docker-runner.js";
import { CONTAINER_GRACE_MS, NON_ROOT_RUNTIME_CONTRACT, PROJECT_DIR_IN_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, STORE_IN_IMAGE } from "./dockerfile.js";
import { imageTagProblem } from "./image-build.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LocalDeployError } from "./local-record.js";

export function checkImageUri(reference: string): void {
  const parts = reference.split("@sha256:");
  if (parts.length !== 2 || !/^[a-f0-9]{64}$/.test(parts[1]!) || imageTagProblem(parts[0]!) !== undefined) {
    throw new LocalDeployError("--image-uri requires an image reference pinned with @sha256:<64 lowercase hex digits>.");
  }
}

export async function inspectServingImage(docker: DockerRunner, reference: string, prefix: string): Promise<{ studio: boolean }> {
  let result = await docker(["image", "inspect", reference]);
  if (result.code !== 0 && /no such (image|object)/i.test(result.stderr)) {
    await dockerOk(docker, ["pull", reference]);
    result = await docker(["image", "inspect", reference]);
  }
  if (result.code !== 0) throw new LocalDeployError(`Could not inspect --image-uri: ${result.stderr}`);
  const raw: unknown = JSON.parse(result.stdout);
  const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const image = object(Array.isArray(raw) && raw.length === 1 ? raw[0] : undefined);
  const config = object(image.Config);
  const labels = object(config.Labels);
  const contract = labels[RUNTIME_CONTRACT_LABEL];
  if (labels[RUNTIME_IMAGE_LABEL] !== "serve" || typeof contract !== "string" || !/^\d+$/.test(contract) ||
    Number(contract) < Number(NON_ROOT_RUNTIME_CONTRACT) || Number(contract) > Number(RUNTIME_CONTRACT)) {
    throw new LocalDeployError("--image-uri needs a supported Omega serving runtime contract.");
  }
  // These immutable labels are what teardown selects even after record loss. Bundle/built-from labels are safe.
  const tags = image.RepoTags ?? [];
  const managedAlias = (tag: string) => {
    const repository = tag.replace(/:[^/:]+$/, "").replace(/^(?:docker\.io\/|index\.docker\.io\/)?(?:library\/)?/, "");
    return /:r\d+$/.test(tag) || (!repository.includes("/") && [prefix, DEFAULT_RESOURCE_PREFIX].some((p) => repository.startsWith(`${p}-`)));
  };
  if ([LABELS.managed, LABELS.prefix, LABELS.name, LABELS.owner, LABELS.revision].some((key) => Object.hasOwn(labels, key)) ||
    !Array.isArray(tags) || tags.some((tag) => typeof tag !== "string" || managedAlias(tag))) {
    throw new LocalDeployError("--image-uri refuses deployment-managed labels or aliases; use a standalone omega deploy build image.");
  }
  const cmd = config.Cmd;
  const studio = Array.isArray(cmd) && cmd.at(-1) === "--studio";
  const expected = ["serve", "--project", PROJECT_DIR_IN_IMAGE, "--host", "0.0.0.0", "--port", "8080",
    "--store", STORE_IN_IMAGE, "--grace-ms", String(CONTAINER_GRACE_MS), ...(studio ? ["--studio"] : [])];
  if (JSON.stringify(config.Entrypoint) !== JSON.stringify(["omega"]) || JSON.stringify(cmd) !== JSON.stringify(expected)) {
    throw new LocalDeployError("--image-uri needs the Omega standalone serving ENTRYPOINT/CMD, not a base runtime or serve --help.");
  }
  return { studio };
}
