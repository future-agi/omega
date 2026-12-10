// Amazon OpenSearch Service with IAM, or any cluster that wants signed requests: a `fetch` that has
// each request signed by a signer you supply, such as your AWS SDK's SigV4 signer for service `es`.
import { OpenSearchMemoryStore } from "@omega/memory";

export interface SignableRequest {
  readonly method: string;
  readonly protocol: string;
  readonly hostname: string;
  readonly port?: number;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export interface RequestSigner {
  sign(request: SignableRequest): Promise<{ readonly headers: Record<string, string> }>;
}

export function signedFetch(signer: RequestSigner, send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : undefined; // (1)
    const signed = await signer.sign({
      method: init?.method ?? "GET",
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port !== "" ? { port: Number(url.port) } : {}),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams), // (2)
      headers: { ...(init?.headers as Record<string, string>), host: url.host },
      ...(body !== undefined ? { body } : {})
    });
    const headers = { ...signed.headers };
    delete headers.host; // (3)
    return send(url, { ...init, headers });
  };
}

export async function main(url: string, signer: RequestSigner) {
  const opensearch = { url, fetch: signedFetch(signer) };
  const store = await OpenSearchMemoryStore.open({ opensearch }); // (4)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Snapshots are kept for thirty days." });
  const records = await store.list();
  await store.close();
  return records;
}
