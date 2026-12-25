import { cpSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { serveCommand } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));

// The 401 bodies a caller without a valid token gets, byte for byte: they carry no deployment configuration (no token file,
// no path). No credential is `unauthorized`; a presented credential the server does not accept is `invalid_token`
// (RFC 6750 section 3.1), one answer for every refused credential.
const REFUSAL = "This request carries no valid bearer token for this agent server.";
const INVALID_TOKEN_REFUSAL = "This request's bearer token is not accepted by this agent server. Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed.";
const NO_TOKEN = { code: "unauthorized", message: REFUSAL, challenge: 'Bearer realm="omega-studio"' };
const WRONG_TOKEN = { code: "invalid_token", message: INVALID_TOKEN_REFUSAL, challenge: 'Bearer error="invalid_token"' };

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

describe("omega serve's missing-token refusal", () => {
  it("is the same fixed body with a --token-file inside the project, for no token and for a wrong one", { timeout: 60_000 }, async () => {
    const port = await freePort();
    // A copy of the fixture project under the package's ignored .omega/ (where @omega/core resolves), with the token file inside it.
    const project = fileURLToPath(new URL(`../.omega/missing-token-body-${port}`, import.meta.url));
    cpSync(FIXTURE, project, { recursive: true });
    const tokenFile = path.join(project, ".omega", "serve", "token");
    const store = path.join(project, ".omega", "runs.sqlite");
    const lines: string[] = [];
    const stop = new AbortController();
    const running = serveCommand(["--project", project, "--port", String(port), "--store", store, "--token-file", tokenFile, "--create-token-file"],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 200 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status, lines.join("\n")).toBe(200);
      const bodies: string[] = [];
      const wrongTokenBodies: string[] = [];
      const cases = [
        { headers: {}, expected: NO_TOKEN },
        { headers: { authorization: "Bearer not-the-token" }, expected: WRONG_TOKEN },
        { headers: { authorization: "Bearer also-not-the-token" }, expected: WRONG_TOKEN }
      ];
      for (const { headers, expected } of cases) {
        for (const route of ["/studio/v1/info", "/studio/v1/runs"]) {
          const refused = await fetch(`${base}${route}`, { headers });
          expect(refused.status).toBe(401);
          expect(refused.headers.get("www-authenticate")).toBe(expected.challenge);
          const body = await refused.text();
          bodies.push(body);
          if (expected === WRONG_TOKEN) wrongTokenBodies.push(body);
          expect(JSON.parse(body)).toEqual({ error: { code: expected.code, message: expected.message, details: { expects: "serve_token" } } });
        }
      }
      // Every refused credential gets the same bytes: the body never says which token was sent or why it failed.
      expect(new Set(wrongTokenBodies).size).toBe(1);
      for (const body of bodies) {
        expect(body).not.toContain("token-file");
        expect(body).not.toContain(".omega");
        expect(body).not.toMatch(/[\\/]/u);
      }
    } finally {
      stop.abort();
      await running;
      rmSync(project, { recursive: true, force: true });
    }
  });
});
