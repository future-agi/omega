// A stand-in for HashiCorp Vault's KV version 2 read endpoint on loopback, for vault.ts's test and
// output script: GET /v1/secret/data/<path>[?version=<n>] with an X-Vault-Token header, answered with
// the KV v2 response body ({ data: { data, metadata } }). It records every request it gets.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export const STAND_IN_VAULT_TOKEN = "stand-in-vault-token";

export interface VaultRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly status: number;
}

interface KvVersion {
  readonly data: Record<string, string>;
  readonly deletionTime?: string;
}

/** path -> versions, oldest first; the last one is current. */
const SECRETS: Record<string, readonly KvVersion[]> = {
  "orders/api": [
    { data: { orders_token: "tok-orders-v1" } },
    { data: { orders_token: "tok-orders-v2" } },
    { data: { orders_token: "tok-orders-v3" } }
  ],
  "billing/api": [{ data: { billing_token: "tok-billing" }, deletionTime: "2026-09-27T12:00:00.000Z" }]
};
const FORBIDDEN = new Set(["admin/api"]);
const BROKEN = new Set(["broken/api"]);

export async function startStandInVault(token = STAND_IN_VAULT_TOKEN) {
  const received: VaultRequest[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://vault.local");
    const answer = (status: number, body: unknown) => {
      received.push({ method: request.method ?? "", url: `${url.pathname}${url.search}`, headers: request.headers, status });
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const path = url.pathname.replace(/^\/v1\/secret\/data\//, "");
    if (request.method !== "GET" || path === url.pathname) return answer(405, { errors: [] });
    if (request.headers["x-vault-token"] !== token || FORBIDDEN.has(path)) {
      return answer(403, { errors: ["1 error occurred:\n\t* permission denied\n\n"] });
    }
    if (BROKEN.has(path)) return answer(500, { errors: ["internal error"] });
    const versions = SECRETS[path];
    const wanted = Number(url.searchParams.get("version") ?? versions?.length ?? 0);
    const version = versions?.[wanted - 1];
    if (version === undefined) return answer(404, { errors: [] });
    return answer(200, {
      request_id: `req-${received.length + 1}`,
      lease_id: "",
      renewable: false,
      lease_duration: 0,
      data: {
        data: version.data,
        metadata: {
          created_time: "2026-09-20T09:00:00.000Z",
          custom_metadata: null,
          deletion_time: version.deletionTime ?? "",
          destroyed: false,
          version: wanted
        }
      },
      wrap_info: null,
      warnings: null,
      auth: null
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { url: `http://127.0.0.1:${String(port)}`, received, stop };
}
