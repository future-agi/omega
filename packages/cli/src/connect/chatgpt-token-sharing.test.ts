import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand } from "../auth-command.js";
import { formatLoginTimedOutLine } from "../chat/tui/pending-login.js";
import { otherChatGptSignIn } from "./chatgpt-token-sharing.js";
import { OmegaConnectStore } from "./store.js";

const CLIENT = "issued-client-omega-test";

let home = "";
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-token-sharing-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Sign in through `omega auth login` with a stand-in vendor; returns the address the person was sent to. */
async function signIn(
  vendor: string,
  flags: readonly string[] = [],
  refusal?: Response,
): Promise<{ readonly url: URL; readonly code: number; readonly output: string }> {
  let url: URL | undefined;
  let output = "";
  const answer = (address: string): { code: string; state: string; clientId: string } => {
    url = new URL(address);
    return { code: "test-code", state: url.searchParams.get("state") ?? "", clientId: CLIENT };
  };
  const io = {
    stdout: {
      write: (text: string) => {
        output += text;
        return true;
      },
    },
    stderr: {
      write: (text: string) => {
        output += text;
        return true;
      },
    },
    env: { OMEGA_HOME: home, OMEGA_TELEMETRY: "0" },
    store: new OmegaConnectStore({ dir: home }),
    isTty: true,
    openBrowser: () => undefined,
    autoCallback: answer,
    prompt: async () => {
      const { code, state, clientId } = answer(
        /https:\/\/auth\.openai\.com\S+/u.exec(output)?.[0] ?? "",
      );
      return `http://127.0.0.1:1455/auth/callback?code=${code}&state=${state}&client_id=${clientId}`;
    },
    fetch: (async () => {
      if (refusal !== undefined) return refusal;
      const claims = {
        aud: CLIENT,
        nonce: url?.searchParams.get("nonce"),
        sub: "user-1",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
      };
      return Response.json({
        access_token: "test-access",
        refresh_token: "test-refresh",
        id_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
        scope: "openid chatgpt.tokens.use.direct",
        expires_in: 3600,
      });
    }) as unknown as typeof fetch,
  };
  const code = await authCommand(
    ["login", `--${vendor}`, "--oauth", "--accept-subscription-terms", ...flags],
    io as unknown as Parameters<typeof authCommand>[1],
  );
  if (url === undefined) throw new Error(`no sign-in address was shown: ${output}`);
  return { url, code, output };
}

describe("a ChatGPT sign-in with token sharing", () => {
  it("sends the same parameters as before to the same address", async () => {
    const { url, code } = await signIn("openai-chatgpt", ["--browser"]);
    expect(code).toBe(0);
    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "agent_name_hint",
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "ext_agent_host_id",
      "nonce",
      "redirect_uri",
      "resource",
      "response_type",
      "scope",
      "state",
    ]);
    expect(url.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f]{32}$/);
  });
});

describe("a ChatGPT sign-in that fails", () => {
  const OTHER =
    'There is another ChatGPT sign-in: "ChatGPT (OpenAI)" in the list, or `omega login openai --oauth`.';
  const refused = (): Response => Response.json({ error: "invalid_request" }, { status: 400 });

  it("names the other ChatGPT sign-in after token sharing, and only then", async () => {
    const sharing = await signIn("openai-chatgpt", ["--browser"], refused());
    expect(sharing.code).toBe(1);
    expect(sharing.output).toContain("OAuth login failed: ");
    expect(sharing.output.trimEnd().split("\n").at(-1)).toBe(OTHER);
    expect(otherChatGptSignIn("openai")).toBe("");
    expect((await signIn("openai-chatgpt", ["--browser"])).output).not.toContain(OTHER);
  });

  it("names it in chat as well when the browser never came back", () => {
    const line = (vendor: string, label: string): string =>
      formatLoginTimedOutLine({ vendor, label, flow: "browser" }, 300_000);
    expect(line("openai-chatgpt", "ChatGPT subscription (token sharing)")).toBe(
      `ChatGPT subscription (token sharing) browser login timed out after 5:00 — the browser never called back; nothing was stored. ${OTHER}`,
    );
    expect(line("openai", "ChatGPT (OpenAI)")).toBe(
      "ChatGPT (OpenAI) browser login timed out after 5:00 — the browser never called back; nothing was stored.",
    );
  });
});
