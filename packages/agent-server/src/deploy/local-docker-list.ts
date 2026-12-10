// Listing local Docker deployments: one concern. Read-only. One `docker ps -a` call with label filters only (argv, no
// shell) finds every deployment's containers; this project's records add the port and any deployment whose containers
// are gone. Containers without a numeric revision label (a front) are not deployments' revisions and are skipped.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { dockerOk, spawnDocker, type DockerRunner } from "./docker-runner.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, readLocalRecord, recordDirectory, type LocalDeploymentRecord } from "./local-record.js";

export interface LocalDeploymentListing {
  readonly name: string;
  readonly environment?: string;
  readonly prefix: string;
  /** The recorded current revision, else the newest labelled container's; null when neither exists. */
  readonly revision: number | null;
  /** The newest revision whose container is running, else null. */
  readonly liveRevision: number | null;
  /** The state Docker reports for `revision`'s container, or "none". */
  readonly status: string;
  readonly port: number | null;
  readonly url: string | null;
}

const FORMAT = ["{{.Names}}", ...[LABELS.prefix, LABELS.name, LABELS.revision].map((label) => `{{.Label "${label}"}}`), "{{.State}}", "{{.Ports}}", `{{.Label "${LABELS.owner}"}}`].join("\t");

function projectDeployments(projectRoot: string): LocalDeploymentRecord[] {
  const directory = path.dirname(recordDirectory(projectRoot, "x"));
  if (!existsSync(directory)) return [];
  const found: LocalDeploymentRecord[] = [];
  for (const name of readdirSync(directory)) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) continue; // DEPLOYMENT_NAME_PATTERN, as a literal
    try {
      const record = readLocalRecord(projectRoot, name);
      if (record !== undefined) found.push({ ...record, name, prefix: record.prefix ?? DEFAULT_RESOURCE_PREFIX });
    } catch { /* An unreadable record is left to status; the list skips it. */ }
  }
  return found;
}

/** The local deployment records under `projectRoot` that are environments of the base name `base`, sorted by environment. */
export function localDockerEnvironmentRecords(projectRoot: string, base: string): LocalDeploymentRecord[] {
  return projectDeployments(projectRoot).filter((record) => record.environmentOf === base)
    .sort((a, b) => a.environment!.localeCompare(b.environment!));
}

export async function localDockerList(options: {
  readonly projectRoot: string; readonly all?: boolean; readonly name?: string; readonly environment?: string; readonly prefix?: string; readonly docker?: DockerRunner;
}): Promise<readonly LocalDeploymentListing[]> {
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const name = Object.hasOwn(options, "name") ? options.name : undefined, prefix = Object.hasOwn(options, "prefix") ? options.prefix : undefined;
  const all = Object.hasOwn(options, "all") && options.all === true;
  const filters = [`${LABELS.managed}=local-docker`, ...(prefix === undefined ? [] : [`${LABELS.prefix}=${prefix}`]), ...(name === undefined ? [] : [`${LABELS.name}=${name}`])];
  const environment = Object.hasOwn(options, "environment") ? options.environment : undefined;
  const stdout = await dockerOk(docker, ["ps", "-a", ...filters.flatMap((filter) => ["--filter", `label=${filter}`]), "--format", FORMAT]);
  const groups = new Map<string, { name: string; prefix: string; containers: { revision: number; state: string; port: number | null; owner: string }[]; recorded?: LocalDeploymentRecord; environment?: string }>();
  const group = (groupPrefix: string, groupName: string) => {
    const key = `${groupPrefix}\u0000${groupName}`;
    if (!groups.has(key)) groups.set(key, { name: groupName, prefix: groupPrefix, containers: [] });
    return groups.get(key)!;
  };
  for (const line of stdout.split("\n")) {
    const [, rowPrefix = "", rowName = "", revision = "", state = "", ports = "", owner = ""] = line.split("\t");
    if (!/^[1-9][0-9]*$/.test(revision) || rowName === "" || rowPrefix === "") continue;
    const port = /:(\d{1,5})->/.exec(ports);
    group(rowPrefix, rowName).containers.push({ revision: Number(revision), state, port: port === null ? null : Number(port[1]), owner });
  }
  const records = projectDeployments(options.projectRoot);
  const owner = all && records.some((item) => item.environment !== undefined) ? createHash("sha256").update(realpathSync(options.projectRoot)).digest("hex") : undefined;
  for (const item of records) {
    if ((name !== undefined && item.name !== name) || (prefix !== undefined && item.prefix !== prefix)) continue;
    if (!all) {
      const current = group(item.prefix, item.name);
      current.recorded = item;
      if (item.environment !== undefined) current.environment = item.environment;
    } else if (owner !== undefined && item.environment !== undefined) {
      const current = groups.get(`${item.prefix}\u0000${item.name}`);
      if (current?.containers.some((container) => container.owner === owner)) current.environment = item.environment;
    }
  }
  for (const [key, item] of groups) {
    if ((!all && item.recorded === undefined) || (environment !== undefined && item.environment !== environment)) groups.delete(key);
  }
  return [...groups.values()].sort((a, b) => a.prefix.localeCompare(b.prefix) || a.name.localeCompare(b.name)).map((item) => {
    const newest = [...item.containers].sort((a, b) => b.revision - a.revision);
    const revision = item.recorded?.current ?? newest[0]?.revision ?? null;
    const shown = newest.find((container) => container.revision === revision);
    const port = item.recorded?.port ?? shown?.port ?? newest[0]?.port ?? null;
    return { name: item.name, prefix: item.prefix, ...(item.environment === undefined ? {} : { environment: item.environment }), revision, liveRevision: newest.find((container) => container.state === "running")?.revision ?? null,
      status: shown?.state ?? "none", port, url: port === null ? null : `http://127.0.0.1:${port}` };
  });
}
