import "@omega/core";
import { describe, expect, it } from "vitest";
import { runCodePasteLogin, runOAuthLogin } from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS, type ConnectOAuthProviderConfig } from "./providers.js";

/**
 * A browser tab of an earlier sign-in can reach the address a new sign-in waits on (the port is fixed for some
 * providers). It is turned away and never used, and the sign-in that waits goes on. Real loopback listeners and real
 * HTTP on 127.0.0.1; the providers' token endpoints are stubs.
 */

const BROWSER_VENDORS = Object.values(CONNECT_OAUTH_PROVIDERS)
  .filter(
    (provider): provider is ConnectOAuthProviderConfig =>
      provider !== undefined && provider.supportsBrowserPkce !== false,
  )
  .map((provider) => provider.vendor);

/** The vendor's own settings on a port the system picks, so two runs on one machine do not meet. */
function anyPort(vendor: string): ConnectOAuthProviderConfig {
  const { redirectUri: _fixed, ...provider } = (
    CONNECT_OAUTH_PROVIDERS as Record<string, ConnectOAuthProviderConfig>
  )[vendor]!;
  return provider;
}

function callbackOf(authorizeUrl: string): { readonly callback: URL; readonly state: string } {
  const url = new URL(authorizeUrl);
  const callback = new URL(
    url.searchParams.get("redirect_uri") ?? url.searchParams.get("callback_url")!,
  );
  return { callback, state: url.searchParams.get("state") ?? callback.searchParams.get("state")! };
}

const post = (callback: URL, answer: Record<string, string>) =>
  fetch(new URL("/auth/token", callback), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(answer),
  });

/** What a tab does when it comes back with `answer`: the implicit flow's page posts its fragment, the others load the address. */
async function comeBack(
  provider: ConnectOAuthProviderConfig,
  callback: URL,
  answer: Record<string, string>,
): Promise<Response> {
  if (provider.browserFlow === "implicit") return await post(callback, answer);
  const url = new URL(callback);
  for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
  return await fetch(url);
}

/** A token endpoint that gives every vendor an answer it takes, and counts the codes it was sent. */
function tokenEndpoint(sent: string[]): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response(
      JSON.stringify({
        access_token: "new-access-token",
        key: "new-access-token",
        expires_in: 3600,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
}

describe("an old browser tab that reaches a waiting sign-in", () => {
  it("covers every provider that signs in through the browser", () => {
    expect(BROWSER_VENDORS).toEqual(
      expect.arrayContaining([
        "anthropic",
        "openai",
        "openai-chatgpt",
        "xai",
        "gitlab",
        "digitalocean",
        "openrouter",
        "poe",
      ]),
    );
  });

  // openai-chatgpt needs a signed ID token to finish; it waits in the same handler.
  it.each(BROWSER_VENDORS.filter((vendor) => vendor !== "openai-chatgpt"))(
    "%s: the old tab is turned away, the real one signs in",
    async (vendor) => {
      const provider = anyPort(vendor);
      const pages: string[] = [];
      const sent: string[] = [];
      const result = await runOAuthLogin({
        provider,
        timeoutMs: 5000,
        fetch: tokenEndpoint(sent),
        openBrowser: async (authorizeUrl) => {
          const { callback, state } = callbackOf(authorizeUrl);
          for (const old of [
            { state: "old-state" },
            { state: "old-state", error: "access_denied" },
            {},
          ]) {
            const answer = await comeBack(provider, callback, {
              ...(!("error" in old) ? { code: "old-code", access_token: "old-access-token" } : {}),
              state: "",
              ...old,
            });
            expect(answer.status).toBe(400);
            pages.push(await answer.text());
          }
          const real = await comeBack(provider, callback, {
            code: "new-code",
            access_token: "new-access-token",
            state,
          });
          expect(real.status).toBe(200);
          pages.push(await real.text());
        },
      });
      expect(result.accessToken.reveal()).toBe("new-access-token");
      expect(
        pages
          .slice(0, 3)
          .every((page) =>
            page.includes("This tab belongs to another sign-in, so Omega did not use it."),
          ),
      ).toBe(true);
      expect(pages[3]).toContain("Go back to your terminal.");
      // The protection: nothing an old tab carried is ever sent on.
      expect(sent.join("\n")).not.toContain("old-code");
    },
  );

  it("alone never ends the sign-in: it waits until its time is over, and no code is exchanged", async () => {
    const sent: string[] = [];
    await expect(
      runOAuthLogin({
        provider: anyPort("openai"),
        timeoutMs: 200,
        fetch: tokenEndpoint(sent),
        openBrowser: async (authorizeUrl) => {
          const { callback } = callbackOf(authorizeUrl);
          await comeBack(anyPort("openai"), callback, { code: "old-code", state: "old-state" });
        },
      }),
    ).rejects.toThrow(/timed out waiting for the browser callback/);
    expect(sent).toEqual([]);
  });

  it("the page never says the sign-in worked: the provider can still refuse the code", async () => {
    let page = "";
    await expect(
      runOAuthLogin({
        provider: anyPort("openai"),
        timeoutMs: 5000,
        fetch: (async () =>
          new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
          })) as typeof fetch,
        openBrowser: async (authorizeUrl) => {
          const { callback, state } = callbackOf(authorizeUrl);
          page = await (
            await comeBack(anyPort("openai"), callback, { code: "used-code", state })
          ).text();
        },
      }),
    ).rejects.toMatchObject({ status: 400, vendor: { code: "invalid_grant" } });
    expect(page).toContain("Omega finishes the sign-in there");
    expect(page).not.toMatch(/connected/i);
  });

  it.each(BROWSER_VENDORS)(
    "%s: a refusal that does not name a sign-in ends the waiting one",
    async (vendor) => {
      const provider = anyPort(vendor);
      await expect(
        runOAuthLogin({
          provider,
          timeoutMs: 5000,
          fetch: tokenEndpoint([]),
          openBrowser: async (authorizeUrl) => {
            const { callback } = callbackOf(authorizeUrl);
            callback.search = "";
            await comeBack(provider, callback, { error: "access_denied" });
          },
        }),
      ).rejects.toMatchObject({ code: "refused_by_vendor", vendor: { code: "access_denied" } });
    },
  );

  it("DigitalOcean's page passes on a refusal that comes back in the address's query", async () => {
    const shown = { textContent: "" };
    await expect(
      runOAuthLogin({
        provider: anyPort("digitalocean"),
        timeoutMs: 5000,
        openBrowser: async (authorizeUrl) => {
          const { callback, state } = callbackOf(authorizeUrl);
          const search = `?error=access_denied&state=${encodeURIComponent(state)}`;
          const page = await (await fetch(`${callback.href}${search}`)).text();
          const script = /<script>(.*)<\/script>/s.exec(page)![1]!;
          // The page's own script, with a browser's address bar, document and fetch.
          const run = new Function("location", "document", "fetch", script) as (
            ...browser: unknown[]
          ) => void;
          run({ hash: "", search }, { body: shown }, (path: string, init: RequestInit) =>
            fetch(new URL(path, callback), init),
          );
        },
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "refused_by_vendor",
      vendor: { code: "access_denied" },
    });
    await expect.poll(() => shown.textContent).toContain("You are not signed in.");
  });
});

describe("an old address pasted into a waiting sign-in", () => {
  const paste = async (answers: string[], sent: string[], log: string[]) => {
    let state = "";
    return await runCodePasteLogin({
      provider: anyPort("openrouter"),
      fetch: tokenEndpoint(sent),
      log: (line) => {
        log.push(line);
        const address = /https:\S+/.exec(line)?.[0];
        if (address !== undefined) state = callbackOf(address).state;
      },
      prompt: async () => answers.shift()!.replace("THIS", state),
    });
  };

  it("is said to be another sign-in's and asked for again", async () => {
    const sent: string[] = [];
    const log: string[] = [];
    const result = await paste(
      [
        "http://127.0.0.1:1455/callback?code=old-code&state=old",
        "http://127.0.0.1:1455/callback?code=new-code&state=THIS",
      ],
      sent,
      log,
    );
    expect(result.accessToken.reveal()).toBe("new-access-token");
    expect(log.join("\n")).toContain(
      "That address belongs to another sign-in, so it was not used.",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("new-code");
  });

  it("is never used, however often it is pasted", async () => {
    const sent: string[] = [];
    await expect(
      paste(Array(3).fill("http://127.0.0.1:1455/callback?code=old-code&state=old"), sent, []),
    ).rejects.toThrow(/belongs to another sign-in/);
    expect(sent).toEqual([]);
  });

  it.each(["?", "#"])("a pasted refusal is a refusal, also after %s", async (mark) => {
    await expect(
      paste([`http://127.0.0.1:1455/callback${mark}error=access_denied&state=THIS`], [], []),
    ).rejects.toMatchObject({ vendor: { code: "access_denied" } });
  });

  it.each([`"%"`, "'%'", "<%>"])(
    "the quotes around a pasted address do not count: %s",
    async (around) => {
      const sent: string[] = [];
      const address = "http://127.0.0.1:1455/callback?code=new-code&state=THIS";
      const result = await paste([around.replace("%", address)], sent, []);
      expect(result.accessToken.reveal()).toBe("new-access-token");
      expect(JSON.parse(sent[0]!)).toMatchObject({ code: "new-code" });
    },
  );
});
