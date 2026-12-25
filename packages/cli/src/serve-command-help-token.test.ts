import { SERVE_TOKEN_ENV } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { serveHelp } from "./serve-command.js";

describe("omega serve --help: which requests need the bearer token (site gate CD)", () => {
  it("names the token-free and origin-checked requests the front server actually admits", () => {
    // Exact bytes of site claims gate CD activation-001, unit CD1. The help once said every request but
    // GET /health, /docs and the OpenAPI document needs the token, leaving out HEAD, OPTIONS preflights and
    // the --studio page and assets, which the front server also admits without a token.
    const approved = [
      "GET/HEAD /health needs no bearer token; GET/HEAD /docs and /studio/v1/openapi.json are token-free but origin-checked.",
      `On a loopback address, or with an auth handler, and unless --no-studio is given, GET/HEAD /, /index.html and /assets/* are also token-free but origin-checked. OPTIONS is origin-checked, not token-checked. Other requests need the token from --token-file or ${SERVE_TOKEN_ENV}`
    ].join("\n");
    const help = serveHelp();
    expect(help).toContain(approved);
    expect(help).not.toContain("Every request but GET /health");
  });

  it("names the variable that holds the platform's own token digest", () => {
    expect(serveHelp()).toContain("OMEGA_SERVE_PLATFORM_TOKEN_DIGEST may hold the digest of a second token");
  });
});
