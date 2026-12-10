// The auth worker's refused names are the union of the local lists (python-auth.ts) and studio-protocol studioHostEnvNameClass, both
// case-insensitive, so composing the two sets drops no name either side refused. The side-difference lists pin what each set adds.
import { studioHostEnvNameClass } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { authWorkerEnvironment, refusedWorkerName, refusedWorkerNameLocal } from "./python-auth.js";

const CANDIDATES: readonly string[] = [
  "", "A=B", "A\u0000B", "OMEGA_X", "FI_API_KEY", "FI_BASE_URL", "FI_COLLECTOR_ENDPOINT", "NODE_ENV", "NODE_OPTIONS", "AGENTCC_API_KEY", "AGENTCC_URL",
  "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "MALLOC_CONF", "GIT_DIR", "OPENSSL_CONF", "OPENAI_BASE_URL", "ANTHROPIC_API_BASE",
  "OLLAMA_API_HOST", "HOSTALIASES", "TMPDIR", "SSL_CERT_FILE", "HTTPS_PROXY", "https_proxy", "HOME", "PATH", "BASH_ENV", "IFS",
  "AUTH_JWT_SECRET", "MY_SETTING", "LANG"
];
const r4c = (name: string): boolean => studioHostEnvNameClass(name) !== undefined;

describe("auth worker refused names: the union of the local lists and studioHostEnvNameClass", () => {
  it("REFUSED-UNION: refusedWorkerName is true exactly when either side refuses", () => {
    for (const name of CANDIDATES) expect(refusedWorkerName(name), JSON.stringify(name)).toBe(r4c(name) || refusedWorkerNameLocal(name));
  });

  it("REFUSED-SIDE-DIFFERENCE: the names each side refuses and the other does not", () => {
    expect(CANDIDATES.filter((name) => r4c(name) && !refusedWorkerNameLocal(name))).toEqual(["", "A=B", "A\u0000B"]);
    // AGENTCC_API_KEY is refused by both sides: studioHostEnvNameClass refuses the AGENTCC_ prefix, and only a session key give admits the name.
    expect(CANDIDATES.filter((name) => refusedWorkerNameLocal(name) && !r4c(name))).toEqual(["FI_API_KEY", "NODE_ENV"]);
    expect(CANDIDATES.filter((name) => !refusedWorkerName(name))).toEqual(["AUTH_JWT_SECRET", "MY_SETTING", "LANG"]);
  });

  it("REFUSED-CASE: any letter case is refused the same way", () => {
    for (const name of ["Https_Proxy", "fi_api_key", "Node_Env", "ld_preload", "Openai_Base_Url", "home"]) expect(refusedWorkerName(name), name).toBe(true);
  });

  it("REFUSED-BASE-KEEPS-HOST: a refused base name (PATH, HOME, TMPDIR) keeps the host's own value", () => {
    const env = authWorkerEnvironment({ PATH: "/host/bin", HOME: "/host/home", TMPDIR: "/host/tmp" }, { PATH: "/project/bin", HOME: "/project/home", TMPDIR: "/project/tmp", MY_SETTING: "x" }, false);
    expect(env.PATH).toBe("/host/bin");
    expect(env.HOME).toBe("/host/home");
    expect(env.TMPDIR).toBe("/host/tmp");
    expect(env.MY_SETTING).toBe("x");
  });
});
