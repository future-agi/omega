import "@omega/core";
import { describe, expect, it } from "vitest";
import { runCodePasteLogin } from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS } from "./providers.js";

/**
 * DigitalOcean over ssh, in a container or with `--headless`: the browser is on another computer, so its last address
 * does not load there and is pasted. A forwarded port still brings the answer to the listener by itself.
 */

const { redirectUri: _fixed, ...provider } = CONNECT_OAUTH_PROVIDERS.digitalocean!;

/** Signs in; `person` gets the callback address and this sign-in's state each time it is asked, and says what it pastes. */
async function signIn(
  person: (callback: URL, state: string, asked: number) => string | Promise<string>,
) {
  const seen = { log: "", asked: 0, masked: [] as (boolean | undefined)[], closed: 0 };
  let callback!: URL;
  let state!: string;
  const result = runCodePasteLogin({
    provider,
    log: (line) => {
      seen.log += line;
      const address = /https:\S+/.exec(line)?.[0];
      if (address === undefined) return;
      callback = new URL(new URL(address).searchParams.get("redirect_uri")!);
      state = new URL(address).searchParams.get("state")!;
    },
    prompt: async (_question, options) => {
      seen.masked.push(options?.masked);
      seen.asked += 1;
      return await person(callback, state, seen.asked);
    },
    closePrompt: () => {
      seen.closed += 1;
    },
  });
  return { result: await result, seen };
}

const ended = (callback: URL, state: string) =>
  `${callback.href}#access_token=do-token-1&token_type=bearer&expires_in=3600&state=${encodeURIComponent(state)}`;

describe("an implicit sign-in with the browser on another computer", () => {
  it("asks for the address the browser ended on, hidden, and signs in with it", async () => {
    const { result, seen } = await signIn((callback, state) => ended(callback, state));
    expect(result.accessToken.reveal()).toBe("do-token-1");
    expect(result.authMode).toBe("oauth");
    expect(seen.masked).toEqual([true]);
    expect(seen.log).toContain("On another computer that page does not load.");
    expect(seen.log).not.toContain("do-token-1");
  });

  it("takes the address in quotes or angle brackets", async () => {
    for (const [open, close] of ['""', "''", "<>"]) {
      const { result, seen } = await signIn(
        (callback, state) => `${open}${ended(callback, state)}${close}`,
      );
      expect(result.accessToken.reveal()).toBe("do-token-1");
      expect(seen.asked).toBe(1);
    }
  });

  it("asks again after another sign-in's address and after half an address", async () => {
    const { result, seen } = await signIn((callback, state, asked) =>
      asked === 1 ? ended(callback, "old") : asked === 2 ? "do-token-1" : ended(callback, state),
    );
    expect(result.accessToken.reveal()).toBe("do-token-1");
    expect(seen.log).toContain("That address belongs to another sign-in, so it was not used.");
    expect(seen.log).toContain("That is not the whole address.");
  });

  it("never signs in with an address that does not carry this sign-in's state", async () => {
    await expect(signIn((callback) => ended(callback, "old"))).rejects.toThrow(
      /belongs to another sign-in \(state mismatch\)/,
    );
    await expect(signIn((callback) => `${callback.href}#access_token=do-token-1`)).rejects.toThrow(
      "no whole address was pasted.",
    );
  });

  it("a cancel in the browser, or nothing pasted, ends it", async () => {
    await expect(
      signIn(
        (callback, state) =>
          `${callback.href}?error=access_denied&state=${encodeURIComponent(state)}`,
      ),
    ).rejects.toMatchObject({ vendor: { code: "access_denied" } });
    await expect(signIn(() => "")).rejects.toThrow("no address pasted");
  });

  it("a forwarded port still signs in by itself, and the question is taken back", async () => {
    const { result, seen } = await signIn(async (callback, state) => {
      const answer = await fetch(new URL("/auth/token", callback), {
        method: "POST",
        body: JSON.stringify({ access_token: "do-token-2", state }),
      });
      expect(answer.status).toBe(200);
      return await new Promise<string>(() => undefined);
    });
    expect(result.accessToken.reveal()).toBe("do-token-2");
    expect(seen.closed).toBe(1);
  });
});
