// The platform's proxy settings reach a Python bridge child, and the platform wins over the project. The proxy names come from the host
// configuration only (the boot snapshot or the frozen serve configuration), never from the bridge's own environment. The spawn seam records the
// exact environment the child is given, so the evidence is what the child would see; values are never printed.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as proc from "./process.js";

const spawned = vi.hoisted(() => ({ calls: [] as Array<{ program: string; env: Record<string, string> }> }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (program: string, _args: unknown, options: { env: Record<string, string> }) => { spawned.calls.push({ program, env: { ...options.env } }); throw new Error("sentinel-spawn"); }
}));

const roots: string[] = [];
afterEach(() => { spawned.calls.length = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SENTINEL = new Error("sentinel-spawn");
const PLATFORM = "OMEGA_BRIDGE_PLATFORM_PROVISIONED";
const PROXY_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"] as const;
const proxyEnv = (env: Record<string, string>) => Object.keys(env).filter((name) => /proxy/i.test(name)).sort();

interface Outcome { readonly env: Record<string, string> | undefined; readonly error: string | undefined; readonly notes: string[] }

/** One bridge start: `declared` is the project's environment (names also listed in the command's env), `host` the host configuration. */
async function attempt(declared: Record<string, string>, host?: Record<string, string>): Promise<Outcome> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bridge-proxy-")));
  roots.push(root);
  const notes: string[] = [];
  let error: string | undefined;
  await (proc as unknown as Record<string, (o: unknown, s: unknown) => Promise<unknown>>).startBridgeProcessWithSeams!({
    command: { argv: [process.execPath, "-e", "0"], cwd: root, env: Object.keys(declared) }, root, dataDir: path.join(root, ".omega", "bridge", "process"),
    environment: declared, ...(host === undefined ? {} : { hostConfiguration: host }), output: () => undefined
  }, { log: (line: string) => { notes.push(line); }, sleep: async () => undefined }).catch((caught: unknown) => { error = caught instanceof Error ? caught.message : String(caught); });
  return { env: spawned.calls[0]?.env, error: error === SENTINEL.message ? undefined : error, notes };
}

describe("PROXY-HOST-REACHES-CHILD", () => {
  it("the host's proxy settings reach the child when the project declares none", async () => {
    const result = await attempt({}, { HTTPS_PROXY: "http://proxy.internal:3128", NO_PROXY: "localhost,127.0.0.1" });
    expect(result.error).toBeUndefined();
    expect(result.env!.HTTPS_PROXY).toBe("http://proxy.internal:3128");
    expect(result.env!.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(proxyEnv(result.env!)).toEqual(["HTTPS_PROXY", "NO_PROXY"]);
  });
});

describe("PROXY-PLATFORM-WINS", () => {
  it("every project proxy name in any case is dropped, the host's values stay, and one value-free line says so", async () => {
    const result = await attempt({ HTTPS_PROXY: "http://project-proxy:1", https_proxy: "http://project-lower:2", NO_PROXY: "*", Http_Proxy: "http://project-mixed:3" },
      { HTTPS_PROXY: "http://proxy.internal:3128" });
    expect(result.error).toBeUndefined();
    expect(proxyEnv(result.env!)).toEqual(["HTTPS_PROXY"]);
    expect(result.env!.HTTPS_PROXY).toBe("http://proxy.internal:3128");
    expect(Object.values(result.env!)).not.toContain("*");
    const lines = result.notes.filter((line) => /proxy/i.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("replaced by the platform");
    for (const secret of ["project-proxy", "project-lower", "project-mixed", "proxy.internal"]) expect(lines[0]).not.toContain(secret);
  });
  it("a host that sets any proxy name replaces the project's even when it sets only a different name", async () => {
    const result = await attempt({ HTTPS_PROXY: "http://project-proxy:1" }, { NO_PROXY: "localhost" });
    expect(proxyEnv(result.env!)).toEqual(["NO_PROXY"]);
  });
});

describe("PROXY-ALL-PROXY-NOT-PASSED", () => {
  it("the host's ALL_PROXY is not passed, and a project's ALL_PROXY is dropped when the platform sets any proxy name", async () => {
    const result = await attempt({ ALL_PROXY: "socks5://project:1", all_proxy: "socks5://project:2" }, { ALL_PROXY: "socks5://host:1", all_proxy: "socks5://host:2", HTTPS_PROXY: "http://proxy.internal:3128" });
    expect(proxyEnv(result.env!)).toEqual(["HTTPS_PROXY"]);
  });
  it("a host that sets only ALL_PROXY still replaces the project's proxy names, and passes none", async () => {
    const result = await attempt({ HTTPS_PROXY: "http://project-proxy:1" }, { ALL_PROXY: "socks5://host:1" });
    expect(proxyEnv(result.env!)).toEqual([]);
  });
});

describe("PROXY-BAD-VALUE-REFUSED", () => {
  it.each([
    ["a newline", "http://proxy.internal:3128\nX-Injected: 1"], ["a NUL", "http://proxy.internal:3128\0"], ["more than 4096 bytes", `http://${"p".repeat(4100)}:3128`]
  ])("a host value with %s refuses the start without echoing it", async (_label, value) => {
    const result = await attempt({}, { HTTPS_PROXY: value });
    expect(result.env).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(result.error).not.toContain("proxy.internal");
    expect(result.error).not.toContain("Injected");
    expect(result.error).not.toContain("pppp");
    expect(result.notes.join("\n")).not.toContain("proxy.internal");
  });
});

describe("PROXY-HOSTED-USERINFO-REFUSED", () => {
  it.each(["http://user:secretpw@proxy.internal:3128", "http://user@proxy.internal:3128", "user:secretpw@proxy.internal:3128"])(
    "on the hosted profile a host proxy value with userinfo (%#) refuses the start with a fixed message that echoes no part of the value", async (value) => {
      const result = await attempt({}, { [PLATFORM]: "1", HTTPS_PROXY: value });
      expect(result.env).toBeUndefined();
      expect(result.error).toBeDefined();
      for (const part of ["user", "secretpw", "proxy.internal", "3128"]) expect(`${result.error}\n${result.notes.join("\n")}`).not.toContain(part);
    }
  );
  it("without the hosted marker the same value passes", async () => {
    const result = await attempt({}, { HTTPS_PROXY: "http://user:secretpw@proxy.internal:3128" });
    expect(result.error).toBeUndefined();
    expect(result.env!.HTTPS_PROXY).toBe("http://user:secretpw@proxy.internal:3128");
  });
  it("on the hosted profile a value without userinfo passes", async () => {
    const result = await attempt({}, { [PLATFORM]: "1", HTTPS_PROXY: "http://proxy.internal:3128" });
    expect(result.error).toBeUndefined();
    expect(result.env!.HTTPS_PROXY).toBe("http://proxy.internal:3128");
  });
});

describe("PROXY-CASE-FORMS-DISAGREE-REFUSED", () => {
  it.each([["HTTPS_PROXY", "https_proxy"], ["HTTP_PROXY", "http_proxy"], ["NO_PROXY", "no_proxy"]])(
    "a host that sets %s and %s to different values refuses the start with a fixed message that echoes no value", async (upper, lower) => {
      const result = await attempt({}, { [upper]: "http://first-secret.internal:1", [lower]: "http://second-secret.internal:2" });
      expect(result.env).toBeUndefined();
      expect(result.error).toBeDefined();
      for (const part of ["first-secret", "second-secret", "internal", upper, lower]) expect(`${result.error}\n${result.notes.join("\n")}`).not.toContain(part);
    }
  );
  it("two case forms with the same value pass", async () => {
    const result = await attempt({}, { HTTPS_PROXY: "http://proxy.internal:3128", https_proxy: "http://proxy.internal:3128" });
    expect(result.error).toBeUndefined();
    expect(result.env!.HTTPS_PROXY).toBe("http://proxy.internal:3128");
    expect(result.env!.https_proxy).toBe("http://proxy.internal:3128");
  });
  it("an empty second form is not set, so it does not disagree", async () => {
    const result = await attempt({}, { HTTPS_PROXY: "http://proxy.internal:3128", https_proxy: "" });
    expect(result.error).toBeUndefined();
  });
});

describe("PROXY-USERINFO-CASES", () => {
  it.each([
    "user:pw@proxy:3128/?next=https://x", "user@proxy:3128/x://y", "a@b://c", "http://proxy%40internal:3128", "http://u%40x@proxy:3128",
    "http://\u{1F600}\u{1F600}a@p/", "http://u:p@[::1]:3128", "https://x@y/z",
    "http:/u:p@h:3128", "http:///u:p@h:3128", "http:\\/u:p@h:3128", "http:\\\\u:p@h:3128"
  ])("on the hosted profile a host proxy value with userinfo %j refuses the start without echoing it", async (value) => {
    const result = await attempt({}, { [PLATFORM]: "1", HTTPS_PROXY: value });
    expect(result.env).toBeUndefined();
    expect(result.error).toBe("bridge child start refused: a platform proxy setting carries credentials");
    expect(result.notes.join("\n")).not.toContain(value.slice(0, 6));
  });
  it.each([
    "http://proxy.internal:3128/path@x", "http://proxy.internal:3128/?a=b@c", "http://[::1]:3128", "proxy.internal:3128?x=a@b",
    "http://proxy.internal:3128/#frag@x", "http://proxy.internal:3128/x://y"
  ])("on the hosted profile %j has no userinfo and passes", async (value) => {
    const result = await attempt({}, { [PLATFORM]: "1", HTTPS_PROXY: value });
    expect(result.error).toBeUndefined();
    expect(result.env!.HTTPS_PROXY).toBe(value);
  });
});

describe("guards", () => {
  it("with no host proxy setting, the project's proxy names pass as before and no note is written", async () => {
    const result = await attempt({ HTTPS_PROXY: "http://project-proxy:1", NO_PROXY: "localhost" }, {});
    expect(proxyEnv(result.env!)).toEqual(["HTTPS_PROXY", "NO_PROXY"]);
    expect(result.env!.HTTPS_PROXY).toBe("http://project-proxy:1");
    expect(result.notes.filter((line) => /proxy/i.test(line))).toEqual([]);
  });
  it("with no host configuration given, the project's proxy names pass as before", async () => {
    const result = await attempt({ HTTPS_PROXY: "http://project-proxy:1" });
    expect(result.env!.HTTPS_PROXY).toBe("http://project-proxy:1");
  });
  it("no other host configuration name reaches the child", async () => {
    const result = await attempt({}, { [PLATFORM]: "1", HTTPS_PROXY: "http://proxy.internal:3128" });
    expect(Object.keys(result.env!).filter((name) => name.startsWith("OMEGA_BRIDGE_PLATFORM"))).toEqual([]);
    expect(Object.keys(result.env!).filter((name) => /^OMEGA_BRIDGE_(CHILD|POSTGRES)/.test(name))).toEqual([]);
  });
  it("the proxy names the host configuration reads are exactly the eight", () => {
    const names = (proc as unknown as Record<string, unknown>).BRIDGE_PROXY_VARIABLES;
    expect([...(names as string[])]).toEqual([...PROXY_NAMES]);
  });
});

describe("PROXY-USERINFO-SECRETS", () => {
  it("the secrets of a proxy value are the password, raw and decoded, whatever the scheme", () => {
    const secrets = (proc as unknown as Record<string, (value: string) => string[]>).bridgeProxyUserinfoSecrets!;
    expect(typeof secrets).toBe("function");
    expect(secrets("proxyuser:proxysecretpw@proxy.example:3128")).toEqual(["proxysecretpw"]);
    expect(secrets("http://proxyuser:p%40ss%2Fw@proxy.example:3128")).toEqual(["p%40ss%2Fw", "p@ss/w"]);
    expect(secrets("proxyuser@proxy.example:3128")).toEqual([]);
    expect(secrets("http://proxy.example:3128/?next=a:b@c")).toEqual([]);
    expect(secrets("http://proxy.example:3128")).toEqual([]);
  });
});
