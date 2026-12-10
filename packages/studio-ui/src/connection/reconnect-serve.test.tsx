// The key card names the server it talks to. omega serve answers the public `GET /health` without a token
// ({status, worker, deployment, ...}); omega dev's gate refuses it with a 401. Under omega serve the card asks for the
// access token: where it comes from (the token file `omega serve token` writes, or OMEGA_SERVE_TOKEN holding the token,
// not its sha256: digest) and one command that prints it. Under omega dev the card keeps the key file and link words.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { serverFromHealth } from "./server-kind.js";
import { ReconnectView } from "./ReconnectView.js";

const TOKEN = "A".repeat(20) + "_-" + "b".repeat(21);
const ORIGIN = "http://127.0.0.1:8123";
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const SERVE_HEALTH = { status: "ok", worker: "ready", deployment: null, stopped: null };

/** A server that refuses every `/studio/v1` request with a 401; `/health` answers as `health` says. */
async function rendered(key: string | undefined, health: (url: string) => Promise<Response>): Promise<{ html: string; asked: string[] }> {
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(new URL(url).pathname);
    return url.endsWith("/health") ? health(url) : json(401, { error: { code: "unauthorized", message: "no" } });
  }));
  vi.stubGlobal("window", { location: { origin: ORIGIN } });
  const connection = new StudioConnection(ORIGIN, key);
  await connection.probe();
  return { html: renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>), asked };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("the key card names its server", () => {
  it("under omega serve: asks for the access token, names where it comes from and a command that prints it, with no token value", async () => {
    for (const key of [undefined, TOKEN]) {
      const { html, asked } = await rendered(key, () => json(200, SERVE_HEALTH));
      expect(asked).toContain("/health");
      expect(html).toContain(`data-gate="${key === undefined ? "no-token" : "rejected"}"`);
      expect(html).toContain('data-server="serve"');
      expect(text(html)).toBe(
        "Studio Studio needs the server token. This page needs the access token for this omega serve server. " +
        "The token is in the file omega serve reads with --token-file: .omega/serve/token when omega serve token created it. " +
        "OMEGA_SERVE_TOKEN can hold it too, when it holds the token and not its sha256: digest. " +
        "To print the token, run this where you ran omega serve token: cat .omega/serve/token " +
        "Paste the token here, not the sha256: digest that omega serve token prints. The access token Open"
      );
      expect(html).toContain('<code data-testid="token-command">cat .omega/serve/token</code>');
      expect(html).toContain('data-testid="copy-token-command"');
      expect(html).toContain('placeholder="Paste the access token"');
      expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
      expect(html).not.toContain(TOKEN);
      expect(text(html)).not.toMatch(/omega dev|studio\.key|press o/i);
    }
  });

  it("a 503 health answer (starting, draining) is omega serve too", async () => {
    const { html } = await rendered(undefined, () => json(503, { ...SERVE_HEALTH, status: "starting", worker: "starting" }));
    expect(html).toContain('data-server="serve"');
  });

  it("under omega dev (its gate refuses /health with a 401): the key file and link words", async () => {
    const { html } = await rendered(undefined, () => json(401, { error: { code: "unauthorized", message: "no" } }));
    expect(html).toContain('data-server="dev"');
    expect(text(html)).toContain("This tab lost its connection to omega dev.");
    expect(text(html)).toContain(".omega/studio.key");
    expect(text(html)).not.toMatch(/omega serve|access token/);
  });

  it("reads the server from the health answer: a serve body is serve; a refusal, another body or nothing is dev", () => {
    expect(serverFromHealth(200, SERVE_HEALTH)).toBe("serve");
    expect(serverFromHealth(503, { status: "draining", worker: "stopped", deployment: { name: "support-bot", revision: 2 } })).toBe("serve");
    expect(serverFromHealth(401, { error: { code: "unauthorized" } })).toBe("dev");
    expect(serverFromHealth(200, { error: "x" })).toBe("dev");
    expect(serverFromHealth(200, undefined)).toBe("dev");
    expect(serverFromHealth(404, SERVE_HEALTH)).toBe("dev");
  });
});
