import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { ServeOriginPolicy } from "./origin-policy.js";

const req = (origin: string) => ({ headers: { origin, host: "agent.example" } }) as unknown as IncomingMessage;
const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
function preflight(policy: ServeOriginPolicy, origin: string): Record<string, string> {
  let written: Record<string, string> | undefined;
  const res = { writeHead: (_status: number, headers: Record<string, string>) => { written = headers; return res; }, end: () => res };
  policy.preflight({ headers: { origin } } as unknown as IncomingMessage, res as unknown as ServerResponse, origin);
  return written!;
}

describe("serve CORS from langgraph.json http.cors", () => {
  it("adds the configured origins to the --allow-origin ones, never narrowing the flags", () => {
    const policy = new ServeOriginPolicy(["https://a.example"], { allowOrigins: ["https://b.example"] });
    expect(policy.decide(req("https://a.example")).kind).toBe("cross");
    expect(policy.decide(req("https://b.example")).kind).toBe("cross");
    expect(policy.decide(req("https://c.example")).kind).toBe("refused");
  });
  it("matches allow_origin_regex against the whole origin", () => {
    const policy = new ServeOriginPolicy([], { allowOriginRegex: "https://[a-z]+\\.example" });
    expect(policy.decide(req("https://app.example")).kind).toBe("cross");
    expect(policy.decide(req("https://app.example.evil.test")).kind).toBe("refused");
    expect(policy.decide(req("https://evil.test")).kind).toBe("refused");
  });
  it("never runs allow_origin_regex on an Origin over 2048 characters", () => {
    const policy = new ServeOriginPolicy([], { allowOriginRegex: "https://[a-z.]+\\.example" });
    const long = `https://${"a".repeat(2100)}.example`;
    expect(policy.decide(req(long)).kind).toBe("refused");
    expect(policy.decide(req(`https://${"a".repeat(100)}.example`)).kind).toBe("cross");
  });
  it("admits any origin for a wildcard, answers with the origin itself and never allows credentials", () => {
    const policy = new ServeOriginPolicy([], { allowOrigins: ["*"] });
    expect(policy.decide(req("https://any.example")).kind).toBe("cross");
    const headers = policy.corsHeaders("https://any.example");
    expect(headers["access-control-allow-origin"]).toBe("https://any.example");
    expect(headers).not.toHaveProperty("access-control-allow-credentials");
    expect(preflight(policy, "https://any.example")).not.toHaveProperty("access-control-allow-credentials");
  });
  it("refuses to be built as a credentialed wildcard", () => {
    expect(() => new ServeOriginPolicy([], { allowOrigins: ["*"], allowCredentials: true })).toThrow(/credentials/);
  });
  it.each(["https://.*", "^https://.+$", ".*", "https://.*\\.com", "https://[a-z]+\\.partner\\.example"])(
    "refuses to be built with credentials and any origin regex: %s", (regex) => {
      expect(() => new ServeOriginPolicy([], { allowOriginRegex: regex, allowCredentials: true })).toThrow(/credentials/);
      const open = new ServeOriginPolicy([], { allowOriginRegex: regex });
      expect(open.corsHeaders("https://eu.partner.example")).not.toHaveProperty("access-control-allow-credentials");
    });
  it("allows credentials only for an explicitly matched origin", () => {
    const policy = new ServeOriginPolicy(["https://flag.example"], { allowCredentials: true, allowOrigins: ["https://app.example"] });
    expect(policy.corsHeaders("https://app.example")["access-control-allow-credentials"]).toBe("true");
    expect(preflight(policy, "https://app.example")["access-control-allow-credentials"]).toBe("true");
    // A flag-only deployment, and an origin langgraph.json did not name, keep the credential-free answer.
    expect(new ServeOriginPolicy(["https://flag.example"]).corsHeaders("https://flag.example")).not.toHaveProperty("access-control-allow-credentials");
    expect(policy.corsHeaders("https://flag.example")).not.toHaveProperty("access-control-allow-credentials");
  });
  it("extends the preflight and exposed headers and sets max_age, keeping every default", () => {
    const base = new ServeOriginPolicy(["https://a.example"]);
    const policy = new ServeOriginPolicy(["https://a.example"], { allowMethods: ["HEAD"], allowHeaders: ["x-custom"], exposeHeaders: ["x-seen"], maxAge: 60 });
    const plain = preflight(base, "https://a.example"), custom = preflight(policy, "https://a.example");
    expect(list(custom["access-control-allow-methods"])).toEqual(expect.arrayContaining([...list(plain["access-control-allow-methods"]), "head"]));
    expect(list(custom["access-control-allow-headers"])).toEqual(expect.arrayContaining([...list(plain["access-control-allow-headers"]), "x-custom"]));
    expect(list(policy.corsHeaders("https://a.example")["access-control-expose-headers"])).toEqual(expect.arrayContaining([...list(base.corsHeaders("https://a.example")["access-control-expose-headers"]), "x-seen"]));
    expect(custom["access-control-max-age"]).toBe("60");
    expect(plain["access-control-max-age"]).toBe("600");
  });
});
