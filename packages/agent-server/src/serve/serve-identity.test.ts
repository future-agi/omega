// `omega serve` describes itself: /info names `omega serve` and the deployment and revision a deploy stamped;
// the OpenAPI document and /docs it serves are worded for a deployment's bearer token and never say "omega dev";
// both stay without --studio. The real agent server (front server, Studio, worker process) on the serve fixture.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countStudioOperations, STUDIO_OPERATIONS, studioMountedOperations } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const handles: AgentServerHandle[] = [];
let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-identity-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function serve(env: NodeJS.ProcessEnv, studio = false) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, `${handles.length}.sqlite`), env, studio });
  handles.push(handle);
  return { handle, token, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe("omega serve describes itself", () => {
  it("/info says omega serve with the deployment name and revision a deploy stamped; /health agrees", async () => {
    const { handle, client } = await serve({ ...process.env, OMEGA_DEPLOY_NAME: "support-bot", OMEGA_DEPLOY_REVISION: "7" });
    const info = await client.info();
    expect(info.server.name).toBe("omega serve");
    expect(info.deployment).toEqual({ name: "support-bot", revision: 7 });
    expect(info.docs).toEqual({ openapi: "/studio/v1/openapi.json", html: "/docs" });
    expect(await (await fetch(`${handle.url}/health`)).json()).toMatchObject({ deployment: { name: "support-bot", revision: 7 } });
  });

  it("started by hand (no deploy stamp), /info still says omega serve, with no deployment", async () => {
    const env = { ...process.env };
    delete env.OMEGA_DEPLOY_NAME;
    delete env.OMEGA_DEPLOY_REVISION;
    const { client } = await serve(env);
    const info = await client.info();
    expect(info.server.name).toBe("omega serve");
    expect(info.deployment).toBeNull();
  });

  it("with --no-studio the OpenAPI document and /docs answer 200 with no token, and neither says omega dev", async () => {
    const { handle } = await serve({ ...process.env, OMEGA_DEPLOY_NAME: "support-bot", OMEGA_DEPLOY_REVISION: "7", OMEGA_SERVE_NO_STUDIO: "1" });
    const document = await fetch(`${handle.url}/studio/v1/openapi.json`);
    expect(document.status).toBe(200);
    const text = await document.text();
    expect(text).not.toMatch(/omega dev/i);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(countStudioOperations(parsed)).toBe(STUDIO_OPERATIONS.length + studioMountedOperations().length);
    expect(countStudioOperations(parsed)).toBeGreaterThanOrEqual(52);
    expect((parsed.info as { description: string }).description).toContain("deployment `support-bot`, revision r7");
    const docs = await fetch(`${handle.url}/docs`);
    expect(docs.status).toBe(200);
    const page = await docs.text();
    expect(page).toContain("<html");
    expect(page).not.toMatch(/omega dev/i);
    expect(page).toContain("No valid bearer token");
    // The page itself stays off without --studio.
    expect((await fetch(`${handle.url}/`)).status).toBe(401);
  });

  it("the document's /info schema accepts the /info this server answers (the shape a client checks)", async () => {
    const { handle, client } = await serve({ ...process.env, OMEGA_DEPLOY_NAME: "support-bot", OMEGA_DEPLOY_REVISION: "7" });
    const { validateStudioJsonSchema } = await import("@omega/studio-protocol");
    const document = await (await fetch(`${handle.url}/studio/v1/openapi.json`)).json() as Record<string, unknown>;
    const violations = validateStudioJsonSchema({ $ref: "#/components/schemas/StudioInfo" }, await client.info(), document);
    expect(violations).toEqual([]);
  });
});
