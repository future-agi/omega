// Test plumbing for the Vertex AI examples: a service-account key file with a throwaway RSA key
// (generated per test, never committed), and a stand-in for Google's token endpoint. Model calls
// go to the wire replay or to the native Gemini stand-in in support-checks.ts.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markTestFetch } from "@omega/core/testing";

export const COMPAT_URL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";
export const NATIVE_URL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-3.5-flash";

/** A key file with a fresh RSA key, pointed at by OMEGA_VERTEX_CREDS until cleanup(). */
export function throwawayKeyFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-im1-vertex-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(dir, "key.json");
  writeFileSync(file, JSON.stringify({
    client_email: "docs@my-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" })
  }));
  process.env.OMEGA_VERTEX_CREDS = file;
  return {
    file,
    cleanup: () => {
      delete process.env.OMEGA_VERTEX_CREDS;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Answer Google's token endpoint here and pass every other request on. Records each assertion's shape. */
export function withTokenEndpoint(exchanges: string[]): () => void {
  const next = globalThis.fetch;
  // Marked as a test's stand-in, so a Vertex provider built with no `fetch` sends its model calls here (and on to
  // `next`) instead of to Omega's own transport, which would reach the network.
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(String(init?.body)).get("assertion") ?? "";
      exchanges.push(assertion.split(".").length === 3 ? "signed JWT" : "unsigned");
      return new Response(JSON.stringify({ access_token: "vertex-access-token", expires_in: 3600 }));
    }
    return next(input, init);
  }) as typeof fetch);
  return () => { globalThis.fetch = next; };
}
