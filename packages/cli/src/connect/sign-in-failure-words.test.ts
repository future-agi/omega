import "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loginViaOAuth, PromptInterruptedError, type OAuthLoginFailure } from "../auth-command.js";
import { OAuthError } from "./oauth-flow.js";
import { signInFailureLine, signInFailureWords } from "./sign-in-failure-words.js";
import { OmegaConnectStore } from "./store.js";

/** What a person reads when a sign-in fails. The provider's endpoints and the browser are stubs. */

let home: string;
let store: OmegaConnectStore;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-sign-in-words-"));
  store = new OmegaConnectStore({ dir: home });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const REGION = JSON.stringify({
  error: {
    code: "unsupported_country_region_territory",
    message: "Country, region, or territory not supported",
  },
});

/** Signs in to `vendor` with every request answered by `answer`; returns what the person reads. */
async function signIn(
  vendor: "anthropic" | "openai" | "poe" | "github-copilot" | "xai",
  answer: (url: string) => Response,
  device = false,
) {
  const err: string[] = [];
  const failures: OAuthLoginFailure[] = [];
  const code = await loginViaOAuth(
    store,
    vendor,
    {
      stdout: { write: () => true },
      stderr: {
        write: (text: string) => {
          err.push(text);
          return true;
        },
      },
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      fetch: (async (url: unknown) => answer(String(url))) as typeof fetch,
      openBrowser: () => undefined,
      sleep: async () => undefined,
      ...(device
        ? {}
        : {
            autoCallback: (url: string) => {
              const from = new URL(url);
              return {
                code: "the-code",
                state:
                  from.searchParams.get("state") ??
                  new URL(from.searchParams.get("callback_url")!).searchParams.get("state")!,
              };
            },
          }),
    },
    {
      acceptSubscriptionTerms: true,
      ...(device ? { forceDevice: true } : {}),
      onFailure: (failure) => failures.push(failure),
    },
  );
  expect(code).toBe(1);
  expect((await store.load()).credentials[vendor]).toBeUndefined();
  return { text: err.join(""), failure: failures[0]! };
}

describe("a failed sign-in in plain words", () => {
  it("a device sign-in that can not start says what the provider answered", async () => {
    const refused = {
      error: "unauthorized_client",
      error_description: "This client may not ask for device codes",
    };
    const { text } = await signIn("xai", () => Response.json(refused, { status: 400 }), true);
    expect(text).toContain("This client may not ask for device codes");
    expect(text).toContain("HTTP 400");
    expect(text).not.toContain("error_description");
  });

  it.each(["openai", "anthropic", "poe"] as const)("%s: an expired code", async (vendor) => {
    const { text } = await signIn(
      vendor,
      () =>
        new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "Code expired" }),
          { status: 400 },
        ),
    );
    expect(text).toMatch(
      /^OAuth login failed: .+ no longer accepts this sign-in's code: it expired or was already used\. Nothing was stored\.\n/,
    );
    expect(text).toContain(`Run \`omega login ${vendor} --oauth\` to try again.\n`);
    expect(text).not.toMatch(/[{}]|invalid_grant/);
  });

  it.each(["openai", "anthropic", "poe"] as const)(
    "%s: a refused region names the API key as the other way",
    async (vendor) => {
      const { text, failure } = await signIn(vendor, () => new Response(REGION, { status: 403 }));
      expect(text).toMatch(
        /does not offer this sign-in in your country or region\. Nothing was stored\.\n/,
      );
      expect(text).toContain(`or use an API key: \`omega login ${vendor} --api-key\`.\n`);
      expect(text).not.toMatch(/[{}]|unsupported_country/);
      expect(failure).toMatchObject({ kind: "denied", words: { tryKey: true } });
    },
  );

  it.each(["github-copilot", "xai"] as const)(
    "%s: a declined device code is not called a region",
    async (vendor) => {
      const { text, failure } = await signIn(
        vendor,
        (url) =>
          /device\/?(code|authorize)?$|device_authorization/.test(url)
            ? new Response(
                JSON.stringify({
                  device_code: "dev",
                  user_code: "AB-12",
                  verification_uri: "https://sign.example/device",
                  expires_in: 60,
                  interval: 1,
                }),
              )
            : new Response(JSON.stringify({ error: "access_denied" }), { status: 400 }),
        true,
      );
      expect(text).toMatch(
        /^OAuth login failed: the sign-in was cancelled or declined in the browser\. Nothing was stored\.\n/,
      );
      expect(text).not.toMatch(/region/);
      expect(failure.kind).toBe("denied");
    },
  );

  it.each(["openai", "xai"] as const)(
    "%s: a device code nobody approved in time has expired",
    async (vendor) => {
      const { text } = await signIn(
        vendor,
        (url) =>
          /usercode$|device\/?(code|authorize)?$|device_authorization/.test(url)
            ? new Response(
                JSON.stringify({
                  device_code: "dev",
                  device_auth_id: "dev",
                  user_code: "AB-12",
                  verification_uri: "https://sign.example/device",
                  expires_in: 0.05,
                  interval: 1,
                }),
              )
            : new Response(JSON.stringify({ error: "authorization_pending" }), { status: 403 }),
        true,
      );
      expect(text).toMatch(
        /^OAuth login failed: the code expired before the sign-in was approved\. Nothing was stored\.\n/,
      );
    },
  );

  it("a server error is the server's, and another refusal shows the vendor's own sentence", async () => {
    expect(
      (await signIn("openai", () => new Response("<html>busy</html>", { status: 503 }))).text,
    ).toContain("could not answer right now (HTTP 503). Wait a minute.");
    const refused = await signIn(
      "openai",
      () =>
        new Response(
          JSON.stringify({ error: { message: "This workspace has\n sign-in turned off" } }),
          { status: 403 },
        ),
    );
    expect(refused.text).toContain(
      "refused the sign-in (HTTP 403). It answered: This workspace has sign-in turned off. Nothing was stored.",
    );
  });

  it("a refusal that came back through the browser has no HTTP status of its own", () => {
    const refused = new OAuthError(
      "authorization failed: login_required",
      403,
      "refused_by_vendor",
      { code: "login_required" },
    );
    expect(signInFailureWords(refused, "Poe")!.what).toBe(
      "Poe refused the sign-in. It answered: login_required.",
    );
  });

  it("the vendor's sentence never brings back what the request sent", async () => {
    const { text } = await signIn(
      "openai",
      () =>
        new Response(JSON.stringify({ error: { message: "bad code the-code" } }), { status: 403 }),
    );
    expect(text).not.toContain("the-code");
    // Some vendors answer a refusal with HTTP 200.
    const ok = await signIn(
      "openai",
      () =>
        new Response(
          JSON.stringify({ error: "server_error", error_description: "bad code the-code" }),
        ),
    );
    expect(ok.text).toContain("OAuth login failed: ChatGPT (OpenAI) refused the sign-in");
    expect(ok.text).not.toContain("the-code");
  });

  it("an answer without a token, and nothing pasted, say that nothing was stored and what to run", async () => {
    const { text } = await signIn("openai", () => new Response("{}"));
    expect(text).toBe(
      "OAuth login failed: token response had no access_token. Nothing was stored.\nRun `omega login openai --oauth` to try again.\n",
    );
    const err: string[] = [];
    const io = {
      stdout: { write: () => true },
      stderr: { write: (line: string) => Boolean(err.push(line)) },
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      prompt: async () => "",
    };
    for (const vendor of ["openrouter", "digitalocean"] as const)
      await loginViaOAuth(store, vendor, io, { acceptSubscriptionTerms: true, forceDevice: true });
    expect(err.join("")).toMatch(
      /no code pasted\)\. Nothing was stored\.\nRun `omega login openrouter --oauth` to try again\.\n.*no address pasted\)\. Nothing was stored\.\nRun `omega login digitalocean --oauth` to try again\.\n$/,
    );
  });

  it("no answer at all is the connection", async () => {
    const { text } = await signIn("openai", () => {
      throw new TypeError("fetch failed");
    });
    expect(text).toContain(
      "could not reach ChatGPT (OpenAI). Check the connection. Nothing was stored.",
    );
  });

  it("Ctrl-C at the question for the address is a cancel", async () => {
    const err: string[] = [];
    const failures: OAuthLoginFailure[] = [];
    const io = {
      stdout: { write: () => true },
      stderr: { write: (text: string) => Boolean(err.push(text)) },
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      prompt: async () => {
        throw new PromptInterruptedError("SIGINT");
      },
    };
    expect(
      await loginViaOAuth(store, "openrouter", io, {
        acceptSubscriptionTerms: true,
        forceDevice: true,
        onFailure: (failure) => failures.push(failure),
      }),
    ).toBe(1);
    expect(err).toEqual(["Login cancelled; nothing was stored.\n"]);
    expect(failures).toEqual([{ kind: "cancelled" }]);
  });

  it("leaves a failure that already says what to do as it is", () => {
    expect(
      signInFailureWords(new OAuthError("port 1455 is in use", undefined, "port_in_use"), "x"),
    ).toBeUndefined();
    expect(signInFailureWords(new Error("disk full"), "x")).toBeUndefined();
  });

  it("the chat says the same in one line", () => {
    expect(signInFailureLine("xAI (Grok)", { what: "it did not work.", tryKey: false })).toBe(
      "xAI (Grok) sign-in failed: it did not work. Nothing was stored.",
    );
  });
});
