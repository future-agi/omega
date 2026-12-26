// The shared predicate's added classes (R4C names round), matched case-insensitively.
import { describe, expect, it } from "vitest";
import { studioHostEnvNameClass, studioHostEnvWriteProblem, studioProjectEnvNameProblem } from "./manifest.js";

describe("studioHostEnvNameClass names round", () => {
  it.each([
    ["FI_BASE_URL", "credential redirect"], ["fi_trace_url", "credential redirect"], ["FI_X_ENDPOINT", "credential redirect"],
    ["OPENAI_BASE_URL", "credential redirect"], ["Anthropic_Base_Url", "credential redirect"], ["FOO_API_BASE", "credential redirect"], ["BAR_API_HOST", "credential redirect"],
    ["AGENTCC_BASE_URL", "credential redirect"], ["AGENTCC_ANYTHING", "credential redirect"], ["AGENTCC_API_KEY", "credential redirect"], ["agentcc_api_key", "credential redirect"],
    ["A B", "malformed"], ["A\nB", "malformed"], ["NAMÉ", "malformed"], ["1ABC", "malformed"], ["A-B", "malformed"], ["", "malformed"], ["A=B", "malformed"],
    ["HOME", "home"], ["home", "home"],
    ["OPENSSL_CONF", "TLS library"], ["OPENSSL_MODULES", "TLS library"], ["openssl_engines", "TLS library"], ["OPENSSL_ANY", "TLS library"],
    ["FTP_PROXY", "proxy"], ["WS_PROXY", "proxy"], ["wss_proxy", "proxy"], ["SOCKS_PROXY", "proxy"], ["Socks5_Proxy", "proxy"],
    ["NODE_OPTIONS", "loader"]
  ])("%s is class %s", (name, cls) => { expect(studioHostEnvNameClass(name)).toBe(cls); });

  it.each(["FI_API_KEY", "FI_SECRET_KEY", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "HOMEPAGE", "MY_HOME", "OPENAI_API_KEY", "NODE_REPL_EXTERNAL_MODULE_X", "BASE_URLISH"])("%s stays accepted", (name) => {
    expect(studioHostEnvNameClass(name)).toBeUndefined();
  });

  it("only the exact AGENTCC_API_KEY is admitted, and only when the write is a session key's", () => {
    expect(studioHostEnvWriteProblem("AGENTCC_API_KEY")).toContain("(credential redirect)");
    expect(studioHostEnvWriteProblem("AGENTCC_API_KEY", { sessionKey: true })).toBeUndefined();
    expect(studioHostEnvWriteProblem("agentcc_api_key", { sessionKey: true })).toContain("(credential redirect)");
    expect(studioHostEnvWriteProblem("AGENTCC_BASE_URL", { sessionKey: true })).toContain("(credential redirect)");
    expect(studioHostEnvWriteProblem("A B", { sessionKey: true })).toContain("(malformed)");
  });

  it("the path of a Vertex AI key file is admitted under its exact name, and only when the write is a session key's", () => {
    const admitted = "OMEGA_VERTEX_CREDS";
    expect(studioHostEnvWriteProblem(admitted, { sessionKey: true })).toBeUndefined();
    expect(studioHostEnvWriteProblem(admitted)).toContain("(omega)");
    for (const other of [admitted.toLowerCase(), `${admitted}_2`, "OMEGA_VERTEX_SA", "OMEGA_VERTEX_PROJECT", "OMEGA_HOME", "OMEGA_MODEL"])
      expect(studioHostEnvWriteProblem(other, { sessionKey: true }), other).toContain("(omega)");
  });

  it("a project that names a Vertex AI key file in Omega's variable is told the one it can use", () => {
    for (const name of ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA"])
      expect(studioProjectEnvNameProblem(name)).toBe(`env "${name}" is reserved for the host (omega) and cannot be set by a project; a project names its key file in GOOGLE_APPLICATION_CREDENTIALS`);
    expect(studioProjectEnvNameProblem("GOOGLE_APPLICATION_CREDENTIALS")).toBeUndefined();
    expect(studioProjectEnvNameProblem("OMEGA_HOME")).toBe('env "OMEGA_HOME" is reserved for the host (omega) and cannot be set by a project');
  });

  it("a refusal names the class and carries no value", () => {
    const message = studioHostEnvWriteProblem("OPENAI_BASE_URL");
    expect(String(message)).toContain("(credential redirect)");
  });
});
