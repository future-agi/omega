import { describe, expect, it } from "vitest";
import {
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_HOST_RESERVED_ENV_NAMES, BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE,
  BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, BRIDGE_PROXY_VARIABLES,
  bridgeChildOwner, bridgeHostConfiguration, bridgeHostEnvironment, bridgePlatformProxy, eraseBridgePostgres, provisionBridgePostgres
} from "./index.js";
import { BRIDGE_SERDE_SINGLE_TENANT_VARIABLE } from "./postgres-host.js";
import { BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE, BRIDGE_ENV_PASSTHROUGH_VARIABLE, bridgeDeployDeclaredEnv, bridgeEnvPassthrough } from "./process.js";

// A reserved host name set to the empty string means the same as the name being absent: no default-on, no empty path, no zero uid.
const HOST_READ_NAMES: readonly string[] = [
  BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE,
  BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_CHILD_GID_VARIABLE, BRIDGE_SERDE_SINGLE_TENANT_VARIABLE, ...BRIDGE_PROXY_VARIABLES
];
const outcome = async (run: () => unknown): Promise<string> => {
  try { return `ok:${JSON.stringify(await run())}`; } catch (error) { return `error:${(error as Error).message}`; }
};

describe("EMPTY-EQUALS-UNSET: a reserved host name set to the empty string", () => {
  it.each(HOST_READ_NAMES)("EMPTY-EQUALS-UNSET: bridgeHostConfiguration drops %s=\"\" exactly as if it were absent", (name) => {
    expect(bridgeHostConfiguration({ [name]: "" })).toEqual(bridgeHostConfiguration({}));
    expect(bridgeHostConfiguration({ [name]: "", PATH: "/usr/bin" })).toEqual({});
  });

  it.each(BRIDGE_PROXY_VARIABLES)("EMPTY-EQUALS-UNSET: bridgePlatformProxy treats %s=\"\" as not set (no replace, nothing passed)", (name) => {
    expect(bridgePlatformProxy({ [name]: "" })).toEqual({ replace: false, pass: {} });
    expect(bridgePlatformProxy({ [name]: "", [name.toLowerCase() === name ? name.toUpperCase() : name.toLowerCase()]: "" })).toEqual({ replace: false, pass: {} });
  });

  it("EMPTY-EQUALS-UNSET: an empty proxy value does not disagree with, or hide, the other case form", () => {
    expect(bridgePlatformProxy({ HTTPS_PROXY: "", https_proxy: "http://127.0.0.1:3128" })).toEqual(bridgePlatformProxy({ https_proxy: "http://127.0.0.1:3128" }));
  });

  it("EMPTY-EQUALS-UNSET: PLATFORM_PROVISIONED=\"\" is not the hosted profile (a proxy with userinfo is accepted, as when absent)", () => {
    const proxy = { HTTPS_PROXY: "http://user:pass@127.0.0.1:3128" };
    expect(bridgePlatformProxy({ ...proxy, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "" })).toEqual(bridgePlatformProxy(proxy));
    expect(() => bridgePlatformProxy({ ...proxy, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" })).toThrow();
  });

  it("EMPTY-EQUALS-UNSET: CHILD_UID=\"\" and CHILD_GID=\"\" name no identity (not uid 0)", () => {
    expect(bridgeChildOwner({ [BRIDGE_CHILD_UID_VARIABLE]: "", [BRIDGE_CHILD_GID_VARIABLE]: "" })).toBeUndefined();
    expect(bridgeChildOwner({ [BRIDGE_CHILD_UID_VARIABLE]: "" })).toBeUndefined();
    expect(bridgeChildOwner({ [BRIDGE_CHILD_GID_VARIABLE]: "" })).toBeUndefined();
  });

  it("EMPTY-EQUALS-UNSET: an empty id beside a real one is a half-set pair, the same refusal as an absent one", () => {
    const absent = (): unknown => bridgeChildOwner({ [BRIDGE_CHILD_GID_VARIABLE]: "1000" });
    const empty = (): unknown => bridgeChildOwner({ [BRIDGE_CHILD_UID_VARIABLE]: "", [BRIDGE_CHILD_GID_VARIABLE]: "1000" });
    expect(empty).toThrow(); expect(absent).toThrow();
    expect(() => empty()).toThrow((() => { try { absent(); } catch (error) { return (error as Error).message; } return ""; })());
  });

  it("EMPTY-EQUALS-UNSET: an empty name in the host configuration given to bridgeHostEnvironment reads as absent downstream", () => {
    const merged = bridgeHostEnvironment({ PATH: "/usr/bin" }, { [BRIDGE_CHILD_UID_VARIABLE]: "", [BRIDGE_CHILD_GID_VARIABLE]: "" });
    expect(bridgeChildOwner(merged)).toBeUndefined();
  });

  it("EMPTY-EQUALS-UNSET: ADMIN_PATH=\"\", KEY_PATH=\"\" and CHILD_FILE=\"\" provision and erase nothing, with or without the platform marker", async () => {
    const empty = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: "", [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: "", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: "" };
    for (const marker of [{}, { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" }, { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "" }]) {
      const input = { environment: { ...empty, ...marker }, dataDir: "/nonexistent/data", cwd: "/nonexistent" };
      expect(await provisionBridgePostgres(input)).toBeUndefined();
      expect(await eraseBridgePostgres(input)).toBe(false);
    }
  });

  it("EMPTY-EQUALS-UNSET: PLATFORM_PROVISIONED=\"\" beside an admin path refuses nothing the absent marker would not (same outcome)", async () => {
    const base = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: "/nonexistent/admin", [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: "/nonexistent/key" };
    const input = (extra: Record<string, string>) => ({ environment: { ...base, ...extra }, dataDir: "/nonexistent/data", cwd: "/nonexistent", helperPath: "/nonexistent/helper.py" });
    const absent = await outcome(() => eraseBridgePostgres(input({})));
    expect(await outcome(() => eraseBridgePostgres(input({ [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "" })))).toBe(absent);
  });

  it("EMPTY-EQUALS-UNSET: POSTGRES_PYTHON=\"\" picks the same interpreter as an absent name (the helper fails the same way)", async () => {
    const base = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: "/nonexistent/admin", [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: "/nonexistent/key" };
    const input = (extra: Record<string, string>) => ({ environment: { ...base, ...extra }, dataDir: "/nonexistent/data", cwd: "/nonexistent", helperPath: "/nonexistent/helper.py" });
    expect(await outcome(() => eraseBridgePostgres(input({ [BRIDGE_POSTGRES_PYTHON_VARIABLE]: "" })))).toBe(await outcome(() => eraseBridgePostgres(input({}))));
  });

  it("ENV-PASSTHROUGH: an empty operator allowlist is the stricter answer (no declared name passes), and under Layout H equals unset", () => {
    expect(bridgeEnvPassthrough({ [BRIDGE_ENV_PASSTHROUGH_VARIABLE]: "" }, true)).toEqual(bridgeEnvPassthrough({}, true));
    expect(bridgeEnvPassthrough({ [BRIDGE_ENV_PASSTHROUGH_VARIABLE]: "" }, false)).toEqual(new Set());
    expect(bridgeEnvPassthrough({}, false)).toBeUndefined();
  });

  it("DEPLOY-DECLARED-ENV: an empty operator declared-env list equals unset (no extra names forwarded)", () => {
    expect(bridgeDeployDeclaredEnv({ [BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE]: "" })).toEqual([]);
    expect(bridgeDeployDeclaredEnv({})).toEqual([]);
    expect(bridgeDeployDeclaredEnv({ [BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE]: " OPENROUTER_API_KEY, FOO_SETTING ,, not valid " })).toEqual([
      "FOO_SETTING", "OPENROUTER_API_KEY"
    ]);
  });

  it("EMPTY-EQUALS-UNSET: every name the list reserves is either read above or a child-side name the Python and Node tests cover", () => {
    const childSide = BRIDGE_HOST_RESERVED_ENV_NAMES.filter(
      (name) => !HOST_READ_NAMES.includes(name) && name !== BRIDGE_ENV_PASSTHROUGH_VARIABLE && name !== BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE
    );
    expect(childSide.sort()).toEqual([
      "OMEGA_BRIDGE_DATA", "OMEGA_BRIDGE_DEBUG_PORT", "OMEGA_BRIDGE_DEBUG_WAIT", "OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_PROTOCOL", "OMEGA_BRIDGE_SERDE_RESTRICTED", "OMEGA_BRIDGE_TEST_POSTGRES",
      "OMEGA_BRIDGE_TEST_ROLLBACK_FAULT", "OMEGA_BRIDGE_TOKEN", "OMEGA_LAYOUT_H_CHILD_IDENTITY"
    ]);
  });
});
