// Test plumbing for the managed-service pages, never shown on a page. Each SaaS driver ships an
// in-process fake of the service's REST surface, used by its conformance kit; the memory fakes are
// left out of the package build, so this file imports their TypeScript source by path. A `fetch`
// adapter puts each fake behind the URL the store's own fetch client calls, so the examples run as
// written, headers and signing included, with no network and no account.
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAzureAISearchFakeService,
  type AzureAISearchFakeService
} from "../../../../../packages/memory/src/backends/memory-azure-ai-search-fake.ts";
import {
  createFakeNeptuneTransport,
  type FakeNeptuneTransport
} from "../../../../../packages/memory/src/backends/memory-neptune-fake.ts";
import {
  createFakeNeptuneAnalyticsTransport,
  type FakeNeptuneAnalyticsOptions,
  type FakeNeptuneAnalyticsTransport
} from "../../../../../packages/memory/src/backends/memory-neptune-analytics-fake.ts";
import {
  createFakeS3VectorsTransport,
  type FakeS3VectorsTransport,
  type FakeS3VectorsTransportOptions
} from "../../../../../packages/memory/src/backends/memory-s3-vectors-fake.ts";
import {
  createVertexVectorSearchFakeService,
  type VertexVectorSearchFakeOptions,
  type VertexVectorSearchFakeService
} from "../../../../../packages/core/dist/memory-vertex-vector-search-fake.js";

export interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}

type Handler = (method: string, url: URL, body: string, headers: Record<string, string>) => Promise<unknown>;

/** A `fetch` that records each request and answers it from `handle`; a thrown fake error becomes the
 * HTTP status its message names (`... 404: ...`), so the store sees what a real service returns. */
function adapter(handle: Handler): { fetch: typeof fetch; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const run = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    seen.push({ method, url: url.href, headers });
    try {
      const result = await handle(method, url, init?.body === undefined ? "" : String(init.body), headers);
      return new Response(result === undefined ? "" : JSON.stringify(result), { status: 200 });
    } catch (error) {
      // A fake that carries its own HTTP status and error body (Vertex's) is answered with them;
      // the others name the status in the message, as in `fake-s3vectors 404: ...`.
      const typed = error as Error & { status?: unknown; body?: unknown };
      if (typeof typed.status === "number" && typed.body !== undefined) return Response.json(typed.body, { status: typed.status });
      const status = Number(/\b([45]\d\d): /.exec(typed.message)?.[1] ?? 400);
      return Response.json({ error: { message: typed.message } }, { status });
    }
  };
  return { fetch: run as typeof fetch, seen };
}

/** Azure AI Search: `{endpoint}{path}?api-version=…` onto the fake's `request(method, path, body)`. */
export function azureSearchStandIn(endpoint = "https://my-service.search.windows.net") {
  const service: AzureAISearchFakeService = createAzureAISearchFakeService();
  const { fetch, seen } = adapter(async (method, url, body) => {
    if (url.origin !== new URL(endpoint).origin) throw new Error(`404: unknown host ${url.host}`);
    const params = new URLSearchParams(url.search);
    params.delete("api-version");
    const rest = params.toString();
    const path = decodeURIComponent(url.pathname) + (rest.length > 0 ? `?${rest}` : "");
    return service.client.request(method, path, body.length > 0 ? JSON.parse(body) : undefined);
  });
  return { service, fetch, seen };
}

/** Neptune Database: `POST {endpoint}/openCypher`, form-encoded, onto the fake's `openCypher`. */
export function neptuneStandIn(endpoint = "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182") {
  const transport: FakeNeptuneTransport = createFakeNeptuneTransport();
  const { fetch, seen } = adapter(async (method, url, body) => {
    if (method !== "POST" || url.href !== `${endpoint}/openCypher`) throw new Error(`404: ${method} ${url.href}`);
    const form = new URLSearchParams(body);
    const parameters = form.get("parameters");
    return transport.openCypher(form.get("query") ?? "", parameters === null ? undefined : JSON.parse(parameters));
  });
  return { transport, fetch, seen };
}

/** Neptune Analytics: `POST {endpoint}/queries`, JSON, onto the fake's `executeQuery`. */
export function neptuneAnalyticsStandIn(endpoint: string, options: FakeNeptuneAnalyticsOptions = {}) {
  const transport: FakeNeptuneAnalyticsTransport = createFakeNeptuneAnalyticsTransport(options);
  const { fetch, seen } = adapter(async (method, url, body) => {
    if (method !== "POST" || url.href !== `${endpoint}/queries`) throw new Error(`404: ${method} ${url.href}`);
    const payload = JSON.parse(body) as { query: string; language: string; parameters?: Record<string, unknown> };
    if (payload.language !== "OPEN_CYPHER") throw new Error(`400: language ${payload.language}`);
    return transport.executeQuery(payload.query, payload.parameters);
  });
  return { transport, fetch, seen };
}

/** S3 Vectors: `POST {endpoint}/{Operation}`, JSON, onto the fake's `request(operation, body)`. */
export function s3VectorsStandIn(endpoint: string, options: FakeS3VectorsTransportOptions) {
  const transport: FakeS3VectorsTransport = createFakeS3VectorsTransport(options);
  const { fetch, seen } = adapter(async (method, url, body) => {
    if (method !== "POST" || url.origin !== new URL(endpoint).origin) throw new Error(`404: ${method} ${url.href}`);
    return transport.request(url.pathname.slice(1), JSON.parse(body));
  });
  return { transport, fetch, seen };
}

/**
 * Vertex AI Vector Search: the fake's transport already takes full URLs. The adapter also answers
 * Google's OAuth token endpoint, so a service-account key signs in for real, and `aliases` maps a
 * host the example uses (a private endpoint, a custom control plane) onto the one the fake answers.
 */
export function vertexVectorSearchStandIn(options: VertexVectorSearchFakeOptions & { aliases?: Record<string, string> } = {}) {
  const service: VertexVectorSearchFakeService = createVertexVectorSearchFakeService(options);
  const tokenRequests: string[] = [];
  const { fetch, seen } = adapter(async (method, url, body) => {
    if (url.href === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(body).get("assertion") ?? "";
      tokenRequests.push(assertion);
      if (assertion.split(".").length !== 3) throw new Error("400: invalid_grant");
      return { access_token: "ya29.token-for-tests", expires_in: 3600, token_type: "Bearer" };
    }
    const target = options.aliases?.[url.origin];
    const href = target === undefined ? url.href : `${target}${url.pathname}${url.search}`;
    return service.transport.request(method, decodeURIComponent(href), body.length > 0 ? JSON.parse(body) : undefined);
  });
  return { service, fetch, seen, tokenRequests };
}

/** The index a Vertex example opens against, pointed at the fake's resource names. */
export function vertexIndexFor(service: VertexVectorSearchFakeService) {
  return {
    indexName: service.indexName,
    endpointName: service.endpointName,
    deployedIndexId: service.deployedIndexId,
    queryBaseUrl: service.queryBaseUrl,
    vectorDimensions: service.dimensions
  };
}

/** Write a service-account key file with a fresh RSA key, the shape Google issues. */
export function writeTestServiceAccount(dir: string): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(dir, "service-account.json");
  writeFileSync(
    file,
    JSON.stringify({
      type: "service_account",
      client_email: "memory-bot@my-project.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    })
  );
  return file;
}

/** The indexes an S3 Vectors store opens against, provisioned the way the store requires. */
export function s3VectorsIndexes(prefix = "omega-memory", dimension = 3): FakeS3VectorsTransportOptions["indexes"] {
  return {
    [`${prefix}-records`]: { dimension: 1, nonFilterableMetadataKeys: ["record"] },
    [`${prefix}-vectors`]: { dimension, nonFilterableMetadataKeys: ["exact"] }
  };
}

/** Test credentials: the shape AWS issues, with values that sign nothing real. */
export const TEST_AWS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-a-real-key" } as const;

/** Set the standard AWS variables for the length of `body`, then restore what was there. */
export async function withAwsEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const names = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The environment `awsCredentialsFromEnvironment()` reads, built from `TEST_AWS`. */
export const TEST_AWS_ENV = { AWS_ACCESS_KEY_ID: TEST_AWS.accessKeyId, AWS_SECRET_ACCESS_KEY: TEST_AWS.secretAccessKey };
