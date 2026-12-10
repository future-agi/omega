// P7.1 — the GitHub App credential provider: mint a short-lived, repo-scoped installation token from a
// FIXTURE App private key (real RS256 JWT, no network — a fake GitHub API), inject it through the secret
// broker with a TTL + value-free audit, deny outside the connected allowlist, and stay
// `github_not_configured` when the owner-gated key is absent. The token never appears in any audit/log.

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  composeSecretSources,
  createGitHubAppProvider,
  createGitHubPullRequestPort,
  GITHUB_TOKEN_SECRET_KEY,
  type GitHubAppCredentials,
  type GitHubTokenMintAudit
} from "./harness-os-forge.js";
import { createSecretBroker } from "./harness-os-sandbox-secrets.js";

const INSTALLATION_TOKEN = "ghs_FAKEinstallationTOKEN_do_not_log_9f8e7d";
const PR_HTML_URL = "https://github.com/acme/widgets/pull/7";

function fixtureCredentials(): GitHubAppCredentials {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  return { appId: "123456", privateKeyPem: privateKey };
}

interface Captured {
  readonly url: string;
  readonly authorization: string;
  readonly body: unknown;
}

/** A fake GitHub API: signs off installation-token + pulls requests, capturing each for assertions. */
function fakeGitHub(captured: Captured[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
    captured.push({ url, authorization: headers.authorization ?? "", body });
    if (url.endsWith("/access_tokens")) {
      return jsonResponse(201, { token: INSTALLATION_TOKEN, expires_at: "2026-07-05T01:00:00Z", permissions: { contents: "write", pull_requests: "write" } });
    }
    if (url.endsWith("/pulls")) {
      return jsonResponse(201, { number: 7, html_url: PR_HTML_URL });
    }
    return jsonResponse(404, { message: "not found" });
  }) as unknown as typeof fetch;
}

function jsonResponse(status: number, value: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => value } as unknown as Response;
}

const CONNECTED = [{ installationId: "555", owner: "acme", repo: "widgets", repositoryId: 999 }];

describe("P7.1 github-app credential provider", () => {
  it("mints a repo-scoped installation token from a fixture key (real JWT, fake API)", async () => {
    const captured: Captured[] = [];
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub(captured) });
    expect(provider.isConfigured()).toBe(true);

    const minted = await provider.mintScopedToken({ owner: "acme", repo: "widgets" });
    expect(minted.ok).toBe(true);
    if (minted.ok) {
      expect(minted.token.token).toBe(INSTALLATION_TOKEN);
      expect(minted.token.installationId).toBe("555");
      expect(minted.token.owner).toBe("acme");
    }
    // The App JWT (Bearer) was sent to the single-installation, single-repo token endpoint.
    const call = captured.find((c) => c.url.endsWith("/access_tokens"));
    expect(call?.url).toContain("/app/installations/555/access_tokens");
    expect(call?.authorization.startsWith("Bearer ")).toBe(true);
    expect((call?.body as { repositories: string[] }).repositories).toEqual(["widgets"]);
  });

  it("denies github_not_configured when no App private key is provisioned (the connect CTA)", async () => {
    const provider = createGitHubAppProvider({ connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    expect(provider.isConfigured()).toBe(false);
    const minted = await provider.mintScopedToken({ owner: "acme", repo: "widgets" });
    expect(minted).toEqual({ ok: false, reason: "github_not_configured" });
  });

  it("denies repo_not_connected for a repo outside the allowlist", async () => {
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    const minted = await provider.mintScopedToken({ owner: "acme", repo: "secrets" });
    expect(minted).toEqual({ ok: false, reason: "repo_not_connected" });
  });

  it("injects the minted token through the secret broker with a TTL + value-free grant", async () => {
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    const broker = createSecretBroker({ source: provider.secretSourceFor({ owner: "acme", repo: "widgets" }) });
    broker.grant({ key: GITHUB_TOKEN_SECRET_KEY, scope: { kind: "workspace", workspaceId: "ws-repo" }, reason: "materialized repo git push", ttlMs: 3_600_000 });

    const resolved = await broker.resolveInjection({ id: "ws-repo" }, [GITHUB_TOKEN_SECRET_KEY]);
    expect(resolved.env[GITHUB_TOKEN_SECRET_KEY]).toBe(INSTALLATION_TOKEN);
    expect(resolved.injected.map((i) => i.key)).toEqual([GITHUB_TOKEN_SECRET_KEY]);

    // The broker audit + the provider mint-audit are BOTH value-free: no token substring anywhere.
    const brokerAudit = JSON.stringify(broker.audit());
    const mintAudit = JSON.stringify(provider.tokenMintAudit());
    expect(brokerAudit).not.toContain(INSTALLATION_TOKEN);
    expect(mintAudit).not.toContain(INSTALLATION_TOKEN);
    expect(provider.tokenMintAudit().some((a) => a.outcome === "minted" && a.tokenChars === INSTALLATION_TOKEN.length)).toBe(true);
  });

  it("broker denies (no injection) for a workspace with no matching grant, even when the App is configured", async () => {
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    const broker = createSecretBroker({ source: provider.secretSourceFor({ owner: "acme", repo: "widgets" }) });
    const resolved = await broker.resolveInjection({ id: "ws-ungranted" }, [GITHUB_TOKEN_SECRET_KEY]);
    expect(resolved.env[GITHUB_TOKEN_SECRET_KEY]).toBeUndefined();
    expect(resolved.denied[0]?.reason).toBe("not_granted");
  });

  it("broker denies an expired grant (TTL bites)", async () => {
    let clock = 1_000_000;
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    const broker = createSecretBroker({ source: provider.secretSourceFor({ owner: "acme", repo: "widgets" }), clock: () => clock });
    broker.grant({ key: GITHUB_TOKEN_SECRET_KEY, scope: { kind: "workspace", workspaceId: "ws-repo" }, reason: "short-lived", ttlMs: 1000 });
    clock += 2000; // past expiry
    const resolved = await broker.resolveInjection({ id: "ws-repo" }, [GITHUB_TOKEN_SECRET_KEY]);
    expect(resolved.env[GITHUB_TOKEN_SECRET_KEY]).toBeUndefined();
    expect(resolved.denied[0]?.reason).toBe("expired");
  });

  it("opens a DRAFT PR through the PR port with the minted token (not the App JWT)", async () => {
    const captured: Captured[] = [];
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub(captured) });
    const port = createGitHubPullRequestPort(provider, { fetch: fakeGitHub(captured) });
    const opened = await port.openDraftPullRequest({ owner: "acme", repo: "widgets", title: "Omega change", head: "omega/review/x", base: "main", body: "summary" });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.pullRequest.number).toBe(7);
      expect(opened.pullRequest.url).toBe(PR_HTML_URL);
      expect(opened.pullRequest.checksUrl).toBe(`${PR_HTML_URL}/checks`);
    }
    const pull = captured.find((c) => c.url.endsWith("/pulls"));
    expect((pull?.body as { draft: boolean }).draft).toBe(true);
    expect(pull?.authorization).toBe(`token ${INSTALLATION_TOKEN}`);
  });

  it("PR port degrades to github_not_configured when the App is unprovisioned", async () => {
    const provider = createGitHubAppProvider({ connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    const port = createGitHubPullRequestPort(provider, { fetch: fakeGitHub([]) });
    const opened = await port.openDraftPullRequest({ owner: "acme", repo: "widgets", title: "x", head: "h", base: "main" });
    expect(opened).toEqual({ ok: false, reason: "github_not_configured" });
  });

  it("composeSecretSources returns the first source that yields a value", async () => {
    const empty = { get: async () => undefined };
    const provider = createGitHubAppProvider({ credentials: fixtureCredentials(), connectedRepos: CONNECTED, fetch: fakeGitHub([]) });
    const composed = composeSecretSources(empty, provider.secretSourceFor({ owner: "acme", repo: "widgets" }));
    expect(await composed.get(GITHUB_TOKEN_SECRET_KEY)).toBe(INSTALLATION_TOKEN);
    expect(await composed.get("SOMETHING_ELSE")).toBeUndefined();
  });
});

describe("mint audit sink", () => {
  it("delivers every mint and deny to the sink, never the token value", async () => {
    const delivered: GitHubTokenMintAudit[] = [];
    const provider = createGitHubAppProvider({
      credentials: fixtureCredentials(),
      connectedRepos: CONNECTED,
      fetch: fakeGitHub([]),
      auditSink: (entry) => delivered.push(entry)
    });
    expect((await provider.mintScopedToken({ owner: "acme", repo: "widgets" })).ok).toBe(true);
    expect(await provider.mintScopedToken({ owner: "acme", repo: "secrets" })).toEqual({ ok: false, reason: "repo_not_connected" });

    expect(delivered.map((entry) => entry.outcome)).toEqual(["minted", "denied"]);
    expect(delivered[0]).toMatchObject({ owner: "acme", repo: "widgets", installationId: "555", tokenChars: INSTALLATION_TOKEN.length });
    expect(delivered[1]).toMatchObject({ owner: "acme", repo: "secrets", reason: "repo_not_connected" });
    expect(JSON.stringify(delivered)).not.toContain(INSTALLATION_TOKEN);
    expect(delivered).toEqual(provider.tokenMintAudit());
  });

  it("an unconfigured provider still delivers its denies", async () => {
    const delivered: GitHubTokenMintAudit[] = [];
    const provider = createGitHubAppProvider({ connectedRepos: CONNECTED, fetch: fakeGitHub([]), auditSink: (entry) => delivered.push(entry) });
    await provider.mintScopedToken({ owner: "acme", repo: "widgets" });
    expect(delivered).toEqual([expect.objectContaining({ outcome: "denied", reason: "github_not_configured" })]);
  });

  it("withholds the token when the sink cannot record the mint (fail-closed)", async () => {
    const outcomes: string[] = [];
    const provider = createGitHubAppProvider({
      credentials: fixtureCredentials(),
      connectedRepos: CONNECTED,
      fetch: fakeGitHub([]),
      auditSink: (entry) => {
        outcomes.push(entry.outcome);
        if (entry.outcome === "minted") throw new Error("audit store down");
      }
    });
    const minted = await provider.mintScopedToken({ owner: "acme", repo: "widgets" });
    expect(minted).toEqual({ ok: false, reason: "mint_failed" });
    expect(outcomes).toEqual(["minted", "withheld"]);
    // One trail entry for the attempt: the token GitHub issued was withheld, never a "minted" one.
    expect(provider.tokenMintAudit()).toEqual([
      expect.objectContaining({
        outcome: "withheld",
        owner: "acme",
        repo: "widgets",
        installationId: "555",
        reason: "mint_failed",
        tokenChars: INSTALLATION_TOKEN.length
      })
    ]);
    expect(JSON.stringify(provider.tokenMintAudit())).not.toContain(INSTALLATION_TOKEN);
  });
});
