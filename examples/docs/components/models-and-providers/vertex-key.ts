// Test plumbing for the Vertex AI examples: a service-account key file with a throwaway RSA key, and
// a stand-in for Google's token endpoint. The model calls themselves go to the wire replay.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { markTestFetch } from "@omega/core/testing";
export const VERTEX_URL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";

/** A service-account key file with a fresh RSA key, and the variable that points at it. */
export function throwawayKeyFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-vertex-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(dir, "key.json");
  writeFileSync(file, JSON.stringify({
    client_email: "docs@my-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" })
  }));
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Answer Google's token endpoint here; send every other request to the replay. */
export function withTokenEndpoint(tokens: string[]): () => void {
  const replayFetch = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(String(init?.body)).get("assertion") ?? "";
      tokens.push(assertion.split(".").length === 3 ? "signed-jwt" : "unsigned");
      return new Response(JSON.stringify({ access_token: "vertex-access-token", expires_in: 3600 }));
    }
    return replayFetch(input, init);
  }) as typeof fetch);
  return () => { globalThis.fetch = replayFetch; };
}

