import { describe, expect, it } from "vitest";
import { OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL, SHELL_NETWORK_ISOLATION_SIGNATURES, detectShellNetworkIsolation } from "./network-isolation.js";

/** The network-isolation advisory is behavioural: only a failed, non-timed-out command whose own output carries a resolver signature. */
const fail = (over: Record<string, unknown> = {}) => ({ exitCode: 6, stderr: "curl: (6) Could not resolve host: example.com", ...over });

describe("when the advisory fires", () => {
  it("every shipped signature fires, in stderr or in stdout, in any letter case", () => {
    for (const signature of SHELL_NETWORK_ISOLATION_SIGNATURES) {
      for (const where of ["stderr", "stdout"] as const) {
        for (const text of [signature, signature.toUpperCase(), `prefix ${signature.replace(/^./, (c) => c.toUpperCase())} suffix`]) {
          const notice = detectShellNetworkIsolation({ exitCode: 1, [where]: text });
          expect(text.toLowerCase(), `${where}: ${text}`).toContain(notice?.signature ?? "<no notice>"); // a longer signature may report the shorter one it contains
        }
      }
    }
  });

  it("any non-zero exit fires, including negative and large codes, and the notice is machine-readable", () => {
    for (const exitCode of [1, 2, 6, 7, 28, 127, 255, -1]) expect(detectShellNetworkIsolation(fail({ exitCode }))).toBeDefined();
    const n = detectShellNetworkIsolation(fail())!;
    expect(n).toMatchObject({ protocol: OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL, status: "network-unavailable", signature: "could not resolve host" });
    expect(n.message).toContain("could not resolve host");
    expect(n.requiredStrategyChange).toMatch(/browser|web/i);
    expect(JSON.parse(JSON.stringify(n))).toEqual(n);
  });

  it("the first matching signature in table order is reported when several appear", () => {
    const both = detectShellNetworkIsolation({ exitCode: 1, stderr: "no route to host\ncould not resolve host" });
    expect(both?.signature).toBe(SHELL_NETWORK_ISOLATION_SIGNATURES.find((s) => s === "could not resolve host" || s === "no route to host"));
  });
});

describe("when it stays silent", () => {
  it("exit 0 with the signature in its output (a tool that printed the words), a timeout, and the same text without a failure", () => {
    expect(detectShellNetworkIsolation({ exitCode: 0, stderr: "could not resolve host" })).toBeUndefined();
    expect(detectShellNetworkIsolation(fail({ timedOut: true }))).toBeUndefined();
    expect(detectShellNetworkIsolation({ exitCode: 1, timedOut: true, stdout: "no route to host" })).toBeUndefined();
  });

  it("empty, missing and unrelated output, and an application error that merely names a host", () => {
    for (const r of [{ exitCode: 1 }, { exitCode: 1, stderr: "", stdout: "" }, { exitCode: 1, stderr: "permission denied" }, { exitCode: 22, stderr: "curl: (22) The requested URL returned error: 404 Not Found: example.com" }, { exitCode: 1, stderr: "host" }]) {
      expect(detectShellNetworkIsolation(r), JSON.stringify(r)).toBeUndefined();
    }
  });

  it("a megabyte of output is scanned quickly and a signature at the very end is still found", () => {
    const filler = "x".repeat(1_000_000);
    const t0 = Date.now();
    expect(detectShellNetworkIsolation({ exitCode: 1, stderr: `${filler}\nnetwork is unreachable` })?.signature).toBe("network is unreachable");
    expect(detectShellNetworkIsolation({ exitCode: 1, stderr: filler })).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("the signature table is frozen and holds no duplicates", () => {
    expect(Object.isFrozen(SHELL_NETWORK_ISOLATION_SIGNATURES)).toBe(true);
    expect(new Set(SHELL_NETWORK_ISOLATION_SIGNATURES).size).toBe(SHELL_NETWORK_ISOLATION_SIGNATURES.length);
  });
});
