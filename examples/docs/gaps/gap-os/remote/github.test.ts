// GitHub App access, keyless: the real App provider signs an RS256 JWT with a freshly generated key,
// a fake GitHub API checks it, the real secret broker and managed sandbox inject the minted token
// into one command, and the real pull-request port opens a draft.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGitHubAppProvider } from "@omega/core";
import { INSTALLATION_TOKEN, withFakeGitHub } from "./fake-github.ts";
import { main as output } from "./github-output.ts";
import { main } from "./github.ts";

export const EXPECTED = [
  "in the sandbox: GITHUB_TOKEN: 36 chars",
  "token for acme/payroll: repo_not_connected",
  "pull request: #17 https://github.com/acme/web/pull/17",
  "mint audit: minted acme/web 36 chars; denied acme/payroll repo_not_connected; minted acme/web 36 chars"
];

test("a scoped token reaches one sandboxed command, and the pull request is a draft", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, calls } = await withFakeGitHub(main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  const mint = calls.find((call) => call.path === "/app/installations/4242/access_tokens");
  assert.deepEqual(mint?.body, { repositories: ["web"], repository_ids: [99] }, "scoped to one repository");
  const pull = calls.find((call) => call.path === "/repos/acme/web/pulls");
  assert.equal(pull?.body.draft, true);
  assert.equal(pull?.authorization, `token ${INSTALLATION_TOKEN}`);
  const everything = JSON.stringify([result.audit, result.secretAudit]);
  assert.ok(!everything.includes(INSTALLATION_TOKEN), "no audit holds the token");
  assert.equal(INSTALLATION_TOKEN.length, 36);
});

test("with no App key every mint is refused as not configured", async () => {
  const github = createGitHubAppProvider({ connectedRepos: [] });
  assert.equal(github.isConfigured(), false);
  assert.deepEqual(await github.mintScopedToken({ owner: "acme", repo: "web" }), {
    ok: false,
    reason: "github_not_configured"
  });
});

test("a key GitHub does not accept is mint_failed, and a remote that is not GitHub is invalid_target", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { createGitHubPullRequestPort } = await import("@omega/core");
  const { result } = await withFakeGitHub(async () => {
    const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const github = createGitHubAppProvider({
      credentials: { appId: "123456", privateKeyPem: otherKey.export({ type: "pkcs8", format: "pem" }).toString() },
      connectedRepos: [{ installationId: "4242", owner: "acme", repo: "web" }]
    });
    const minted = await github.mintScopedToken({ owner: "acme", repo: "web" });
    const pr = await createGitHubPullRequestPort(github).openDraftPullRequest({
      remoteUrl: "https://gitlab.example.com/acme/web.git",
      title: "x",
      head: "a",
      base: "main"
    });
    return { minted, pr };
  });
  assert.deepEqual(result.minted, { ok: false, reason: "mint_failed" });
  assert.deepEqual(result.pr, { ok: false, reason: "invalid_target" });
});

test("a refused pull request is mint_failed, and a failed mint denies the sandbox its token", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const core = await import("@omega/core");
  const { result } = await withFakeGitHub(async () => {
    const github = createGitHubAppProvider({
      credentials: { appId: "123456", privateKeyPem: process.env.GITHUB_APP_PRIVATE_KEY ?? "" },
      connectedRepos: [{ installationId: "4242", owner: "acme", repo: "web" }]
    });
    return core.createGitHubPullRequestPort(github).openDraftPullRequest({
      owner: "acme", repo: "web", title: "x", head: "no-such-branch", base: "main"
    });
  });
  assert.deepEqual(result, { ok: false, reason: "mint_failed" });

  const unconfigured = createGitHubAppProvider({ connectedRepos: [] });
  const broker = core.createSecretBroker({ source: unconfigured.secretSourceFor({ owner: "acme", repo: "web" }) });
  broker.grant({ key: "GITHUB_TOKEN", scope: { kind: "label", label: "fix" }, reason: "push" });
  const root = await mkdtemp(join(tmpdir(), "omega-no-token-"));
  try {
    const sandboxes = core.createManagedSandbox({
      provider: core.createLocalSandboxProvider({ baseDir: root }),
      artifacts: core.createArtifactFs({ root: join(root, "artifacts") }),
      secretBroker: broker
    });
    await sandboxes.allocate({ id: "s", label: "fix" });
    await assert.rejects(() => sandboxes.exec("s", { command: "true", secretKeys: ["GITHUB_TOKEN"] }),
      (error: unknown) => (error as { code?: string }).code === "secret_denied");
    assert.equal(broker.audit().at(-1)?.reason, "no_value");
    await sandboxes.destroy("s");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
