import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { STUDIO_CORS_EXPOSED_HEADERS, STUDIO_CORS_REQUEST_HEADERS } from "@omega/studio-protocol";
import { ServeOriginPolicy } from "./origin-policy.js";

const ORIGIN = "https://app.example";
const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);

function preflightHeaders(policy: ServeOriginPolicy): Record<string, string> {
  let written: Record<string, string> | undefined;
  const res = { writeHead: (_status: number, headers: Record<string, string>) => { written = headers; return res; }, end: () => res };
  const req = { headers: { origin: ORIGIN, "access-control-request-method": "GET", "access-control-request-headers": "authorization, a2a-version, if-none-match" } };
  policy.preflight(req as unknown as IncomingMessage, res as unknown as ServerResponse, ORIGIN);
  expect(written).toBeDefined();
  return written!;
}

describe("serve CORS for A2A discovery from an allowed browser origin", () => {
  const policy = new ServeOriginPolicy([ORIGIN]);

  it("lets the preflight allow the A2A-Version and If-None-Match request headers", () => {
    const allowed = list(preflightHeaders(policy)["access-control-allow-headers"]);
    expect(allowed).toEqual(expect.arrayContaining(["a2a-version", "if-none-match"]));
  });

  it("lets the preflight allow the A2A-Extensions request header and exposes the activated A2A-Extensions answer", () => {
    let written: Record<string, string> | undefined;
    const res = { writeHead: (_status: number, headers: Record<string, string>) => { written = headers; return res; }, end: () => res };
    const req = { headers: { origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "authorization, a2a-version, a2a-extensions" } };
    policy.preflight(req as unknown as IncomingMessage, res as unknown as ServerResponse, ORIGIN);
    expect(list(written?.["access-control-allow-headers"])).toEqual(expect.arrayContaining(["a2a-version", "a2a-extensions"]));
    expect(list(policy.corsHeaders(ORIGIN)["access-control-expose-headers"])).toContain("a2a-extensions");
  });

  it("keeps every Studio request header the preflight already allowed", () => {
    expect(list(preflightHeaders(policy)["access-control-allow-headers"])).toEqual(expect.arrayContaining([...STUDIO_CORS_REQUEST_HEADERS]));
  });

  it("exposes ETag to the page, beside every Studio exposed header", () => {
    const exposed = list(policy.corsHeaders(ORIGIN)["access-control-expose-headers"]);
    expect(exposed).toContain("etag");
    expect(exposed).toEqual(expect.arrayContaining([...STUDIO_CORS_EXPOSED_HEADERS]));
  });

  it("still refuses an origin that was not allowed", () => {
    const decision = policy.decide({ headers: { origin: "https://evil.example", host: "agent.example" } } as unknown as IncomingMessage);
    expect(decision.kind).toBe("refused");
  });
});
