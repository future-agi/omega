// GitHub App access for self-improvement work, end to end: the App's private key stays in this
// process, a secret broker hands a sandboxed command a short-lived token scoped to one repository,
// a repository outside the connected set is refused, and the fix is opened as a draft pull request.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GITHUB_TOKEN_SECRET_KEY,
  createArtifactFs,
  createGitHubAppProvider,
  createGitHubPullRequestPort,
  createLocalSandboxProvider,
  createManagedSandbox,
  createSecretBroker
} from "@omega/core";

export async function main() {
  const github = createGitHubAppProvider({ // (1)
    credentials: { appId: "123456", privateKeyPem: process.env.GITHUB_APP_PRIVATE_KEY ?? "" },
    connectedRepos: [{ installationId: "4242", owner: "acme", repo: "web", repositoryId: 99 }]
  });
  const repo = { owner: "acme", repo: "web" };
  const broker = createSecretBroker({ source: github.secretSourceFor(repo) }); // (2)
  broker.grant({
    key: GITHUB_TOKEN_SECRET_KEY,
    scope: { kind: "label", label: "self-improve" },
    reason: "push the fix branch",
    ttlMs: 10 * 60_000
  });

  const root = await mkdtemp(join(tmpdir(), "omega-github-"));
  const sandboxes = createManagedSandbox({
    provider: createLocalSandboxProvider({ baseDir: root }),
    artifacts: createArtifactFs({ root: join(root, "artifacts") }),
    secretBroker: broker
  });
  try {
    await sandboxes.allocate({ id: "fix-1841", label: "self-improve" });
    const push = await sandboxes.exec("fix-1841", {
      command: "node",
      args: ["-e", "console.log(`GITHUB_TOKEN: ${process.env.GITHUB_TOKEN?.length ?? 0} chars`)"],
      secretKeys: [GITHUB_TOKEN_SECRET_KEY] // (3)
    });
    console.log(`in the sandbox: ${push.stdout.trim()}`);

    const other = await github.mintScopedToken({ owner: "acme", repo: "payroll" }); // (4)
    console.log(`token for acme/payroll: ${other.ok ? "minted" : other.reason}`);

    const pulls = createGitHubPullRequestPort(github);
    const opened = await pulls.openDraftPullRequest({
      remoteUrl: "git@github.com:acme/web.git",
      title: "Fix flaky retry in the billing client",
      head: "omega/fix-1841",
      base: "main" // (5)
    });
    if (!opened.ok) throw new Error(`pull request refused: ${opened.reason}`);
    console.log(`pull request: #${opened.pullRequest.number} ${opened.pullRequest.url}`);

    const audit = github.tokenMintAudit().map(({ outcome, owner, repo, reason, tokenChars }) =>
      `${outcome} ${owner}/${repo} ${reason ?? `${tokenChars} chars`}`
    );
    console.log(`mint audit: ${audit.join("; ")}`); // (6)
    return { push, other, opened, audit: github.tokenMintAudit(), secretAudit: broker.audit() };
  } finally {
    await sandboxes.destroy("fix-1841").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
