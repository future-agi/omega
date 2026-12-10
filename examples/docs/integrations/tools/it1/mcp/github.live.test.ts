// The page's two GitHub examples against GitHub itself, not the stand-in on 127.0.0.1. The docs runner
// skips every live test here: its network guard lets a test reach loopback only. Run it without the
// guard:
//
//   OMEGA_LIVE_MCP=1 node --import tsx --test examples/docs/integrations/tools/it1/mcp/github.live.test.ts
//
// With OMEGA_LIVE_MCP=1 and no token, it checks what needs no account: GitHub's hosted endpoint
// refuses a stand-in token with status 401, and the `github` entry starts GitHub's real image in
// Docker (pull ghcr.io/github/github-mcp-server first), registers its tools, and GitHub refuses the
// call. Set GITHUB_PERSONAL_ACCESS_TOKEN too, and both routes call get_me as you. Without the token
// the keyed tests are skipped as KEY-PENDING.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { getCatalogServer } from "@omega/core";
import { main as viaDocker } from "./github-docker.ts";
import { main as viaHttp } from "./github-remote.ts";

const STAND_IN = "github_pat_11STANDIN0000000000";
const TOKEN = process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? "";
const underDocsRunner = (globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.snippetRunner")] === true;

function dockerAnswers(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

const skipLive = underDocsRunner
  ? "the docs runner allows loopback only; run this file with node --import tsx --test"
  : process.env.OMEGA_LIVE_MCP !== "1" && "set OMEGA_LIVE_MCP=1";
const skipDocker = skipLive || (!dockerAnswers() && "no Docker daemon answered");
const skipKeyed = skipLive || (TOKEN === "" && "KEY-PENDING: set GITHUB_PERSONAL_ACCESS_TOKEN");
const callOptions = {} as never;

// Runs everywhere, the docs runner included: the live tests below reach the routes the page's table names.
test("the live tests reach the catalog's two GitHub routes, the ones the page's table names", () => {
  const remote = getCatalogServer("github-remote")!;
  assert.equal(remote.transport, "http");
  assert.equal(remote.url, "https://api.githubcopilot.com/mcp/");
  const docker = getCatalogServer("github")!;
  assert.equal(docker.command, "docker");
  assert.deepEqual(docker.args, ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"]);
});

test("live: GitHub's hosted endpoint refuses a token it does not know with status 401", { skip: skipLive }, async (t) => {
  t.mock.method(console, "log", () => {});
  await assert.rejects(viaHttp(STAND_IN), /MCP HTTP request failed with status 401/);
});

test("live: the github entry starts GitHub's image, registers its tools, and GitHub refuses the call", { skip: skipDocker }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { github, registry } = await viaDocker(STAND_IN);
  try {
    assert.ok(github.toolNames.length > 10, `only ${github.toolNames.length} tools`);
    assert.ok(github.toolNames.includes("github.get_me"));
    assert.ok(github.toolNames.every((name) => name.startsWith("github.")));
    assert.match(String(log.mock.calls[0]!.arguments[0]), /^registered: .*github\.get_me/);
    assert.equal(registry.get("github.get_me")!.annotations!.risk, "high");
    // The call reached api.github.com, which refused the stand-in token.
    const me = await registry.execute("github.get_me", {}, callOptions);
    assert.equal(me.ok, false);
    assert.match(String(me.error), /api\.github\.com\/user: 401 Bad credentials/);
  } finally {
    await github.client.close?.();
  }
});

test("live, keyed: the hosted endpoint takes the token and get_me answers", { skip: skipKeyed }, async (t) => {
  t.mock.method(console, "log", () => {});
  const { github, registry } = await viaHttp(TOKEN);
  assert.ok(github.toolNames.includes("github.get_me"));
  const me = await registry.execute("github.get_me", {}, callOptions);
  assert.equal(me.ok, true);
  assert.match(JSON.stringify(me.content), /login/);
});

test("live, keyed: GitHub's image in Docker takes the token and get_me answers", { skip: skipKeyed || skipDocker }, async (t) => {
  t.mock.method(console, "log", () => {});
  const { github, registry } = await viaDocker(TOKEN);
  try {
    const me = await registry.execute("github.get_me", {}, callOptions);
    assert.equal(me.ok, true);
    assert.match(JSON.stringify(me.content), /login/);
  } finally {
    await github.client.close?.();
  }
});

