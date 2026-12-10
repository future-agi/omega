// F-L07-01: the Host check that blocks DNS rebinding must still accept what a client sends for the
// provider's own address. On port 80 an HTTP client omits the port from Host (RFC 9110 7.2), so the
// bare name is this server there, and only there. Unit cases: binding port 80 needs privileges.
import { describe, expect, it } from "vitest";
import { assertProviderHost } from "./request-boundary.js";

const host = (value: string) => ({ headers: { host: value } }) as unknown as Parameters<typeof assertProviderHost>[0];

describe("@omega/workflow-local-provider Host check", () => {
  it("accepts the bare host name a client sends for port 80", () => {
    expect(() => assertProviderHost(host("127.0.0.1"), 80)).not.toThrow();
    expect(() => assertProviderHost(host("localhost"), 80)).not.toThrow();
  });

  it("refuses the bare host name on any other port", () => {
    expect(() => assertProviderHost(host("127.0.0.1"), 4100)).toThrow(/127\.0\.0\.1:4100/);
  });

  it("refuses a foreign host name on port 80", () => {
    expect(() => assertProviderHost(host("attacker.example"), 80)).toThrow(/Host header/);
  });
});
