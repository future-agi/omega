// One server-local deployment slot; worker reloads do not replace it.
import { randomUUID } from "node:crypto";
import { StudioProtocolError, type StudioDeploy, type StudioDeployPhase, type StudioDeploySnapshot } from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";

const PHASES: Readonly<Record<StudioDeployPhase, string>> = {
  bundling: "Bundling project",
  building: "Building image",
  starting: "Starting deployment",
  health: "Checking health"
};

function localAddress(value: string): string | null {
  if (!/^(?:https:\/\/[^\s\\/?#@\u0000-\u001f\u007f-\u009f]+(?:\/[^\s\\?#@\u0000-\u001f\u007f-\u009f]*)?|http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?)$/u.test(value)) return null;
  try { new URL(value); return value; } catch { return null; }
}
export function createStudioDeploy(run?: StudioDeploy, target?: "self-hosted") {
  let accessToken: string | undefined;
  let closed = false;
  let current: StudioDeploySnapshot = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
  const read = (): StudioDeploySnapshot => ({ ...current, ...(target === undefined ? {} : { target }), logs: [...current.logs] });
  return {
    get available() { return !closed && run !== undefined; },
    read,
    token(attempt: string, attemptId: string): string {
      if (closed || current.state !== "succeeded" || attempt !== String(current.attempt) || !attemptId || attemptId !== current.attemptId || accessToken === undefined) {
        throw new StudioProtocolError("invalid_request", "Deployment token unavailable for this attempt.", 403);
      }
      return accessToken;
    },
    // Closing the server cannot cancel external work already requested through the CLI.
    close: () => { closed = true; accessToken = undefined; },
    start(): StudioDeploySnapshot {
      if (closed || run === undefined) throw new StudioProtocolError("invalid_request", "Deployment is unavailable here.", 403);
      if (current.state === "running") throw new StudioProtocolError("invalid_request", "A deployment is already running.", 409);
      accessToken = undefined;
      const attempt = current.attempt + 1, attemptId = randomUUID();
      current = { attempt, attemptId, version: current.version + 1, state: "running", logs: [], url: null };
      let url: string | null = null;
      const active = () => !closed && current.attemptId === attemptId && current.state === "running";
      const finish = (code: number) => {
        if (!active()) return;
        if (code !== 0) accessToken = undefined;
        current = {
          ...current, version: current.version + 1,
          state: code === 0 ? "succeeded" : "failed", url: code === 0 ? url : null
        };
      };
      void Promise.resolve().then(() => run((event) => {
        if (!active()) return;
        if ("phase" in event && Object.hasOwn(PHASES, event.phase)) {
          current = { ...current, version: current.version + 1, logs: [...current.logs, PHASES[event.phase]].slice(-200) };
        } else if ("accessToken" in event && event.accessToken.length > 0) {
          accessToken = event.accessToken;
        } else if (Object.hasOwn(event, "url")) {
          url = localAddress((event as { readonly url: string }).url);
        }
      })).then(finish, () => finish(1));
      return read();
    }
  };
}

/** Why a running deployment cannot start a deploy or hand out a token: it holds no Docker or control-plane credentials. */
const SERVE_DEPLOY_UNAVAILABLE = "A running deployment cannot deploy itself: it has no Docker or control-plane credentials. Run omega deploy from your project.";
/** Why omega serve started for a project (its identity names no deployment) does not deploy it, and what does. */
const SERVE_PROJECT_DEPLOY_UNAVAILABLE = "omega serve does not deploy this project: run omega deploy --local-docker in its folder. Deployments… lists its local deployments.";
/** The 409 under omega serve: a deployment's own server says it cannot deploy itself; serve for a project names the command. */
function deployUnavailableUnderServe(state: StudioRouteContext["state"]): StudioProtocolError {
  const deployment = state.identity.deployment;
  return new StudioProtocolError("deploy_unavailable", deployment === undefined || deployment === null ? SERVE_PROJECT_DEPLOY_UNAVAILABLE : SERVE_DEPLOY_UNAVAILABLE, 409);
}

async function handleDeploy({ state, req, reply }: StudioRouteContext): Promise<void> {
  // Under omega serve nothing deploys from inside the deployment: the status reads the (always idle) slot, a start is a 409 with the setup sentence.
  if (state.identity.mode === "serve") {
    if (req.method === "GET") { reply.json(200, state.deploy.read()); return; }
    throw deployUnavailableUnderServe(state);
  }
  if (state.identity.mode !== "dev" || !state.deploy.available) throw new StudioProtocolError("invalid_request", "Deployment is unavailable here.", 403);
  if (req.method === "GET") { reply.json(200, state.deploy.read()); return; }
  const raw = await readBody(req, Math.min(1024, state.maxBodyBytes));
  const body = parseJsonBody(raw);
  if (!raw.trim() || typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length !== 0) {
    throw new StudioProtocolError("invalid_request", "Deployment requires an empty JSON object.", 400);
  }
  reply.json(202, state.deploy.start());
}
async function handleDeployToken({ state, req, res, url, reply }: StudioRouteContext): Promise<void> {
  res.setHeader("cache-control", "no-store"); res.setHeader("pragma", "no-cache");
  if (state.identity.mode === "serve") throw deployUnavailableUnderServe(state);
  const host = Object.hasOwn(req.headers, "host") ? req.headers.host : undefined;
  if (state.identity.mode !== "dev" || !state.deploy.available ||
    (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) || url.searchParams.getAll("attempt").length !== 1 || url.searchParams.getAll("attemptId").length !== 1) {
    throw new StudioProtocolError("invalid_request", "Deployment token unavailable for this attempt.", 403);
  }
  const token = state.deploy.token(url.searchParams.get("attempt")!, url.searchParams.get("attemptId")!);
  // Preserve normal redaction; refuse an unusable redacted credential rather than bypass it.
  if (reply.redact(JSON.stringify(token)) !== JSON.stringify(token)) throw new StudioProtocolError("invalid_request", "Deployment token unavailable for this attempt.", 403);
  reply.json(200, { token });
}
export const deployRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/deploy/token", group: "api", operationId: "getDeployToken", handle: handleDeployToken },
  { method: "GET", path: "/studio/v1/deploy", group: "api", operationId: "getDeploy", handle: handleDeploy },
  { method: "POST", path: "/studio/v1/deploy", group: "api", operationId: "startDeploy", handle: handleDeploy }
];
