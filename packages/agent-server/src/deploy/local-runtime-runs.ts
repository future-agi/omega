// How many runs a live local deployment's running server lists, for omega serve's local deployments read API (the `runCount`
// of GET /studio/v1/deployments and /deployments/{name}), so serve's Studio links to that deployment's own Runs page with its
// count. One concern. The count is the `total` of GET /studio/v1/runs?limit=1 on the revision's own serve port, sent with the
// deployment token as a bearer HEADER (not argv, not a URL), bounded in time and size. Callers in omega serve read it only
// through liveRunCount: the live boot proven this deployment's (liveLoopbackBoot) and its port published exactly on 127.0.0.1
// (loopbackBearerGate), as `omega deploy run-history --local-docker` reads its run index; any failed check reads no count and
// opens no token file. The token is read for the one request and is not kept, logged or answered: the caller gets a whole
// number or undefined, nothing else of the reply.
import { realpathSync } from "node:fs";
import path from "node:path";
import type { DockerRunner } from "./docker-runner.js";
import { liveLoopbackBoot, loopbackBearerGate } from "./local-docker-ops.js";
import { readLocalTokenFile, tokenFileOf, type LocalDeploymentRecord } from "./local-record.js";
import { isDeploymentName } from "./protocol.js";

/** What the count read sends its one request with (fetch, or a stand-in in tests). */
export type LocalRunsFetch = (url: string, init: RequestInit) => Promise<Response>;

const READ_TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 64 * 1024;

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES) { await reader.cancel().catch(() => undefined); return undefined; }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return undefined; }
}

/**
 * Whether `name`'s token file sits in the project's own deployment directory: the real path of the file's directory is the real
 * path of the project root joined with .omega/deploy/local/<name>, or under it. A symlinked directory on the way (<name>,
 * local/, deploy/ or .omega/) that resolves anywhere else, a name outside the deployment name pattern, or a path that does not
 * resolve is false. Only directories are resolved here; the token file itself is not opened.
 */
function tokenDirectoryContained(projectRoot: string, name: string): boolean {
  if (!isDeploymentName(name)) return false;
  try {
    const own = path.join(realpathSync(projectRoot), ".omega", "deploy", "local", name);
    const actual = realpathSync(path.dirname(tokenFileOf(projectRoot, name)));
    return actual === own || actual.startsWith(own + path.sep);
  } catch { return false; }
}

/**
 * The run count the server on 127.0.0.1:`port` answers for the deployment token in `name`'s token file: its run list's `total`,
 * a whole number from 0. Undefined when the port is not a port or the token file's directory resolves outside the project's
 * .omega/deploy/local/<name> (no token file is opened then), the token file is missing or unreadable, the request fails, or the
 * reply is not a 200 run list page with a whole-number total.
 */
export async function readRuntimeRunCount(projectRoot: string, name: string, port: unknown, fetcher: LocalRunsFetch = fetch): Promise<number | undefined> {
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65_535) return undefined;
  if (!tokenDirectoryContained(projectRoot, name)) return undefined;
  let token: string;
  try { token = (readLocalTokenFile(projectRoot, name) ?? "").trim(); } catch { return undefined; }
  if (token === "" || /[\r\n]/u.test(token)) return undefined;
  try {
    const response = await fetcher(`http://127.0.0.1:${port}/studio/v1/runs?limit=1`, {
      method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(READ_TIMEOUT_MS)
    });
    if (response.status !== 200) { void response.body?.cancel().catch(() => undefined); return undefined; }
    const reply = await boundedJson(response);
    if (typeof reply !== "object" || reply === null || Array.isArray(reply) || !Object.hasOwn(reply, "total")) return undefined;
    const total: unknown = Reflect.get(reply, "total");
    return typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? total : undefined;
  } catch { return undefined; }
}

/**
 * A live record's run count, read only through the deploy gate: the live boot proven this deployment's container, its serve
 * port published exactly on 127.0.0.1 by a local Docker daemon. Undefined when any check fails (no token file is opened then)
 * or the read itself reads no count.
 */
export async function liveRunCount(docker: DockerRunner, root: string, name: string, record: LocalDeploymentRecord,
  fetcher?: LocalRunsFetch): Promise<number | undefined> {
  try {
    const boot = await liveLoopbackBoot(docker, root, name, record);
    if (boot === undefined || !await loopbackBearerGate(docker, boot.id, boot.port)) return undefined;
    return await readRuntimeRunCount(root, name, boot.port, fetcher);
  } catch { return undefined; }
}
