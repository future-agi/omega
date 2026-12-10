// Known issues, "Deploy and self-hosting": each test asserts what the code does today. Its name says
// what a user should expect instead, then what happens today; a fixed issue asserts the fixed behaviour.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
  createCapabilityRegistryHttpHandler,
  createInMemoryCapabilityRegistry,
  createMcpToolServer,
  createTenantLeasePostgresStore,
  serveMcpHttp,
  tool
} from "@omega/core";

const REPO = resolve(import.meta.dirname, "../../../..");

test("fixed: the Postgres lease store keeps the password out of psql's arguments and its error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-known-issues-psql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A stand-in for psql that records its arguments and fails, as a real psql does when the server is down.
  const argvFile = join(dir, "argv.txt");
  const psql = join(dir, "psql");
  writeFileSync(psql, `#!/bin/sh\necho "$@" > "${argvFile}"\necho "pw=$PGPASSWORD" >> "${argvFile}"\necho "could not connect" >&2\nexit 2\n`);
  chmodSync(psql, 0o755);

  const connectionString = "postgres://omega:s3cret-password@db.internal:5432/leases";
  assert.throws(
    () => createTenantLeasePostgresStore({ connectionString, psqlCommand: psql }),
    (error: Error) => !error.message.includes("s3cret-password") && /tenant lease query failed/.test(error.message)
  );
  const recorded = readFileSync(argvFile, "utf8");
  assert.match(recorded, /--dbname postgres:\/\/omega@db\.internal:5432\/leases/);
  assert.match(recorded, /pw=s3cret-password/, "the password reaches psql through PGPASSWORD");
});

// Fixed: the compose file's build context is the repository root, so its Dockerfile path resolves, and
// the Dockerfile's own `<dockerfile>.dockerignore` (written for a repository-root context) trims it.
test("the multinode compose file builds its image from the repository root", () => {
  const composeFile = join(REPO, "examples/multinode/deploy/docker-compose.yml");
  const compose = readFileSync(composeFile, "utf8");
  const context = /^\s*context:\s*(\S+)\s*$/m.exec(compose)![1]!;
  const dockerfile = /^\s*dockerfile:\s*(\S+)\s*$/m.exec(compose)![1]!;
  assert.equal(resolve(dirname(composeFile), context), REPO);
  const resolved = resolve(dirname(composeFile), context, dockerfile);
  assert.equal(resolved, join(REPO, "examples/multinode/deploy/Dockerfile"));
  assert.equal(existsSync(resolved), true);
  assert.equal(existsSync(`${resolved}.dockerignore`), true);
});

// "Most open-source servers do not authenticate callers": the MCP server is the exception, but only
// with `authToken`, and over plain HTTP.
test("partly fixed: serveMcpHttp checks a bearer token when given authToken, refuses other hosts without one, and speaks plain HTTP", async (t) => {
  const ping = tool({
    name: "ping",
    description: "Answers pong.",
    inputSchema: {},
    annotations: { readOnly: true, risk: "low" },
    execute: () => "pong"
  });
  const server = createMcpToolServer({ tools: [ping] });
  const list = (url: string, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });

  // Without authToken, any caller that reaches the loopback address is served.
  const open = await serveMcpHttp(server);
  t.after(() => open.close());
  assert.match(open.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal((await list(open.url)).status, 200);

  // With authToken, a request needs `Authorization: Bearer <token>`.
  const guarded = await serveMcpHttp(server, { authToken: "known-issues-token" });
  t.after(() => guarded.close());
  assert.match(guarded.url, /^http:\/\//);
  const anonymous = await list(guarded.url);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("www-authenticate"), "Bearer");
  assert.equal((await list(guarded.url, { authorization: "Bearer wrong-token" })).status, 401);
  assert.equal((await list(guarded.url, { authorization: "Bearer known-issues-token" })).status, 200);

  // Without a token, a host other than loopback is refused before it listens.
  await assert.rejects(serveMcpHttp(server, { host: "0.0.0.0" }), /host 0\.0\.0\.0 is reachable from other machines; pass authToken/);
  // An empty token is refused too: it would match a request with no Authorization header.
  await assert.rejects(serveMcpHttp(server, { authToken: "" }), /authToken is empty/);
});

// The entry "Most open-source servers do not authenticate callers" is narrowed to what is left (KI-101): the servers that
// listen beyond loopback authenticate or refuse, and the setup line is one fixed sentence.
test("fixed: serveMcpHttp refuses a non-loopback host without a token with one setup sentence", async () => {
  const server = createMcpToolServer({ tools: [] });
  await assert.rejects(
    serveMcpHttp(server, { host: "0.0.0.0" }),
    /host 0\.0\.0\.0 is reachable from other machines; pass authToken \(a secret held in an environment variable; omega mcp serve --http takes it as --auth-token-env <VAR>\)\./
  );
  // Loopback without a token stays allowed: that is the documented one-host rule, and the entry says so.
  const loopback = await serveMcpHttp(server);
  await loopback.close();
});

test("fixed: the multinode reference node refuses a non-loopback bind without a token, and answers a wrong token with 401", async (t) => {
  const { spawn, spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "omega-known-issues-node-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(REPO, "examples/multinode/node.mjs");
  const env = { PATH: process.env["PATH"] ?? "", OMEGA_NODE_ID: "ki101", OMEGA_PORT: "0", OMEGA_LEASE_SQLITE: join(dir, "lease.db"), OMEGA_STATE_DIR: join(dir, "state") };
  const open = spawnSync(process.execPath, [script], { env: { ...env, OMEGA_BIND_HOST: "0.0.0.0" }, encoding: "utf8", timeout: 20_000 });
  assert.equal(open.status, 2);
  assert.match(open.stderr, /OMEGA_NODE_TOKEN is required when OMEGA_BIND_HOST is not loopback/);
  const child = spawn(process.execPath, [script], { env: { ...env, OMEGA_NODE_TOKEN: "ki101-fixture-token" }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const port = await new Promise<number>((resolvePort, reject) => {
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); const match = /"port":(\d+)/.exec(text); if (match) resolvePort(Number(match[1])); });
    child.once("exit", () => reject(new Error(`node exited: ${text}`)));
  });
  const owned = (authorization?: string) => fetch(`http://127.0.0.1:${port}/owned`, { headers: authorization === undefined ? {} : { authorization } });
  assert.equal((await owned()).status, 401);
  assert.equal((await owned("Bearer wrong-token")).status, 401);
  assert.equal((await owned("Bearer ki101-fixture-token")).status, 200);
});

test("the known-issues entry says what is left: loopback without a token, plain HTTP, and omega web's remote bind", () => {
  const page = readFileSync(join(REPO, "docs/public-docs/help/known-issues.md"), "utf8");
  const start = page.indexOf("### Some open-source servers listen over plain HTTP");
  assert.ok(start >= 0, "the entry is narrowed and renamed");
  const entry = page.slice(start, page.indexOf("\n### ", start + 5));
  for (const claim of [
    "refuse to listen beyond loopback without a bearer token",
    "answers only the Telegram user id you allow",
    "Loopback without a token stays open",
    "`--allow-remote`"
  ]) assert.ok(entry.includes(claim), `the entry says: ${claim}`);
  assert.equal(page.includes("the multinode reference node has no authentication or TLS"), false);
});

// The fleet handlers check the tenant: authorize names it, and a handler serves one tenant's object to that tenant only.
test("the fleet handlers check the tenant: a token alone starts no handler, and each tenant reaches only its own registry", async () => {
  assert.throws(() => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry()), /refusing to start without a caller check/);
  // A token names no tenant, so it no longer starts a handler by itself.
  assert.throws(
    () => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: "shared-token" }),
    /requires `authorize`, which returns \{ tenantId \}/
  );
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const publish = { name: "acme-pricing", kind: "tool", payload: "acme only", authorNode: "acme" };
  const tenants = new Map([["Bearer acme-key", "acme"], ["Bearer globex-key", "globex"]]);
  const authorize = (req: { headers?: Readonly<Record<string, string>> }) => {
    const headers: Readonly<Record<string, string>> = req.headers ?? {};
    const tenantId = Object.hasOwn(headers, "authorization") ? tenants.get(headers["authorization"]!) : undefined;
    return tenantId === undefined ? false : { tenantId };
  };
  const list = (handler: ReturnType<typeof createCapabilityRegistryHttpHandler>, key: string) =>
    handler({ method: "POST", path: "/capability/list", body: {}, headers: bearer(key) });

  // One registry per tenant: globex reads its own, and never acme's.
  const registries = new Map<string, ReturnType<typeof createInMemoryCapabilityRegistry>>();
  const perTenant = createCapabilityRegistryHttpHandler(
    (tenantId) => {
      const registry = registries.get(tenantId) ?? createInMemoryCapabilityRegistry();
      registries.set(tenantId, registry);
      return registry;
    },
    { authorize }
  );
  await perTenant({ method: "POST", path: "/capability/publish", body: publish, headers: bearer("acme-key") });
  assert.deepEqual((await list(perTenant, "acme-key")).body, [{ ...publish, id: "cap-1", fitness: 0, adoptions: 0 }]);
  assert.deepEqual(await list(perTenant, "globex-key"), { status: 200, body: [] });
  assert.equal(registries.get("acme")?.size(), 1);
  assert.equal(registries.get("globex")?.size(), 0);

  // One registry for acme only: globex's caller is refused, and acme's registry is untouched.
  const acmeOnly = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { authorize, tenantId: "acme" });
  await acmeOnly({ method: "POST", path: "/capability/publish", body: publish, headers: bearer("acme-key") });
  const intruder = await list(acmeOnly, "globex-key");
  assert.equal(intruder.status, 403);
  assert.doesNotMatch(JSON.stringify(intruder.body), /acme|globex/);
  assert.equal((await list(acmeOnly, "acme-key")).status, 200);
  // A caller authorize does not know gets 401.
  assert.equal((await list(acmeOnly, "nobody")).status, 401);
});
