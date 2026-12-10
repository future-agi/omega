// A stand-in for Google's token and Vertex AI predict endpoints, for the embeddings tests: no network,
// no credentials. It records every request and answers :predict with a vector per instance that
// marks which of a few business words the text contains, so the ranking is the stub's, not Vertex's.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface StubRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

const BUSINESS = [["revenue", "business", "performing"], ["churn", "customer", "business"], ["office"]];

/** A service-account key file with a freshly generated RSA key, in a temporary directory. */
export function writeTestServiceAccount(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(mkdtempSync(join(tmpdir(), "omega-vertex-sa-")), "key.json");
  writeFileSync(file, JSON.stringify({
    client_email: "docs@example-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" })
  }));
  return file;
}

/** Replace globalThis.fetch with the stub until `restore()` is called. */
export function installVertexStub(options: { readonly failPredict?: boolean } = {}) {
  const requests: StubRequest[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw.startsWith("{") ? JSON.parse(raw) : raw;
    requests.push({ url, authorization: headers.get("authorization"), body });
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "stub-access-token", expires_in: 3600 });
    }
    if (url.endsWith(":predict")) {
      if (options.failPredict === true) return new Response("quota exceeded", { status: 429 });
      const instances = (body as { instances: { content: string }[] }).instances;
      const predictions = instances.map(({ content }) => ({
        // 768 numbers, the embedder's default length: the topic dimensions, then zeros.
        embeddings: { values: [...BUSINESS.map((words) => (words.some((w) => content.toLowerCase().includes(w)) ? 1 : 0)), ...new Array(768 - BUSINESS.length).fill(0)] }
      }));
      return Response.json({ predictions });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { requests, restore: () => void (globalThis.fetch = previous) };
}
