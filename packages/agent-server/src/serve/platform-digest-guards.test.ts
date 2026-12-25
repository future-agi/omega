// Follow-up rulings on the GAP16 service identity: the platform credential digest is its own, and the platform owns it.
// RED-* rows fail on dea29219 (a managed revision starts with a platform digest equal to its control digest; a deploy
// setting, secret or Dockerfile ENV may name either digest variable); CONTROL-* rows hold there and pin what is kept.
// RED-M3 fails on fc912fa5 (a managed revision starts with a serve token whose digest equals its control digest).
// Pure functions and a stubbed serving step only; no Docker, network or child process.
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dockerfileLineProblem } from "../deploy/build-config.js";
import { deploymentRequest } from "../deploy/control-plane.js";
import { DeployProtocolError, deployEnvNameProblem, RESERVED_ENV_NAMES } from "../deploy/protocol.js";
import * as revisions from "./agent-server-revision.js";
import { langGraphAuthEnvironment } from "./auth/langgraph-auth.js";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { serveTokenDigest } from "./token.js";

const PLATFORM_ENV = "OMEGA_PLATFORM_CREDENTIAL_DIGEST";
const CONTROL_ENV = "OMEGA_REVISION_CONTROL_DIGEST";
const TOKEN_ENV = "OMEGA_SERVE_PLATFORM_TOKEN_DIGEST";
const DISTINCT = `${PLATFORM_ENV} must differ from every other credential digest this server holds.`;
const PREPARED = "fixture: the serving step was reached";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
// Digests of short words, built at run time.
const CONTROL_DIGEST = serveTokenDigest("control");
const PLATFORM_DIGEST = serveTokenDigest("platform");

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/**
 * Prepares a managed candidate revision whose serving step is a stub that throws PREPARED: the answer is the guard's
 * refusal (the step is never reached) or PREPARED (the guard let it through). Nothing listens or opens a store.
 */
function prepareManaged(extra: { readonly env?: Readonly<Record<string, string>>; readonly platformCredentialDigest?: string; readonly token?: string } = {}) {
  // A repeated spyOn may hand back the same spy: count only this call's preparations.
  const prepare = vi.spyOn(revisions, "prepareAgentServerRevision").mockImplementation(() => { throw new Error(PREPARED); });
  const before = prepare.mock.calls.length;
  try {
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(tmpdir(), "platform-digest-guards-unused.sqlite"), host: "127.0.0.1", port: 0,
      token: extra.token ?? "fixture-serve", getuid: () => 1000,
      env: { OMEGA_DEPLOY_NAME: "fixture", OMEGA_DEPLOY_REVISION: "1", [CONTROL_ENV]: CONTROL_DIGEST, ...extra.env },
      ...(extra.platformCredentialDigest === undefined ? {} : { platformCredentialDigest: extra.platformCredentialDigest }),
      revisionMode: "candidate", revisionControlPort: 0, revisionAdmissionGeneration: 0
    });
    cleanups.push(() => managed.close());
    return { message: undefined, prepared: prepare.mock.calls.length - before };
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error), prepared: prepare.mock.calls.length - before };
  }
}

describe("GAP16 follow-up: a managed revision's platform digest differs from its control digest", () => {
  it("RED-M1 a platform digest equal to the revision control digest refuses to start before serving is prepared, naming no value", () => {
    const hex = CONTROL_DIGEST.slice("sha256:".length);
    for (const extra of [
      { env: { [PLATFORM_ENV]: CONTROL_DIGEST } },
      { env: { [PLATFORM_ENV]: ` sha256:${hex.toUpperCase()} ` } },
      { platformCredentialDigest: CONTROL_DIGEST.toUpperCase() },
      // The option wins over the variable, as it does at the front.
      { env: { [PLATFORM_ENV]: PLATFORM_DIGEST }, platformCredentialDigest: CONTROL_DIGEST }
    ]) {
      const answer = prepareManaged(extra);
      expect(answer, JSON.stringify(Object.keys(extra))).toEqual({ message: DISTINCT, prepared: 0 });
      expect(answer.message!.toLowerCase()).not.toContain(hex);
    }
  });

  it("CONTROL-M2 a distinct, empty or absent platform digest passes the guard to the serving step", () => {
    for (const extra of [
      {}, { env: { [PLATFORM_ENV]: PLATFORM_DIGEST } }, { env: { [PLATFORM_ENV]: "" } }, { platformCredentialDigest: PLATFORM_DIGEST },
      // The option wins over the variable: an equal variable under a distinct option is not the configured digest.
      { env: { [PLATFORM_ENV]: CONTROL_DIGEST }, platformCredentialDigest: PLATFORM_DIGEST }
    ]) {
      expect(prepareManaged(extra), JSON.stringify(extra)).toEqual({ message: PREPARED, prepared: 1 });
    }
  });
});

describe("a managed revision's platform token digest differs from its control digest", () => {
  it("an equal, empty or malformed one refuses to start before serving is prepared, naming no value; a distinct one goes on", () => {
    const hex = CONTROL_DIGEST.slice("sha256:".length);
    for (const value of [CONTROL_DIGEST, ` sha256:${hex.toUpperCase()} `]) {
      const answer = prepareManaged({ env: { [TOKEN_ENV]: value } });
      expect(answer).toEqual({ message: `${TOKEN_ENV} must differ from every other credential digest this server holds. Give the platform a token of its own, or remove the variable.`, prepared: 0 });
      expect(answer.message!.toLowerCase()).not.toContain(hex);
    }
    for (const value of ["", hex]) {
      const answer = prepareManaged({ env: { [TOKEN_ENV]: value } });
      expect(answer.prepared).toBe(0);
      expect(answer.message).toContain(`${TOKEN_ENV} must be sha256:<64 hex digits>`);
    }
    expect(prepareManaged({ env: { [TOKEN_ENV]: PLATFORM_DIGEST } })).toEqual({ message: PREPARED, prepared: 1 });
  });
});

describe("GAP16 follow-up: a managed revision's serve token digest differs from its control digest", () => {
  const SERVE_EQUAL = `${CONTROL_ENV} must differ from the serve token's digest.`;
  // The serve token's digest as the server computes it: a token is hashed, a digest is read as it is (any hex case).
  const SERVE_DIGEST = serveTokenDigest("fixture-serve");

  it("RED-M3 a serve token whose digest equals the revision control digest refuses to start before serving is prepared, naming no value", () => {
    const serveHex = SERVE_DIGEST.slice("sha256:".length), controlHex = CONTROL_DIGEST.slice("sha256:".length);
    for (const [label, extra, hex] of [
      ["token, equal control digest", { env: { [CONTROL_ENV]: SERVE_DIGEST } }, serveHex],
      ["token, equal control digest in upper case", { env: { [CONTROL_ENV]: `sha256:${serveHex.toUpperCase()}` } }, serveHex],
      ["digest given as the token", { token: CONTROL_DIGEST }, controlHex],
      ["digest given as the token, upper case", { token: `sha256:${controlHex.toUpperCase()}` }, controlHex]
    ] as const) {
      const answer = prepareManaged(extra);
      expect(answer, label).toEqual({ message: SERVE_EQUAL, prepared: 0 });
      expect(answer.message!.toLowerCase()).not.toContain(hex);
    }
  });

  it("CONTROL-M4 a serve token whose digest differs from the control digest reaches the serving step", () => {
    for (const [label, extra] of [
      ["token", {}],
      ["digest given as the token", { token: PLATFORM_DIGEST }],
      // A platform digest equal to the serve token's is the front's refusal, after preparation; not this guard's.
      ["platform digest equal to the serve token's", { env: { [PLATFORM_ENV]: SERVE_DIGEST } }]
    ] as const) {
      expect(prepareManaged(extra), label).toEqual({ message: PREPARED, prepared: 1 });
    }
  });
});

describe("GAP16 follow-up: the digest variables belong to the deployment", () => {
  const NAMES = [PLATFORM_ENV, CONTROL_ENV, TOKEN_ENV];
  const bundle = { sha256: "fixture", contentSha256: "fixture", archive: Buffer.from("fixture") };
  const request = (options: Record<string, unknown>) => deploymentRequest({ name: "fixture", bundle, ...options } as unknown as Parameters<typeof deploymentRequest>[0]);

  it("RED-R1 the reserved-name refusal names each digest variable", () => {
    for (const name of NAMES) {
      expect(RESERVED_ENV_NAMES).toContain(name);
      expect(deployEnvNameProblem(name)).toBe(`${name} is set by the deployment itself; it cannot be a setting or a secret.`);
    }
  });

  it("RED-R2 a deploy request that sets a digest variable as a setting or a secret is refused", () => {
    for (const name of NAMES) {
      expect(() => request({ env: { [name]: "x" } })).toThrow(new DeployProtocolError(`${name} is set by the deployment itself; it cannot be a setting or a secret.`));
      expect(() => request({ secretRefs: [name] })).toThrow(`${name} is set by the deployment itself`);
    }
  });

  it("RED-R3 a Dockerfile ENV line in the build config that sets a digest variable is refused", () => {
    for (const name of NAMES) expect(dockerfileLineProblem(`ENV ${name}=x`)).toContain(`${name} is set by the deployment itself`);
  });

  it("CONTROL-R4 the earlier reserved names stay reserved and nearby names stay usable", () => {
    for (const name of ["OMEGA_SERVE_TOKEN", "OMEGA_DEPLOY_NAME", "OMEGA_DEPLOY_REVISION"]) expect(deployEnvNameProblem(name)).toContain("is set by the deployment itself");
    // PROXY-DEPLOY-ENV-NAMES-REFUSED: a project setting or secret cannot be a proxy name in any case or a bridge or layout host-configuration name.
    for (const name of ["HTTPS_PROXY", "https_proxy", "Http_Proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy", "OMEGA_BRIDGE_CHILD_GID", "OMEGA_BRIDGE_POSTGRES_PYTHON", "OMEGA_LAYOUT_H_CHILD_IDENTITY"]) {
      expect(deployEnvNameProblem(name), name).toBe(`${name} is set by the deployment itself; it cannot be a setting or a secret.`);
    }
    for (const name of [`${PLATFORM_ENV}_NOTE`, "PLATFORM_CREDENTIAL_DIGEST", "MY_DIGEST"]) expect(deployEnvNameProblem(name), name).toBeUndefined();
    expect(request({ env: { MY_DIGEST: "x" }, secretRefs: ["MY_SECRET_NAME"] }).env).toEqual({ MY_DIGEST: "x" });
  });

  it("CONTROL-L1 a LangGraph auth.path worker's environment has no digest variable and no serve token", () => {
    expect(langGraphAuthEnvironment({ [PLATFORM_ENV]: PLATFORM_DIGEST, [CONTROL_ENV]: CONTROL_DIGEST, [TOKEN_ENV]: PLATFORM_DIGEST, OMEGA_SERVE_TOKEN: "fixture-serve", KEEP_ME: "1", PATH: "/bin" }, {}, false))
      .toEqual({ PATH: "/bin" });
  });
});
