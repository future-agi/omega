// DELETE /studio/v1/deployments/{name}/data through the real front: it is authorized as deployment:delete with the
// decision's own refusal, and a refusal erases nothing and stops nothing. Deterministic fixture, real HTTP and SQLite.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { serveTokenDigest } from "./token.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-erase-deployment-token-0000000000000";
// Erasing is the operator's: the platform's service identity calls it (an app user is refused before any handler, see serve-deployment-control.test.ts).
const PLATFORM = "synthetic-erase-platform-credential-000000000";
const SERVICE = { "x-omega-platform-authorization": `Bearer ${PLATFORM}` };
async function fixture(allowErase: boolean) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "erase-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => null,
      auth: { '*': request => {
        seen.push(request);
        if (request.operationId === 'eraseDeploymentData') return ${allowErase ? "{ allow: true }" : "{ allow: false, status: 403, reason: 'Private refusal details' }"};
        return { allow: true };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "a", entryId: null, name: "a", metadata: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, platformCredentialDigest: serveTokenDigest(PLATFORM),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "erase-dep", OMEGA_DEPLOY_REVISION: "1" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const erase = (name = "erase-dep") => fetch(`${server.url}/studio/v1/deployments/${name}/data`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, ...SERVICE } });
  const state = async () => (await fetch(`${server.url}/studio/v1/deployment/stop`, { headers: { authorization: `Bearer ${TOKEN}`, ...SERVICE } })).json() as Promise<{ stopped: unknown }>;
  const remaining = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list().map((thread) => thread.id); } finally { store.close(); }
  };
  return { erase, seen, state, remaining };
}

it("ERASE-AUTH-ROW: eraseDeploymentData is the deployment resource's delete action", () => {
  expect(serveActionOf("eraseDeploymentData")).toEqual({ resource: "deployment", action: "delete" });
});

it("ERASE-AUTH-REFUSAL-ERASES-AND-STOPS-NOTHING: a caller without deployment:delete gets the handler's 403 and every thread stays", async () => {
  const f = await fixture(false);
  const refused = await f.erase();
  expect(refused.status).toBe(403);
  expect(JSON.stringify(await refused.json())).not.toContain("erase-dep");
  expect(f.seen.filter((request) => request.operationId === "eraseDeploymentData")).toEqual([
    expect.objectContaining({ resource: "deployment", action: "delete", method: "DELETE", pathname: "/studio/v1/deployments/erase-dep/data", principal: { kind: "service" } })
  ]);
  expect(await f.remaining()).toEqual(["a"]);
  expect((await f.state()).stopped).toBeNull();
}, 60_000);

it("ERASE-AUTH-ALLOWED-ERASES: with deployment:delete the deployment's threads go and it stays stopped", async () => {
  const f = await fixture(true);
  const erased = await f.erase();
  expect(erased.status).toBe(200);
  expect(await erased.json()).toEqual({ deploymentId: "erase-dep", threadsDeleted: 1, threadsKept: 0, bridgePostgres: "not_configured" });
  expect(await f.remaining()).toEqual([]);
  expect((await f.state()).stopped).not.toBeNull();
}, 60_000);
