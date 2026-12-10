// The GitHub example's two calls against the REAL GitHub API, with your GitHub App:
//   1. POST /app/installations/{id}/access_tokens: the App's key signs a JWT, and GitHub mints an
//      installation token scoped to one repository. The token reaches one sandboxed command through
//      the secret broker, and that command uses it to read the repository (GET /repos/{owner}/{repo}).
//   2. POST /repos/{owner}/{repo}/pulls: with GITHUB_APP_TEST_HEAD set, a real draft pull request from
//      that branch, which this test then closes. Without it, the call names a branch that does not
//      exist: GitHub answers 422 and the port reports mint_failed, as the page's Limits say. Nothing
//      is created on GitHub in that case.
//
//   OMEGA_DOCS_LIVE=1 GITHUB_APP_ID=... GITHUB_APP_PRIVATE_KEY="$(cat app.pem)" \
//   GITHUB_APP_INSTALLATION_ID=... GITHUB_APP_TEST_REPO=owner/repo \
//   [GITHUB_APP_TEST_HEAD=branch GITHUB_APP_TEST_BASE=main] \
//     node --import tsx --test examples/docs/gaps/gap-os/remote/github.live.test.ts
//
// The App needs read access to the repository's contents and metadata, and read and write access
// to pull requests; GITHUB_APP_PRIVATE_KEY may be the PEM text or the PEM with `\n` escapes. Without
// the four required variables every test here is skipped with KEY-PENDING. GitHub does not charge for
// these calls.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  GITHUB_TOKEN_SECRET_KEY,
  createArtifactFs,
  createGitHubAppProvider,
  createGitHubPullRequestPort,
  createLocalSandboxProvider,
  createManagedSandbox,
  createSecretBroker
} from "@omega/core";
import { networkGuardInstalled } from "@omega/core/testing";

const env = process.env;
const required = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_TEST_REPO"] as const;
const missing = required.filter((name) => (env[name] ?? "") === "");
const skip =
  env.OMEGA_DOCS_LIVE !== "1"
    ? "set OMEGA_DOCS_LIVE=1 to call the GitHub API"
    : missing.length > 0
      ? `KEY-PENDING: set ${missing.join(", ")}`
      : networkGuardInstalled()
        ? "the snippet runner blocks the network; run this file with node --import tsx --test"
        : undefined;

/** Every GitHub API call: method, path and status. Never a header or a body, so never a token. */
const calls: { method: string; path: string; status: number }[] = [];
const recording: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  calls.push({ method: init?.method ?? "GET", path: new URL(String(input instanceof Request ? input.url : input)).pathname, status: response.status });
  return response;
};

test("a real installation token reaches one sandboxed command, and a pull request call reaches GitHub", { skip }, async () => {
  const [owner, repo] = env.GITHUB_APP_TEST_REPO!.split("/") as [string, string];
  const github = createGitHubAppProvider({
    credentials: { appId: env.GITHUB_APP_ID!, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY!.replace(/\\n/g, "\n") },
    connectedRepos: [{ installationId: env.GITHUB_APP_INSTALLATION_ID!, owner, repo }],
    fetch: recording
  });
  const broker = createSecretBroker({ source: github.secretSourceFor({ owner, repo }) });
  broker.grant({ key: GITHUB_TOKEN_SECRET_KEY, scope: { kind: "label", label: "self-improve" }, reason: "read the repository", ttlMs: 10 * 60_000 });

  const root = await mkdtemp(join(tmpdir(), "omega-github-live-"));
  const sandboxes = createManagedSandbox({
    provider: createLocalSandboxProvider({ baseDir: root }),
    artifacts: createArtifactFs({ root: join(root, "artifacts") }),
    secretBroker: broker
  });
  try {
    await sandboxes.allocate({ id: "live-1", label: "self-improve" });
    // The sandboxed command reads the repository with the token it was given, and prints only the
    // status, the repository's name and the token's length.
    const read = await sandboxes.exec("live-1", {
      command: "node",
      args: [
        "-e",
        "(async () => { const r = await fetch(`https://api.github.com/repos/${process.argv[1]}`, { headers: { authorization: `token ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'omega-docs-live-test' } }); const j = await r.json(); console.log(`GET /repos/${process.argv[1]}: ${r.status} ${j.full_name} (token ${process.env.GITHUB_TOKEN?.length ?? 0} chars)`); })()",
        `${owner}/${repo}`
      ],
      secretKeys: [GITHUB_TOKEN_SECRET_KEY]
    });
    process.stdout.write(`in the sandbox: ${read.stdout.trim()}\n`);
    assert.match(read.stdout, new RegExp(`: 200 ${owner}/${repo}`, "i"), read.stderr);

    const other = await github.mintScopedToken({ owner, repo: `${repo}-not-connected` });
    process.stdout.write(`token for ${owner}/${repo}-not-connected: ${other.ok ? "minted" : other.reason}\n`);
    assert.deepEqual(other, { ok: false, reason: "repo_not_connected" });

    const pulls = createGitHubPullRequestPort(github, { fetch: recording });
    const head = env.GITHUB_APP_TEST_HEAD ?? `omega-docs-no-such-branch-${randomBytes(4).toString("hex")}`;
    const opened = await pulls.openDraftPullRequest({ owner, repo, title: "Omega docs live test (closed automatically)", head, base: env.GITHUB_APP_TEST_BASE ?? "main" });
    if (env.GITHUB_APP_TEST_HEAD !== undefined) {
      assert.ok(opened.ok, `GitHub opened the draft pull request: ${opened.ok ? "" : opened.reason}`);
      process.stdout.write(`pull request: #${opened.pullRequest.number} ${opened.pullRequest.url}\n`);
      const token = await github.mintScopedToken({ owner, repo });
      assert.ok(token.ok);
      const closed = await recording(`https://api.github.com/repos/${owner}/${repo}/pulls/${opened.pullRequest.number}`, {
        method: "PATCH",
        headers: { authorization: `token ${token.token.token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
        body: JSON.stringify({ state: "closed" })
      });
      assert.equal(closed.status, 200, "the test's pull request was closed again");
    } else {
      process.stdout.write(`pull request from a branch that does not exist: ${opened.ok ? "opened" : opened.reason}\n`);
      assert.deepEqual(opened, { ok: false, reason: "mint_failed" });
      assert.equal(calls.at(-1)?.status, 422, "GitHub itself refused the pull request");
    }

    const mints = calls.filter((call) => call.path.endsWith("/access_tokens"));
    assert.ok(mints.length >= 2 && mints.every((call) => call.status === 201), "GitHub minted each installation token");
    const audit = github.tokenMintAudit();
    process.stdout.write(`mint audit: ${audit.map((entry) => `${entry.outcome} ${entry.owner}/${entry.repo} ${entry.reason ?? `${entry.tokenChars} chars`}`).join("; ")}\n`);
    assert.ok(!JSON.stringify([audit, broker.audit()]).includes("ghs_"), "no audit entry holds a token");
  } finally {
    for (const call of calls) process.stdout.write(`${call.method} ${call.path} -> ${call.status}\n`);
    await sandboxes.destroy("live-1").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
