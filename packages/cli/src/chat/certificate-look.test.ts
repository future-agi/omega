import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer as createPlainServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatTlsSetupCard,
  tlsVerificationProblem,
  untrustedCertificateNotice,
} from "./auth-error-hint.js";
import {
  addressOfProvider,
  certificateProblemAt,
  type TlsProbeSocket,
} from "./local-diagnostics.js";
import { tellUntrustedCertificate } from "./tui/fast-boot.js";
import { formatTuiStartupException, formatTuiTurnError } from "./tui/turn-error-copy.js";

afterEach(() => vi.useRealTimers());
const fault = (code: string): Error => Object.assign(new Error("tls"), { code });

/** A connection that ends as told, and what was asked of it. */
function line(end: "secureConnect" | "never" | Error) {
  const asked: object[] = [],
    did: string[] = [];
  const connect = (at: object): TlsProbeSocket => {
    asked.push(at);
    const socket = new EventEmitter();
    if (end !== "never")
      queueMicrotask(() => (end instanceof Error ? socket.emit("error", end) : socket.emit(end)));
    return Object.assign(socket, {
      setTimeout: (ms: number, over: () => void) => setTimeout(over, ms),
      unref: () => did.push("unref"),
      destroy: () => did.push("destroy"),
    }) as unknown as TlsProbeSocket;
  };
  return { connect, asked, did };
}

describe("the look at a certificate", () => {
  it.each([
    ["SELF_SIGNED_CERT_IN_CHAIN", "root"],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "root"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "root"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "root"],
    ["CERT_HAS_EXPIRED", "dates"],
    ["CERT_NOT_YET_VALID", "dates"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "name"],
  ])("names what is wrong: %s", async (code, problem) => {
    const { connect, asked, did } = line(fault(code));
    expect(await certificateProblemAt("https://api.example/v1", { env: {}, connect })).toEqual({
      host: "api.example",
      problem,
    });
    expect(asked).toEqual([{ host: "api.example", port: 443, servername: "api.example" }]);
    expect(did).toEqual(["unref", "destroy"]);
  });

  it.each(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EPROTO"])(
    "says nothing about %s, which is no certificate",
    async (code) => {
      expect(
        await certificateProblemAt("https://api.example", {
          env: {},
          connect: line(fault(code)).connect,
        }),
      ).toBeUndefined();
    },
  );

  it("says nothing when it is trusted, and gives up on an address that never answers", async () => {
    expect(
      await certificateProblemAt("https://api.example", {
        env: {},
        connect: line("secureConnect").connect,
      }),
    ).toBeUndefined();
    const silent = line("never");
    expect(
      await certificateProblemAt("https://api.example", {
        env: {},
        timeoutMs: 20,
        connect: silent.connect,
      }),
    ).toBeUndefined();
    expect(silent.did).toContain("destroy");
  });

  it.each<[string, string, NodeJS.ProcessEnv]>([
    ["a server without TLS", "http://127.0.0.1:11434/v1", {}],
    ["no address", "not an address", {}],
    ["a proxy", "https://api.example", { https_proxy: "http://proxy:3128" }],
    [
      "the check switched off by the person",
      "https://api.example",
      { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    ],
  ])("opens no connection for %s", async (_what, address, env) => {
    const { connect, asked } = line(fault("SELF_SIGNED_CERT_IN_CHAIN"));
    expect(await certificateProblemAt(address, { env, connect })).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("finds it with a real server, and nothing with one that speaks no TLS", async (context) => {
    const folder = mkdtempSync(path.join(tmpdir(), "omega-certificate-")),
      [key, cert] = ["key.pem", "cert.pem"].map((name) => path.join(folder, name)) as [
        string,
        string,
      ];
    try {
      try {
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            key,
            "-out",
            cert,
            "-days",
            "2",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=DNS:localhost",
          ],
          { stdio: "ignore" },
        );
      } catch {
        context.skip();
      }
      let sent = 0;
      const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) =>
        socket.on("data", () => {
          sent += 1;
        }),
      );
      const plain = createPlainServer((socket) => socket.end("hello\n"));
      const portOf = async (one: typeof server | typeof plain): Promise<number> => {
        await new Promise<void>((resolve) => {
          one.listen(0, "localhost", resolve);
        });
        return (one.address() as AddressInfo).port;
      };
      expect(
        await certificateProblemAt(`https://localhost:${await portOf(server)}`, { env: {} }),
      ).toEqual({ host: "localhost", problem: "root" });
      expect(
        await certificateProblemAt(`https://localhost:${await portOf(plain)}`, { env: {} }),
      ).toBeUndefined();
      expect(sent).toBe(0);
      server.close();
      plain.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("what is said about it", () => {
  it("gives the advice that helps, on the cards too", () => {
    const turn = (code: string) => formatTuiTurnError(fault(code)),
      start = (code: string) => formatTuiStartupException(fault(code));
    for (const say of [turn, start]) {
      expect(say("SELF_SIGNED_CERT_IN_CHAIN")).toContain("NODE_EXTRA_CA_CERTS");
      expect(say("CERT_HAS_EXPIRED")).toContain("check the date and time of this computer");
      expect(say("CERT_HAS_EXPIRED")).not.toContain("root CA");
      expect(say("ERR_TLS_CERT_ALTNAME_INVALID")).toContain("its certificate is for another name");
    }
    expect(formatTlsSetupCard("turn")).toContain("root CA");
    expect(untrustedCertificateNotice("api.example", "root")).toContain(
      "This computer does not trust the certificate of api.example, so messages will fail.",
    );
    expect(tlsVerificationProblem(new Error("outer", { cause: fault("CERT_HAS_EXPIRED") }))).toBe(
      "dates",
    );
    expect(tlsVerificationProblem(new Error("fetch failed"))).toBeUndefined();
  });

  it("is said beside the chat, later than its start, and only when something is wrong", async () => {
    vi.useFakeTimers();
    const say = vi.fn(),
      looked = vi.fn(async (address: string) =>
        address.includes("bad") ? { host: "bad.example", problem: "root" as const } : undefined,
      );
    const load = vi.fn(async () => ({
      addressOfProvider: async (id: string) =>
        id === "none" ? undefined : `https://${id}.example`,
      certificateProblemAt: looked,
    }));
    for (const id of ["bad", "good", "none", undefined, "echo", "managed", "claude-code"])
      tellUntrustedCertificate(id, {}, say, load);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    await vi.waitFor(() => expect(say).toHaveBeenCalledTimes(1));
    expect(say.mock.calls[0]?.[0]).toContain("certificate of bad.example");
    expect(looked.mock.calls.map(([address]) => address)).toEqual([
      "https://bad.example",
      "https://good.example",
    ]);
  });

  it("keeps a fault of the look itself to itself", async () => {
    vi.useFakeTimers();
    const say = vi.fn();
    tellUntrustedCertificate("openai", {}, say, async () => {
      throw new Error("no such file");
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(say).not.toHaveBeenCalled();
  });
});

describe("the address of the chosen provider", () => {
  it("is its own, or the one that the person set", async () => {
    const env = { OMEGA_HOME: "/nowhere/omega", HOME: "/nowhere" };
    expect(await addressOfProvider("anthropic", env)).toBe("https://api.anthropic.com");
    expect(
      await addressOfProvider("anthropic", {
        ...env,
        ANTHROPIC_BASE_URL: "https://models.company.example/v1",
      }),
    ).toBe("https://models.company.example");
    expect(
      await addressOfProvider("gateway", { ...env, OMEGA_MODEL_BASE_URL: "https://gw.example" }),
    ).toBe("https://gw.example");
    expect(await addressOfProvider("openai", env)).toBe("https://api.openai.com");
    expect(
      await addressOfProvider("openai", {
        ...env,
        OPENAI_BASE_URL: "https://models.company.example/v1",
      }),
    ).toBe("https://models.company.example/v1");
    expect(await addressOfProvider("openai-chatgpt", env)).toBe("https://chatgpt.com");
    expect(await addressOfProvider("groq", env)).toMatch(/^https:\/\/api\.groq\.com/u);
    expect(await addressOfProvider("ollama", env)).toMatch(/^http:/u);
    expect(await addressOfProvider("nobody-knows-it", env)).toBeUndefined();
  });
});
