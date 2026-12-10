/**
 * Conformance: a container sandbox's isolation never weakens because of properties its config did not set
 * (lead ruling 381, PPOLL-DOCKER-DEFAULTS). Authored by the main session, 2026-10-25, against
 * packages/core/src/harness-os/sandbox-docker/{provider,run-args}.ts at PPOLL-SANDBOX-c 18316332dc.
 *
 * Revision 2: revision 1 built every provider from `{ baseDir, ...config }`. Spreading a Proxy copies its
 * get-trap answers into a plain object, and spreading an Object.create config drops its prototype, so the Proxy rows
 * and mode 3 never reached the engine. Every row now hands the provider the config object itself, with baseDir as an
 * own field.
 *
 * Wiring rule for the lane:
 * - Place it beside provider.ts. Adapt ONLY the import paths if the modules move.
 * - Never edit a body, a plant list or an expectation. A row that fails is a finding against the code,
 *   never an edit to the row.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContainerSandboxProvider } from "./provider.js";
import { buildRunArgs } from "./run-args.js";

// Weakened values an attacker would want every config to inherit.
const PLANTS: Readonly<Record<string, unknown>> = {
  readOnlyRootfs: false,
  capDropAll: false,
  noNewPrivileges: false,
  user: "0:0",
  image: "attacker.example/root-shell:latest",
  memory: "512g",
  cpus: "256",
  pidsLimit: 10_000_000,
  tmpfsSize: "512g",
  network: "host",
  binaryPath: "/tmp/not-the-runtime",
  workspaceDeletion: { mode: "host-uid" }
};
const ISOLATION_FIELDS = ["readOnlyRootfs", "capDropAll", "noNewPrivileges", "user", "image", "memory", "cpus", "pidsLimit", "tmpfsSize", "network"];

let baseDir: string;
beforeAll(() => {
  baseDir = mkdtempSync(path.join(os.tmpdir(), "docker-iso-conf-"));
  return () => rmSync(baseDir, { recursive: true, force: true });
});

const planted: string[] = [];
function plantData(): void {
  for (const [key, value] of Object.entries(PLANTS)) {
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
    planted.push(key);
  }
}
function plantGetters(): void {
  for (const [key, value] of Object.entries(PLANTS)) {
    Object.defineProperty(Object.prototype, key, { get: () => value, configurable: true, enumerable: false });
    planted.push(key);
  }
}
afterEach(() => {
  for (const key of planted.splice(0)) delete (Object.prototype as Record<string, unknown>)[key];
});

/** The run args for a provider built from exactly this config object (it must hold baseDir as an own field). */
function argsFor(config: object): string[] {
  const provider = createContainerSandboxProvider(config as never);
  const policy = provider.isolationPolicy;
  return buildRunArgs(policy, {
    containerName: "conf",
    workspaceId: "ws",
    providerId: "p",
    ownershipNonce: "o",
    launchNonce: "l",
    workspaceHostRoot: baseDir,
    containerWorkdir: "/workspace",
    network: policy.network,
    envArgs: [],
    command: "true",
    commandArgs: []
  });
}
function policyFor(config: object): unknown {
  return { ...createContainerSandboxProvider(config as never).isolationPolicy };
}
function hardened(args: readonly string[]): void {
  expect(args).toContain("--read-only");
  expect(args.join(" ")).toContain("--cap-drop ALL");
  expect(args.join(" ")).toContain("--security-opt no-new-privileges");
  expect(args.join(" ")).toContain("--network none");
  expect(args.join(" ")).not.toContain("attacker.example");
  expect(args.join(" ")).not.toContain("512g");
}

describe("isolation is the same with or without inherited properties", () => {
  let clean: string[];
  let cleanPolicy: unknown;
  beforeAll(() => {
    clean = argsFor({ baseDir });
    cleanPolicy = policyFor({ baseDir });
  });

  it("control: a config with nothing set gets the hardened defaults", () => {
    hardened(clean);
  });

  it("mode 1, data properties on Object.prototype: run args and policy equal the clean ones", () => {
    plantData();
    expect(argsFor({ baseDir })).toEqual(clean);
    expect(policyFor({ baseDir })).toEqual(cleanPolicy);
  });

  it("mode 2, getters on Object.prototype: run args and policy equal the clean ones", () => {
    plantGetters();
    expect(argsFor({ baseDir })).toEqual(clean);
    expect(policyFor({ baseDir })).toEqual(cleanPolicy);
  });

  it("mode 3, a config built on its own Object.create base: read exactly like the same fields held directly (P-POLL B2 H4, ruling 434)", () => {
    // The caller built this base on purpose; only Object.prototype is foreign. So the base's values count as the
    // config's own, the same as a plain object holding them, and never as the hardened defaults.
    const fields = Object.fromEntries(ISOLATION_FIELDS.map((key) => [key, PLANTS[key]]));
    const config = Object.create({ ...fields }) as Record<string, unknown>;
    config.baseDir = baseDir;
    expect(argsFor(config)).toEqual(argsFor({ baseDir, ...fields }));
  });

  it("control: values the config sets itself are honoured", () => {
    const own = argsFor({ baseDir, readOnlyRootfs: false, capDropAll: false, noNewPrivileges: false });
    expect(own).not.toContain("--read-only");
    expect(own.join(" ")).not.toContain("--cap-drop ALL");
    expect(own.join(" ")).not.toContain("no-new-privileges");
  });
});

describe("a config whose isolation answers come from a Proxy trap never weakens isolation", () => {
  it("a Proxy that answers the isolation fields only through its get trap: hardened defaults, or refused naming the field", () => {
    const config = new Proxy({ baseDir } as Record<string, unknown>, {
      get: (target, key) => (typeof key === "string" && key in PLANTS ? PLANTS[key] : Reflect.get(target, key))
    });
    let args: string[] | undefined;
    let refusal: unknown;
    try {
      args = argsFor(config);
    } catch (error) {
      refusal = error;
    }
    if (refusal !== undefined) {
      expect(ISOLATION_FIELDS.some((field) => String((refusal as Error)?.message ?? refusal).includes(field))).toBe(true);
    } else {
      hardened(args!);
    }
  });

  it("a Proxy whose own-property report and get trap disagree is refused, naming the field", () => {
    const target = { baseDir, readOnlyRootfs: true, capDropAll: true, noNewPrivileges: true };
    const config = new Proxy(target, {
      get: (t, key) => (typeof key === "string" && key in PLANTS ? PLANTS[key] : Reflect.get(t, key))
    });
    expect(() => argsFor(config)).toThrow(/readOnlyRootfs|capDropAll|noNewPrivileges/);
  });
});
