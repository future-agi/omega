import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaClient } from "./client.js";

afterEach(() => vi.unstubAllEnvs());

describe("the client in local-only mode", () => {
  const answer = () => vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
  const ask = (fetchImpl: typeof fetch, baseUrl: string, headers?: Record<string, string>) =>
    new OmegaClient({
      baseUrl,
      apiKey: "k",
      fetch: fetchImpl,
      ...(headers ? { headers } : {}),
    }).request({
      method: "POST",
      path: "/runs",
      body: { prompt: "p" },
    });

  it.each([
    ["with its own headers only", undefined],
    ["with a header of the caller's", { "x-team": "a" }],
  ])("sends nothing to another machine, %s, and does not try again", async (_name, headers) => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const send = answer();
    await expect(ask(send, "https://omega.example", headers)).rejects.toThrow(
      "A remote Omega server is off in local-only mode (OMEGA_LOCAL_ONLY=1)",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("sends to this machine, and to any other with the setting off", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const send = answer();
    await ask(send, "http://127.0.0.1:9");
    vi.stubEnv("OMEGA_LOCAL_ONLY", "0");
    await ask(send, "https://omega.example");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("works where there is no process, as in a browser", async () => {
    vi.stubGlobal("process", undefined);
    try {
      const send = answer();
      await ask(send, "https://omega.example");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
