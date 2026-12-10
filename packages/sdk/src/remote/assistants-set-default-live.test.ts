// assistants.setDefault against a real serve whose project auth function refuses the catalog read that follows the POST.
// The default is set, so both clients raise a typed error carrying {entryId, presetId, version}.
import { execFile } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startAgentServer } from "@omega/agent-server";
import { afterEach, expect, it } from "vitest";
import { connect, RemoteAgentError, RemoteDefaultSetError } from "../index.js";

const run = promisify(execFile);
const FIXTURE = fileURLToPath(new URL("../../../agent-server/fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const PYTHON_SRC = fileURLToPath(new URL("../../../../sdks/python/omega_client/src", import.meta.url));
const TOKEN = "synthetic-set-default-live-token-0000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { assistants: request => request.principal.id === 'blind' && request.operationId === 'listPresets'
      ? { allow: false, status: 403, reason: 'No catalog read.' } : { allow: true } }
  };
`;

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "set-default-live-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const created = await connect(server.url, { token: TOKEN }).assistants.create("greet", { name: "Greeter", config: {} } as never);
  return { url: server.url, presetId: created.id };
}

it("a refused catalog read after the POST raises a typed error with the default that was set (TypeScript)", { timeout: 60_000 }, async () => {
  const { url, presetId } = await serve();
  const blind = connect(url, { token: TOKEN, defaultHeaders: { "x-fixture-user": "blind" } });
  const error = await blind.assistants.setDefault("greet", presetId).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(RemoteDefaultSetError);
  expect(error).toBeInstanceOf(RemoteAgentError);
  const typed = error as RemoteDefaultSetError;
  expect(typed.result).toEqual({ entryId: "greet", presetId, version: 1 });
  expect(typed.status).toBe(403);
  expect(typed.code).toBe("default_set_read_failed");
  const sighted = await connect(url, { token: TOKEN }).assistants.list("greet");
  expect(sighted.defaultPresetId).toBe(presetId);
});

it("the same refusal raises the typed error in the Python client", { timeout: 60_000 }, async () => {
  const { url, presetId } = await serve();
  const script = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(PYTHON_SRC)})`,
    "from omega_client import Client, RemoteAgentError, RemoteDefaultSetError",
    `client = Client(${JSON.stringify(url)}, ${JSON.stringify(TOKEN)}, headers={"x-fixture-user": "blind"})`,
    "try:",
    `    client.assistants.set_default("greet", ${JSON.stringify(presetId)})`,
    "    print(json.dumps({'raised': False}))",
    "except RemoteDefaultSetError as error:",
    "    print(json.dumps({'raised': True, 'base': isinstance(error, RemoteAgentError), 'result': error.result, 'status': error.status, 'code': error.code}))"
  ].join("\n");
  const { stdout } = await run("python3", ["-I", "-c", script], { timeout: 30_000 });
  expect(JSON.parse(stdout)).toEqual({ raised: true, base: true, result: { entryId: "greet", presetId, version: 1 }, status: 403, code: "default_set_read_failed" });
});

// The serve front cannot filter a preset list (a filtered list is refused), so a gateway in front of it plays the policy filter:
// it forwards every request and removes the hidden preset from the list answer.
async function gateway(upstream: string, hiddenId: string, onList?: () => void): Promise<string> {
  const target = new URL(upstream);
  const server = createServer((req, res) => {
    if (onList !== undefined && req.method === "GET" && /\/presets$/.test((req.url ?? "").split("?")[0]!)) { onList(); return; } // the catalog read never answers
    const forward = httpRequest({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        let body = Buffer.concat(chunks);
        const headers = { ...answer.headers };
        if (req.method === "GET" && /\/presets$/.test((req.url ?? "").split("?")[0]!) && answer.statusCode === 200) {
          const catalog = JSON.parse(body.toString("utf8")) as { presets: Array<{ id: string }> };
          body = Buffer.from(JSON.stringify({ ...catalog, presets: catalog.presets.filter((preset) => preset.id !== hiddenId) }));
          headers["content-length"] = String(body.length);
        }
        res.writeHead(answer.statusCode ?? 502, headers);
        res.end(body);
      });
    });
    req.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it("a catalog read that succeeds without the preset that was set raises the typed error (TypeScript)", { timeout: 60_000 }, async () => {
  const { url, presetId } = await serve();
  const filtered = connect(await gateway(url, presetId), { token: TOKEN });
  const error = await filtered.assistants.setDefault("greet", presetId).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(RemoteDefaultSetError);
  const typed = error as RemoteDefaultSetError;
  expect(typed.result).toEqual({ entryId: "greet", presetId, version: 1 });
  expect(typed.status).toBe(200);
  expect(typed.code).toBe("default_set_read_failed");
  expect(typed.cause).toBeUndefined();
  expect(JSON.stringify(typed.details ?? null)).not.toContain("presets");
  // Clearing the default names no preset, so a filtered catalog is returned as it is.
  const cleared = await filtered.assistants.setDefault("greet", null);
  expect(cleared.presets).toEqual([]);
});

it("the same filtered catalog raises the typed error in the Python client", { timeout: 60_000 }, async () => {
  const { url, presetId } = await serve();
  const script = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(PYTHON_SRC)})`,
    "from omega_client import Client, RemoteDefaultSetError",
    `client = Client(${JSON.stringify(await gateway(url, presetId))}, ${JSON.stringify(TOKEN)})`,
    "try:",
    `    client.assistants.set_default("greet", ${JSON.stringify(presetId)})`,
    "    print(json.dumps({'raised': False}))",
    "except RemoteDefaultSetError as error:",
    "    print(json.dumps({'raised': True, 'result': error.result, 'status': error.status, 'code': error.code, 'cause': error.__cause__ is None}))"
  ].join("\n");
  const { stdout } = await run("python3", ["-I", "-c", script], { timeout: 30_000 });
  expect(JSON.parse(stdout)).toEqual({ raised: true, result: { entryId: "greet", presetId, version: 1 }, status: 200, code: "default_set_read_failed", cause: true });
});

it("a caller who aborts during the follow-up read gets the typed error with the abort as its cause (TypeScript)", { timeout: 60_000 }, async () => {
  const { url, presetId } = await serve();
  const controller = new AbortController();
  const client = connect(await gateway(url, presetId, () => controller.abort()), { token: TOKEN });
  const error = await client.assistants.setDefault("greet", presetId, { signal: controller.signal }).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(RemoteDefaultSetError);
  const typed = error as RemoteDefaultSetError;
  expect(typed.result).toEqual({ entryId: "greet", presetId, version: 1 });
  expect(typed.code).toBe("default_set_read_failed");
  expect(typed.cause).toBeDefined();
  expect((typed.cause as Error).name).toBe("AbortError");
  expect(typed.message).toMatch(/default preset is set/);
  expect(typed.message).toMatch(/aborted/);
  const sighted = await connect(url, { token: TOKEN }).assistants.list("greet");
  expect(sighted.defaultPresetId).toBe(presetId);
});
