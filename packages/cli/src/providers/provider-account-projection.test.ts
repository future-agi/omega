import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { inspect } from "node:util";
import { mkdtemp, rm, stat, readFile, chmod, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OmegaProviderStore } from "./provider-store.js";
import { assertNoSecretFields, describeAccount } from "./account.js";
import { resolveModelSelection } from "./resolve-selection.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

/**
 * I2/I3 — a provider key must never appear in a list response, a log line, an error message, a
 * stack, or any public projection.
 *
 * These tests are written so they WOULD FAIL if the invariant were violated: each one first proves
 * the sentinel really is stored and retrievable through the single egress, then proves it is absent
 * everywhere else. A test that only asserts absence would also pass against a store that silently
 * dropped the credential.
 *
 * Do not weaken these.
 */
const API_SENTINEL = "sk-LEAKCANARY-api-9f2c1a4b7e33d0";
const OAUTH_SENTINEL = "oauth-LEAKCANARY-access-7c31be99f0";
const REFRESH_SENTINEL = "oauth-LEAKCANARY-refresh-22ab41de08";
const SENTINELS = [API_SENTINEL, OAUTH_SENTINEL, REFRESH_SENTINEL];

let dir: string;
let store: OmegaProviderStore;
let captured: string[];
const realWrite = { out: process.stdout.write, err: process.stderr.write };
const realConsole = { log: console.log, error: console.error, warn: console.warn, debug: console.debug };

function captureOutput(): void {
  captured = [];
  const sink = (chunk: unknown): boolean => {
    captured.push(String(chunk));
    return true;
  };
  process.stdout.write = sink as typeof process.stdout.write;
  process.stderr.write = sink as typeof process.stderr.write;
  console.log = (...args: unknown[]) => captured.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => captured.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => captured.push(args.map(String).join(" "));
  console.debug = (...args: unknown[]) => captured.push(args.map(String).join(" "));
}

function restoreOutput(): void {
  process.stdout.write = realWrite.out;
  process.stderr.write = realWrite.err;
  console.log = realConsole.log;
  console.error = realConsole.error;
  console.warn = realConsole.warn;
  console.debug = realConsole.debug;
}

function expectClean(text: string, what: string): void {
  for (const sentinel of SENTINELS) {
    expect(text.includes(sentinel), `${what} disclosed a credential`).toBe(false);
  }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-providers-"));
  store = new OmegaProviderStore({ dir, env: {} });
  captureOutput();
});

afterEach(async () => {
  restoreOutput();
  await rm(dir, { recursive: true, force: true });
});

describe("negative control — the checker itself detects a leak", () => {
  it("fails on a projection that DOES carry the credential", async () => {
    const account = await store.addAccount({
      providerId: "groq",
      label: "k",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "test") }
    });
    const material = await store.resolveSecret(account.id);
    if (material?.kind !== "api-key") throw new Error("expected an api-key");
    // A hypothetical bad implementation that put the key on the public record.
    const leaky = { ...account, apiKey: material.secret.reveal() };
    expect(() => expectClean(JSON.stringify(leaky), "planted leak")).toThrow();
    // …and the structural checker catches it by FIELD NAME, without printing the value.
    let thrown: Error | undefined;
    try {
      assertNoSecretFields(leaky);
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.message).toContain("apiKey");
    expectClean(thrown?.message ?? "", "assertNoSecretFields message");
  });

  it("catches a RedactedSecret smuggled into a public record", () => {
    expect(() => assertNoSecretFields({ ok: new RedactedSecret(API_SENTINEL, "x") })).toThrow(
      /carries credential material/
    );
  });
});

describe("I3 — an API key never escapes the store's public surface", () => {
  it("is retrievable through resolveSecret and invisible everywhere else", async () => {
    const account = await store.addAccount({
      providerId: "openrouter",
      label: "work key",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "test") }
    });

    // The test is only meaningful if the credential is genuinely there.
    const material = await store.resolveSecret(account.id);
    expect(material?.kind).toBe("api-key");
    if (material?.kind !== "api-key") return;
    expect(material.secret.reveal()).toBe(API_SENTINEL);

    // …and now: absent from every public projection.
    const view = await store.list();
    expectClean(JSON.stringify(view), "list() JSON");
    expectClean(inspect(view, { depth: null }), "list() util.inspect");
    expectClean(JSON.stringify(account), "account JSON");
    expectClean(inspect(account, { depth: null }), "account util.inspect");
    expectClean(describeAccount(account), "describeAccount");
    expectClean(JSON.stringify(await store.accountsFor("openrouter")), "accountsFor JSON");
    expectClean(JSON.stringify(await store.account(account.id)), "account(id) JSON");
    expect(() => assertNoSecretFields(view)).not.toThrow();

    // The hint discloses the last 4 characters and nothing more.
    expect(account.hint).toBe(API_SENTINEL.slice(-4));
    expect(API_SENTINEL).not.toContain(`${account.hint}${account.hint}`);
  });

  it("keeps an OAuth access AND refresh token out of every projection", async () => {
    const account = await store.addAccount({
      providerId: "openai",
      endpointId: "codex",
      label: "personal ChatGPT",
      authMethod: "oauth",
      binding: { kind: "chatgpt-account", id: "acct-visible-principal" },
      material: {
        kind: "oauth",
        access: new RedactedSecret(OAUTH_SENTINEL, "test"),
        refresh: new RedactedSecret(REFRESH_SENTINEL, "test"),
        expiresAt: 1
      }
    });

    const material = await store.resolveSecret(account.id);
    expect(material?.kind).toBe("oauth");
    if (material?.kind !== "oauth") return;
    expect(material.access.reveal()).toBe(OAUTH_SENTINEL);
    expect(material.refresh?.reveal()).toBe(REFRESH_SENTINEL);

    const view = await store.list();
    expectClean(JSON.stringify(view), "list() JSON");
    expectClean(inspect(view, { depth: null }), "list() util.inspect");
    // The non-secret principal IS visible — that is the point of `binding`.
    expect(JSON.stringify(view)).toContain("acct-visible-principal");
  });
});

describe("I3 — errors and logs disclose nothing", () => {
  it("never names a credential in any error thrown on the failure paths", async () => {
    await store.addAccount({
      providerId: "openrouter",
      label: "k",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "test") }
    });

    const failures: unknown[] = [];
    // (a) a selection naming an account that does not exist
    failures.push(
      await resolveModelSelection({
        selection: { ref: { providerId: "openrouter", modelId: "x" }, accountId: "acct_nope" },
        store,
        env: {}
      })
    );
    // (b) no credential at all for a provider
    failures.push(
      await resolveModelSelection({
        selection: { ref: { providerId: "mistral", modelId: "mistral-large-latest" } },
        store,
        env: {}
      })
    );
    // (c) an unknown provider
    failures.push(
      await resolveModelSelection({ selection: { ref: { providerId: "nope", modelId: "x" } }, store, env: {} })
    );
    // (d) a group-readable store file — the fail-closed refusal, which quotes the PATH not the file
    await chmod(path.join(dir, "providers.json"), 0o644);
    try {
      await store.list();
    } catch (error) {
      failures.push(error);
    }
    await chmod(path.join(dir, "providers.json"), 0o600);

    for (const failure of failures) {
      const text =
        failure instanceof Error
          ? `${failure.message}\n${failure.stack ?? ""}`
          : JSON.stringify(failure);
      expectClean(text, "failure path");
    }
    expect(failures).toHaveLength(4);
  });

  it("writes nothing to stdout, stderr or console during a full add/list/resolve cycle", async () => {
    const account = await store.addAccount({
      providerId: "groq",
      label: "k",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "test") }
    });
    await store.list();
    await store.resolveSecret(account.id);
    await store.setDefault("groq", account.id);
    await store.removeAccount(account.id);
    expectClean(captured.join("\n"), "captured process output");
  });

  it("keeps the sentinel out of a RedactedSecret's every coercion path", () => {
    const secret = new RedactedSecret(API_SENTINEL, "probe");
    expectClean(String(secret), "String()");
    expectClean(`${secret}`, "template literal");
    expectClean(JSON.stringify({ secret }), "JSON.stringify");
    expectClean(inspect(secret, { depth: null }), "util.inspect");
    expect(secret.reveal()).toBe(API_SENTINEL);
  });
});

describe("the file on disk is the protection boundary, and it is enforced", () => {
  it("stores the secret at 0600 inside a 0700 directory", async () => {
    await store.addAccount({
      providerId: "groq",
      label: "k",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "test") }
    });
    const file = await stat(path.join(dir, "providers.json"));
    const directory = await stat(dir);
    expect(file.mode & 0o777).toBe(0o600);
    expect(directory.mode & 0o077).toBe(0);
    // The secret IS on disk — that is the documented design, and it is why the modes matter.
    expect(await readFile(path.join(dir, "providers.json"), "utf8")).toContain(API_SENTINEL);
  });

  it("refuses to load a group/other-readable store rather than trusting it", async () => {
    await store.addAccount({
      providerId: "groq",
      label: "k",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "test") }
    });
    await chmod(path.join(dir, "providers.json"), 0o644);
    await expect(store.list()).rejects.toThrow(/group\/other-accessible/);
  });
});

describe("D4 — multiple accounts per provider, which v1 could not represent", () => {
  it("keeps two OpenAI accounts side by side with independent credentials", async () => {
    const work = await store.addAccount({
      providerId: "openai",
      label: "work",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(`${API_SENTINEL}-work`, "w") }
    });
    const personal = await store.addAccount({
      providerId: "openai",
      label: "personal",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(`${API_SENTINEL}-personal`, "p") }
    });
    expect(work.id).not.toBe(personal.id);

    const accounts = await store.accountsFor("openai");
    expect(accounts.map((account) => account.label)).toEqual(["work", "personal"]);

    const workSecret = await store.resolveSecret(work.id);
    const personalSecret = await store.resolveSecret(personal.id);
    expect(workSecret?.kind === "api-key" && workSecret.secret.reveal()).toBe(`${API_SENTINEL}-work`);
    expect(personalSecret?.kind === "api-key" && personalSecret.secret.reveal()).toBe(
      `${API_SENTINEL}-personal`
    );

    // …and the second add did not overwrite the first's default pointer.
    expect((await store.list()).defaults.openai).toBe(work.id);
    expect(await store.setDefault("openai", personal.id)).toBe(true);
    expect((await store.list()).defaults.openai).toBe(personal.id);

    expectClean(JSON.stringify(await store.list()), "two-account list");
  });
});

describe("the v1 connect.json store is read, never written", () => {
  it("lifts a legacy credential into a read-only account without touching the file", async () => {
    const legacy = path.join(dir, "connect.json");
    await writeFile(
      legacy,
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: {
          openai: {
            vendor: "openai",
            authMode: "oauth",
            secret: OAUTH_SENTINEL,
            refreshToken: REFRESH_SENTINEL,
            meta: { chatgptAccountId: "chatgpt-principal", subscriptionType: "pro" }
          }
        }
      }),
      { mode: 0o600 }
    );
    const before = await readFile(legacy, "utf8");

    const view = await store.list();
    const account = view.accounts.find((candidate) => candidate.id === "acct_openai_legacy");
    expect(account).toBeDefined();
    expect(account?.provenance).toBe("connect-v1");
    expect(account?.endpointId).toBe("codex");
    expect(account?.binding?.id).toBe("chatgpt-principal");
    expect(account?.meta?.subscriptionType).toBe("pro");
    expectClean(JSON.stringify(view), "legacy-backed list");

    // The credential still resolves through the single egress…
    const material = await store.resolveSecret("acct_openai_legacy");
    expect(material?.kind).toBe("oauth");
    if (material?.kind !== "oauth") return;
    expect(material.access.reveal()).toBe(OAUTH_SENTINEL);

    // …and adding a NEW account did not rewrite the legacy file.
    await store.addAccount({
      providerId: "openai",
      label: "second",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(API_SENTINEL, "t") }
    });
    expect(await readFile(legacy, "utf8")).toBe(before);
    expect((await store.accountsFor("openai")).map((a) => a.id)).toContain("acct_openai_legacy");
  });

  it("drops legacy metadata it cannot prove is non-secret", async () => {
    await writeFile(
      path.join(dir, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: {
          groq: {
            vendor: "groq",
            authMode: "apiKey",
            secret: API_SENTINEL,
            meta: { subscriptionType: "team", sneakyToken: OAUTH_SENTINEL }
          }
        }
      }),
      { mode: 0o600 }
    );
    const view = await store.list();
    expect(JSON.stringify(view)).toContain("team");
    expectClean(JSON.stringify(view), "legacy meta passthrough");
  });
});

// The account hint follows the CLI's last-4 display convention: the final 4
// characters of a secret of 20 or more characters, never any of its start, and none for a shorter one.
describe("accountHint follows the last-4 display convention", () => {
  it("19 characters give no hint; 20 give the final 4 (api key and OAuth access token)", async () => {
    const account = await import("./account.js");
    const long = "ABCDEFGHIJKLMNOP9xyz"; // 20
    const short = long.slice(1); // 19
    expect(account.accountHint({ kind: "api-key", secret: new RedactedSecret(short, "t") })).toBeUndefined();
    expect(account.accountHint({ kind: "oauth", access: new RedactedSecret(short, "t") })).toBeUndefined();
    expect(account.accountHint({ kind: "api-key", secret: new RedactedSecret(long, "t") })).toBe("9xyz");
    expect(account.accountHint({ kind: "oauth", access: new RedactedSecret(long, "t") })).toBe("9xyz");
    expect(account.accountHint({ kind: "none" })).toBeUndefined();
  });
});

describe("the account hint: one partial disclosure of a secret, never another", () => {
  it("describeAccount and the stored record hold the final 4 and no other 4-character run of the key", async () => {
    const value = "QZ7KXW2VJR8MPL4TNYB9xyz"; // 23
    const account = await store.addAccount({ providerId: "openrouter", label: "work key", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret(value, "test") } });
    const output = `${describeAccount(account)}\n${JSON.stringify(await store.list())}\n${JSON.stringify(account)}`;
    for (let index = 0; index + 4 < value.length; index += 1) expect(output, value.slice(index, index + 4)).not.toContain(value.slice(index, index + 4));
    expect(output).toContain("9xyz");
  });
});

// A hint saved before the 20-character rule (an
// 8-19 character key) is not listed after the upgrade; one for a qualifying key is kept.
describe("a hint persisted under the older rule is re-derived on read", () => {
  it("a 19-character key's stored hint is dropped from list(), describeAccount and JSON; a 23-character key's stays", async () => {
    const short = await store.addAccount({ providerId: "openrouter", label: "old key", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret("BCDEFGHIJKLMNOP9xyz", "test") } });
    const long = await store.addAccount({ providerId: "openai", label: "new key", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret("QZ7KXW2VJR8MPL4TNYB7abc", "test") } });
    expect(short.hint).toBeUndefined();
    // As an r29 store wrote it: the short key's account carries a hint.
    const file = path.join(dir, "providers.json");
    const onDisk = JSON.parse(await readFile(file, "utf8")) as { accounts: { id: string; hint?: string }[] };
    for (const account of onDisk.accounts) if (account.id === short.id) account.hint = "9xyz";
    await writeFile(file, JSON.stringify(onDisk), { mode: 0o600 });
    const view = await store.list();
    const listed = view.accounts.find((account) => account.id === short.id)!;
    expect(listed.hint).toBeUndefined();
    expect(describeAccount(listed)).not.toContain("9xyz");
    expect(JSON.stringify(view)).not.toContain("9xyz");
    expect(view.accounts.find((account) => account.id === long.id)!.hint).toBe("7abc");
  });
});
