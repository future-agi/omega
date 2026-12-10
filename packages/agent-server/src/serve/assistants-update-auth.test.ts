// PATCH /studio/v1/presets/{presetId} on omega serve is an assistants:update, the same as a new version: a caller
// allowed assistants:read but not assistants:update is refused with 403 before anything is written.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient, StudioClientError, type StudioPreset } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-runtime", import.meta.url));
let dir: string;
let handle: AgentServerHandle;
let client: StudioClient;
let allowUpdate = true;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-assistants-update-"));
  const token = mintServeToken();
  handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"),
    env: { ...process.env, OMEGA_DEPLOY_NAME: "assistants", OMEGA_DEPLOY_REVISION: "3" },
    auth: { "assistants:update": () => allowUpdate ? { allow: true } : { allow: false, status: 403, reason: "No assistant updates." } }
  });
  client = new StudioClient({ baseUrl: handle.url, token });
});
afterAll(async () => { await handle?.close(); await rm(dir, { recursive: true, force: true }); });

it("a caller allowed assistants:read but not assistants:update gets 403 and the preset is unchanged", async () => {
  const preset = await client.createPreset("assistant", { name: "Ada", config: { instructions: "Persona: Ada." } });
  const patched = await client.updatePreset(preset.id, { name: "Ada 2" });
  expect(patched.name).toBe("Ada 2");
  allowUpdate = false;
  try {
    const refused = await client.updatePreset(preset.id, { name: "Ada 3" }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioClientError);
    expect((refused as StudioClientError).status).toBe(403);
    const versionRefused = await client.createPresetVersion(preset.id, { config: { instructions: "Persona: Bo." } }).then(() => undefined, (error: unknown) => error);
    expect((versionRefused as StudioClientError).status).toBe(403);
    const read: StudioPreset = await client.preset(preset.id);
    expect(read).toMatchObject({ name: "Ada 2", latestVersion: 1 });
  } finally { allowUpdate = true; }
});
