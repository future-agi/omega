// The info answer through the real serve front: the caller is the one the front authenticated (project authorization file user,
// or the deployment token), and a client-sent x-omega-actor or x-omega-auth-user changes nothing.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-info-caller-deployment-token-000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(withAuth = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "info-caller-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [], ...(withAuth ? { auth: { path: "./auth.mjs:auth" } } : {}) }));
  await writeFile(path.join(dir, "auth.mjs"), `
    const users = {
      "ada-cred": { kind: "user", id: "ada", attributes: { name: "Ada Lovelace", permissions: ["runs:read"] } },
      "plain-cred": { kind: "user", id: "plain" }
    };
    export const auth = {
      authenticate: ({ headers }) => users[String(headers.authorization ?? "").replace(/^Bearer /, "")] ?? null,
      auth: { "*": () => ({ allow: true }) }
    };
  `);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" } });
  cleanups.push(() => server.close());
  const as = (credential: string, extra: Record<string, string> = {}) => new StudioClient({ baseUrl: server.url, token: credential,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(extra)) headers.set(name, value);
      return fetch(input, { ...init, headers });
    } });
  return { as };
}

describe("the caller the serve front reports in info", () => {
  it("names a project user by the display name the authorization file gives, else by id", async () => {
    const { as } = await serve();
    expect((await as("ada-cred").info() as { caller?: unknown }).caller).toMatchObject({ name: "Ada Lovelace", kind: "user" });
    expect((await as("plain-cred").info() as { caller?: unknown }).caller).toMatchObject({ name: "plain", kind: "user", unnamed: true });
  }, 60_000);
  it("names the deployment token as a key when no project authorization file is declared", async () => {
    const { as } = await serve(false);
    expect((await as(TOKEN).info() as { caller?: { kind: string } }).caller?.kind).toBe("key");
  }, 60_000);
  it("ignores an actor or user a client sends itself", async () => {
    const { as } = await serve();
    const spoof = Buffer.from(JSON.stringify({ identity: "mallory", permissions: [], display: { name: "Mallory" } })).toString("base64url");
    const answer = await as("ada-cred", { "x-omega-actor": "user:mallory", "x-omega-auth-user": spoof }).info() as { caller?: unknown };
    expect(answer.caller).toMatchObject({ name: "Ada Lovelace", kind: "user" });
  }, 60_000);
});
