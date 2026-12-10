import { request as httpRequest } from "node:http";

import { describe, expect, it } from "vitest";

import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

/** Every URL here is made up. The egress proxy is the real one; nothing leaves 127.0.0.1. */
type Internals = {
  startOriginPolicyProxy(policy: undefined, sessionId: string | undefined): Promise<unknown>;
  originPolicyProxy: { server: string } | undefined;
  originPolicyProxyCredentials: { username: string; password: string } | undefined;
  urlRefusedByNote(url: string): boolean;
  closeOriginPolicyProxy(): Promise<void>;
};

function viaProxy(server: string, credentials: { username: string; password: string }, url: string): Promise<number> {
  const proxyUrl = new URL(server);
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), method: "GET", path: url, headers: { host: new URL(url).host, "proxy-authorization": authorization } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

describe("round 5: an address refusal reaches the network log's note", () => {
  it("the real proxy's onDenied for a private address holds the URL the browser's request.url() reports", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, refusePrivateAddresses: true }) as unknown as Internals;
    try {
      await provider.startOriginPolicyProxy(undefined, undefined);
      const browserUrl = "http://127.0.0.1:9/secret/path?key=made-up#made-up-fragment";
      expect(provider.urlRefusedByNote(browserUrl)).toBe(false);
      const status = await viaProxy(provider.originPolicyProxy!.server, provider.originPolicyProxyCredentials!, browserUrl.split("#")[0]!);
      expect(status).toBe(451);
      // refusalKey of the browser's request.url() (fragment included) is the key the proxy's denial was noted under.
      expect(provider.urlRefusedByNote(browserUrl)).toBe(true);
      expect(provider.urlRefusedByNote("http://127.0.0.1:9/other")).toBe(false);
    } finally { await provider.closeOriginPolicyProxy(); }
  });
});
