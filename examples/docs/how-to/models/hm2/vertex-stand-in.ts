// Test plumbing for use-vertex-ai.ts: a service-account key file holding a throwaway RSA key
// (generated on each run, never committed), and a stand-in for Google's token endpoint in front of
// the wire replay. Nothing here reaches Google.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { markTestFetch } from "@omega/core/testing";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const MINTED_TOKEN = "vertex-access-token";

/** The Chat Completions URL of Vertex AI's OpenAI-compatible endpoint for a project, on `global`. */
export function vertexChatUrl(project: string, location = "global"): string {
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${location}/endpoints/openapi/chat/completions`;
}

/** Write a key file with a fresh RSA key and point OMEGA_VERTEX_CREDS at it until `cleanup()`. */
export function throwawayKeyFile(): { readonly file: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-vertex-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(dir, "key.json");
  writeFileSync(file, JSON.stringify({
    type: "service_account",
    client_email: "omega-agent@my-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" })
  }));
  const previous = process.env.OMEGA_VERTEX_CREDS;
  process.env.OMEGA_VERTEX_CREDS = file;
  return {
    file,
    cleanup() {
      if (previous === undefined) delete process.env.OMEGA_VERTEX_CREDS;
      else process.env.OMEGA_VERTEX_CREDS = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

export interface TokenEndpointLog {
  /** One entry per token request: the grant type and whether the assertion is a signed JWT. */
  readonly exchanges: { readonly grantType: string | null; readonly signedJwt: boolean }[];
  /** The Authorization header of every other request, in order. */
  readonly authorizations: string[];
  restore(): void;
}

/**
 * Answer Google's token endpoint in this process and pass every other request on to the `fetch`
 * installed before (the wire replay), recording the bearer each model request carried. With
 * `refuse`, the token endpoint answers that HTTP status with Google's `invalid_grant` body instead.
 */
export function standInTokenEndpoint(options: { readonly refuse?: number } = {}): TokenEndpointLog {
  const next = globalThis.fetch;
  const exchanges: { grantType: string | null; signedJwt: boolean }[] = [];
  const authorizations: string[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body));
      exchanges.push({
        grantType: form.get("grant_type"),
        signedJwt: (form.get("assertion") ?? "").split(".").length === 3
      });
      if (options.refuse !== undefined) {
        const body = { error: "invalid_grant", error_description: "Invalid JWT Signature." };
        return new Response(JSON.stringify(body), { status: options.refuse });
      }
      return new Response(JSON.stringify({ access_token: MINTED_TOKEN, expires_in: 3600 }), {
        headers: { "content-type": "application/json" }
      });
    }
    authorizations.push(new Headers(init?.headers).get("authorization") ?? "(none)");
    return next(input, init);
  }) as typeof fetch);
  return { exchanges, authorizations, restore: () => { globalThis.fetch = next; } };
}
