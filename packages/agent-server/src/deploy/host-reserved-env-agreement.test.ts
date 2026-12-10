import { readFileSync } from "node:fs";
import { BRIDGE_HOST_RESERVED_ENV_NAMES, BRIDGE_PROXY_VARIABLES, isBridgeHostReservedEnvName } from "@omega/studio-adapter-bridge";
import { describe, expect, it } from "vitest";
import { LAYOUT_H_WORKER_VARIABLE } from "../serve/layout-h.js";
import { deployEnvNameProblem, RESERVED_ENV_NAMES } from "./protocol.js";

// deployEnvNameProblem keeps its own host-configuration rule (the SDK copies protocol.ts as a leaf with no package imports); these
// cases hold that rule equal to the bridge package's exported list and predicate.
const mixedCase = (name: string): string => [...name].map((letter, index) => index % 2 === 0 ? letter.toUpperCase() : letter.toLowerCase()).join("");
/** The quoted literals and prefix arguments inside protocol.ts's own rule, so drift in that rule shows in the corpus. */
const protocolRule = ((): readonly string[] => {
  const source = readFileSync(new URL("./protocol.ts", import.meta.url), "utf8");
  const start = source.indexOf("function isHostConfigurationName"), end = source.indexOf("\n}", start);
  const body = source.slice(start, end);
  const literals = [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  const proxyNames = [...source.matchAll(/HOST_CONFIGURATION_PROXY_NAMES[^=]*=\s*\[([^\]]*)\]/g)].flatMap((match) => [...match[1]!.matchAll(/"([^"]+)"/g)].map((item) => item[1]!));
  const prefixes = [...body.matchAll(/startsWith\("([^"]+)"\)/g)].map((match) => `${match[1]!}X`);
  return [...literals, ...proxyNames, ...proxyNames.map((name) => name.toUpperCase()), ...prefixes];
})();
const CORPUS: readonly string[] = [
  ...BRIDGE_HOST_RESERVED_ENV_NAMES,
  ...BRIDGE_HOST_RESERVED_ENV_NAMES.map((name) => name.toLowerCase()),
  ...protocolRule,
  "OMEGA_BRIDGE_X", "OMEGA_LAYOUT_H_X", "OMEGA_LAYOUT_H_",
  ...BRIDGE_PROXY_VARIABLES.map(mixedCase),
  "OMEGA_BRIDGE_", "OMEGA_BRIDGE_SOME_FUTURE_NAME", "OMEGA_BRIDGE", "omega_bridge_port", "Omega_Bridge_Port", "OMEGA_LAYOUT_H", "omega_layout_h_child_identity",
  "PATH", "HOME", "PROXY", "MY_HTTPS_PROXY", "HTTPS_PROXY_URL", "OMEGA_DEPLOY_NAME", "OMEGA_SERVE_TOKEN", "DATABASE_URI", "SUPPORT_TONE"
];

describe("deployEnvNameProblem and the bridge host reserved names", () => {
  it("HOST-RESERVED-AGREE: refuses every name in BRIDGE_HOST_RESERVED_ENV_NAMES", () => {
    expect(BRIDGE_HOST_RESERVED_ENV_NAMES.filter((name) => deployEnvNameProblem(name) === undefined)).toEqual([]);
  });

  it("HOST-RESERVED-AGREE: refuses a name exactly when RESERVED_ENV_NAMES or isBridgeHostReservedEnvName holds", () => {
    const disagreeing = CORPUS.filter((name) => (deployEnvNameProblem(name) !== undefined) !== (RESERVED_ENV_NAMES.includes(name) || isBridgeHostReservedEnvName(name)));
    expect(disagreeing).toEqual([]);
  });

  it("HOST-RESERVED-AGREE: the list names serve's layout child-identity variable", () => {
    expect(BRIDGE_HOST_RESERVED_ENV_NAMES).toContain(LAYOUT_H_WORKER_VARIABLE);
  });

  it("HOST-RESERVED-AGREE: the corpus holds the literals of protocol.ts's own rule", () => {
    expect(protocolRule).toEqual(expect.arrayContaining(["OMEGA_BRIDGE_", "OMEGA_BRIDGE_X", "OMEGA_LAYOUT_H_CHILD_IDENTITY", "https_proxy", "ALL_PROXY"]));
  });

  it("HOST-RESERVED-AGREE: protocol.ts imports no package, so the SDK's copied leaf stays self-contained", () => {
    const source = readFileSync(new URL("./protocol.ts", import.meta.url), "utf8");
    const specifiers = [
      ...[...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)].map((match) => match[1]!),
      ...[...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map((match) => match[1]!),
      ...[...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]!)
    ];
    expect(specifiers.filter((specifier) => !specifier.startsWith("."))).toEqual([]);
  });
});
