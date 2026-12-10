// One title on every omega serve key card. A page reaches omega serve's gate two ways: the 401 names omega serve (the
// card in ReconnectView.tsx) or the public /health answer does (the card in KeyFacts.tsx). Both cards, for a tab with no
// token and for a refused one, carry the title the serve docs and the agents journey read (key-facts-copy.ts SERVE_TITLE).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import * as facts from "./key-facts-copy.js";
import * as copy from "./reconnect-copy.js";

const TITLE = "Studio needs the server token.";
const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const ORIGIN = "http://127.0.0.1:4191";
const SERVE_REFUSAL = "This request carries no valid bearer token for this agent server.";
const SERVE_HEALTH = { status: "ok", worker: "ready", deployment: null, stopped: null };
const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const titleOf = (html: string) => html.match(/<h1 id="gate-title"[^>]*>([^<]*)<\/h1>/)?.[1]?.replace(/&#x27;/g, "'");

/** The gate a tab reaches: every /studio/v1 request refused with omega serve's 401; /health answers as `health` says. */
async function gate(key: string | undefined, health: () => Promise<Response>): Promise<string> {
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    return url.endsWith("/health") ? health() : json(401, { error: { code: "unauthorized", message: SERVE_REFUSAL } });
  }));
  vi.stubGlobal("window", { location: { origin: ORIGIN } });
  const connection = new StudioConnection(ORIGIN, key);
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("the omega serve key card title", () => {
  it("is one text: the reconnect card's title is the key card's", () => {
    expect(facts.SERVE_TITLE).toBe(TITLE);
    expect(copy.SERVE_TITLE).toBe(facts.SERVE_TITLE);
  });

  it("every serve key gate (named by the 401 or by /health, with no token or a refused one) shows that title", async () => {
    const health = { "the 401 names omega serve": () => json(404, {}), "/health names omega serve": () => json(200, SERVE_HEALTH) };
    for (const [how, answer] of Object.entries(health)) {
      for (const key of [undefined, KEY]) {
        const html = await gate(key, answer);
        expect(html, how).toContain(`data-gate="${key === undefined ? "no-token" : "rejected"}"`);
        expect(html, how).toContain('data-server="serve"');
        expect(titleOf(html), `${how}, ${key === undefined ? "no token" : "refused token"}`).toBe(TITLE);
      }
    }
  });
});
