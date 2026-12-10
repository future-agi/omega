/**
 * Tests for the sandbox secret broker (Phase 6B.3).
 *
 * The broker is the governance the raw env allowlist lacks: the allowlist says WHAT env a
 * command sees; the broker says WHO may inject a SECRET, under what scope/TTL, and records the
 * decision. These tests EXECUTE the real broker:
 *
 *  - grant / default-deny / scope (workspace + label) / TTL expiry (deterministic clock) /
 *    revoke / no-value / source-error, with a stub value source (a legitimate injected port).
 *  - VALUES never leak: audit + the durable ledger file are asserted to contain the key and
 *    decision but NEVER the secret value.
 *  - DURABILITY (Article XI): a real JSONL ledger, a real second broker over the same file
 *    (a restart), grants + revokes + the audit trail all survive.
 *  - INTEGRATION: a resolved granted secret is fed as `env` into the REAL
 *    {@link createLocalSandboxProvider} exec and observed in-sandbox, while a denied key is
 *    structurally absent - tying the governance to real injection.
 */
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSecretBroker,
  SecretBrokerError,
  type SecretBrokerErrorCode,
  type SecretGrant,
  type SecretSource
} from "./harness-os/sandbox-secrets/index.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace } from "./harness-os-sandbox.js";

/** A stub value source (an injected port, not the path under test): a plain key->value map. */
function stubSource(values: Readonly<Record<string, string>>): SecretSource {
  return { get: (key) => values[key] };
}

/** Assert a grant call throws a {@link SecretBrokerError} with the expected code. */
function expectGrantRejected(fn: () => unknown, code: SecretBrokerErrorCode): void {
  try {
    fn();
    throw new Error("expected the grant to be rejected");
  } catch (error) {
    expect(error).toBeInstanceOf(SecretBrokerError);
    expect((error as SecretBrokerError).code).toBe(code);
  }
}

/** Assert broker construction over a corrupt/foreign ledger fails closed with `corrupt_ledger`. */
function expectCorruptLedger(fn: () => unknown): void {
  try {
    fn();
    throw new Error("expected the broker to refuse a corrupt ledger");
  } catch (error) {
    expect(error).toBeInstanceOf(SecretBrokerError);
    expect((error as SecretBrokerError).code).toBe("corrupt_ledger");
  }
}

describe("secret broker - grant, deny, scope, TTL, revoke (in-memory)", () => {
  it("injects only granted keys and default-denies the rest", async () => {
    const broker = createSecretBroker({ source: stubSource({ API_TOKEN: "tok-123", DB_PW: "pw-xyz" }) });
    broker.grant({ key: "API_TOKEN", scope: { kind: "workspace", workspaceId: "ws-1" }, reason: "deploy needs token" });

    const result = await broker.resolveInjection({ id: "ws-1" }, ["API_TOKEN", "DB_PW"]);
    expect(result.injected).toEqual([{ key: "API_TOKEN", value: "tok-123" }]);
    expect(result.env).toEqual({ API_TOKEN: "tok-123" });
    expect(result.denied).toEqual([{ key: "DB_PW", reason: "not_granted" }]);
    expect(result.workspaceId).toBe("ws-1");
  });

  it("scopes a grant to one workspace id; a different id is denied", async () => {
    const broker = createSecretBroker({ source: stubSource({ TK: "v" }) });
    broker.grant({ key: "TK", scope: { kind: "workspace", workspaceId: "ws-1" }, reason: "r" });

    expect((await broker.resolveInjection({ id: "ws-1" }, ["TK"])).env).toEqual({ TK: "v" });
    expect((await broker.resolveInjection({ id: "ws-2" }, ["TK"])).denied).toEqual([{ key: "TK", reason: "not_granted" }]);
  });

  it("matches a label grant across every workspace sharing that label", async () => {
    const broker = createSecretBroker({ source: stubSource({ SHARED: "shared-val" }) });
    broker.grant({ key: "SHARED", scope: { kind: "label", label: "ci-runner" }, reason: "all ci runners" });

    const matched = await broker.resolveInjection({ id: "ws-9", label: "ci-runner" }, ["SHARED"]);
    expect(matched.env).toEqual({ SHARED: "shared-val" });
    // A workspace with a different label (or none) does not match.
    expect((await broker.resolveInjection({ id: "ws-9", label: "other" }, ["SHARED"])).denied).toEqual([
      { key: "SHARED", reason: "not_granted" }
    ]);
    expect((await broker.resolveInjection({ id: "ws-9" }, ["SHARED"])).denied).toEqual([
      { key: "SHARED", reason: "not_granted" }
    ]);
  });

  it("expires a grant at its TTL (deterministic injected clock)", async () => {
    let now = 1_000;
    const broker = createSecretBroker({ source: stubSource({ T: "v" }), clock: () => now });
    broker.grant({ key: "T", scope: { kind: "workspace", workspaceId: "ws" }, reason: "short-lived", ttlMs: 500 });

    now = 1_400; // before expiry (expiresAt = 1500)
    expect((await broker.resolveInjection({ id: "ws" }, ["T"])).env).toEqual({ T: "v" });

    now = 1_500; // at/after expiry
    expect((await broker.resolveInjection({ id: "ws" }, ["T"])).denied).toEqual([{ key: "T", reason: "expired" }]);
  });

  it("revokes a grant (idempotent) and denies with reason 'revoked'", async () => {
    const broker = createSecretBroker({ source: stubSource({ R: "v" }) });
    const grant = broker.grant({ key: "R", scope: { kind: "workspace", workspaceId: "ws" }, reason: "r" });

    expect((await broker.resolveInjection({ id: "ws" }, ["R"])).env).toEqual({ R: "v" });
    expect(broker.revoke(grant.id)).toBe(true);
    expect(broker.revoke(grant.id)).toBe(false); // idempotent
    expect(broker.revoke("no-such-grant")).toBe(false);
    expect((await broker.resolveInjection({ id: "ws" }, ["R"])).denied).toEqual([{ key: "R", reason: "revoked" }]);
    expect(broker.listGrants().some((g) => g.id === grant.id)).toBe(false);
  });

  it("denies a granted key when the source has no value ('no_value')", async () => {
    const broker = createSecretBroker({ source: stubSource({}) });
    broker.grant({ key: "MISSING", scope: { kind: "workspace", workspaceId: "ws" }, reason: "r" });
    expect((await broker.resolveInjection({ id: "ws" }, ["MISSING"])).denied).toEqual([
      { key: "MISSING", reason: "no_value" }
    ]);
  });

  it("fails closed when the source throws ('source_error'), leaking nothing", async () => {
    const broker = createSecretBroker({
      source: {
        get: () => {
          throw new Error("vault unreachable");
        }
      }
    });
    broker.grant({ key: "X", scope: { kind: "workspace", workspaceId: "ws" }, reason: "r" });
    const result = await broker.resolveInjection({ id: "ws" }, ["X"]);
    expect(result.injected).toEqual([]);
    expect(result.denied).toEqual([{ key: "X", reason: "source_error" }]);
    expect(JSON.stringify(result)).not.toContain("vault unreachable");
  });

  it("rejects malformed grants (fail-closed, typed)", () => {
    const broker = createSecretBroker({ source: stubSource({ K: "v" }) });
    const ok: SecretGrant = { key: "K", scope: { kind: "workspace", workspaceId: "ws" }, reason: "r" };
    expectGrantRejected(() => broker.grant({ ...ok, key: "" }), "invalid_grant");
    expectGrantRejected(() => broker.grant({ ...ok, reason: "  " }), "invalid_grant");
    expectGrantRejected(() => broker.grant({ ...ok, ttlMs: 0 }), "invalid_grant");
    expectGrantRejected(() => broker.grant({ ...ok, scope: { kind: "workspace", workspaceId: "" } }), "invalid_scope");
    expectGrantRejected(() => broker.grant({ ...ok, scope: { kind: "label", label: "" } }), "invalid_scope");
  });
});

describe("secret broker - audit never carries a value", () => {
  it("records key + decision but no secret value in the audit trail", async () => {
    const secret = "super-secret-value-9z";
    const broker = createSecretBroker({ source: stubSource({ API_TOKEN: secret }) });
    broker.grant({ key: "API_TOKEN", scope: { kind: "workspace", workspaceId: "ws" }, reason: "deploy" });
    await broker.resolveInjection({ id: "ws" }, ["API_TOKEN", "OTHER"]);

    const audit = broker.audit();
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(audit.some((e) => e.kind === "grant" && e.key === "API_TOKEN")).toBe(true);
    expect(audit.some((e) => e.kind === "inject" && e.key === "API_TOKEN" && e.workspaceId === "ws")).toBe(true);
    expect(audit.some((e) => e.kind === "deny" && e.key === "OTHER" && e.reason === "not_granted")).toBe(true);
  });
});

describe("secret broker - durable ledger (Article XI: survives restart)", () => {
  let dir: string;
  let ledgerPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "omega-secret-ledger-"));
    ledgerPath = path.join(dir, "secrets.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("replays grants + decisions from disk into a fresh broker; the file holds no value", async () => {
    const secret = "durable-secret-val";
    const first = createSecretBroker({ source: stubSource({ DT: secret }), ledgerPath });
    const grant = first.grant({
      key: "DT",
      scope: { kind: "workspace", workspaceId: "ws-d" },
      reason: "survive restart",
      ttlMs: 100_000
    });
    // Record an inject decision AND a deny decision so the audit trail has both to rehydrate.
    await first.resolveInjection({ id: "ws-d" }, ["DT", "UNGRANTED"]);

    // A brand-new broker over the SAME ledger file == a process restart.
    const second = createSecretBroker({ source: stubSource({ DT: secret }), ledgerPath });

    // The grant survived: injection still works and the grant is listed.
    expect((await second.resolveInjection({ id: "ws-d" }, ["DT"])).env).toEqual({ DT: secret });
    expect(second.listGrants().some((g) => g.id === grant.id)).toBe(true);

    // The audit trail survived.
    const audit = second.audit();
    expect(audit.some((e) => e.kind === "grant" && e.grantId === grant.id)).toBe(true);
    expect(audit.some((e) => e.kind === "inject" && e.key === "DT")).toBe(true);
    expect(audit.some((e) => e.kind === "deny" && e.key === "UNGRANTED")).toBe(true);

    // The on-disk ledger NEVER contains the secret value - only keys + decisions.
    const raw = readFileSync(ledgerPath, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).toContain("DT");
    expect(raw).toContain("grant");
  });

  it("a revoke persists across restart (a revoked grant stays denied)", async () => {
    const first = createSecretBroker({ source: stubSource({ RK: "v" }), ledgerPath });
    const grant = first.grant({ key: "RK", scope: { kind: "workspace", workspaceId: "ws-r" }, reason: "r" });
    expect(first.revoke(grant.id)).toBe(true);

    const second = createSecretBroker({ source: stubSource({ RK: "v" }), ledgerPath });
    expect((await second.resolveInjection({ id: "ws-r" }, ["RK"])).denied).toEqual([{ key: "RK", reason: "revoked" }]);
    expect(second.listGrants().some((g) => g.id === grant.id)).toBe(false);
  });

  it("tolerates a torn final line (hard kill mid-append) without losing prior revocations", async () => {
    const first = createSecretBroker({ source: stubSource({ TK: "v" }), ledgerPath });
    const grant = first.grant({ key: "TK", scope: { kind: "workspace", workspaceId: "ws-t" }, reason: "r" });
    expect(first.revoke(grant.id)).toBe(true);
    // Simulate a crash mid-append: a partial JSON fragment with no terminating newline.
    appendFileSync(ledgerPath, '{"op":"grant","gra');

    const second = createSecretBroker({ source: stubSource({ TK: "v" }), ledgerPath });
    expect((await second.resolveInjection({ id: "ws-t" }, ["TK"])).denied).toEqual([{ key: "TK", reason: "revoked" }]);
  });

  it("completes a well-formed final line missing only its newline, then replays it", async () => {
    const first = createSecretBroker({ source: stubSource({ CL: "v" }), ledgerPath });
    const grantA = first.grant({ key: "CL", scope: { kind: "workspace", workspaceId: "ws-c" }, reason: "a" });
    first.grant({ key: "CL", scope: { kind: "workspace", workspaceId: "ws-c" }, reason: "b" });
    // A complete record killed before its newline was flushed: repaired, then applied.
    appendFileSync(ledgerPath, JSON.stringify({ op: "revoke", grantId: grantA.id, at: new Date(0).toISOString() }));

    const second = createSecretBroker({ source: stubSource({ CL: "v" }), ledgerPath });
    expect(second.listGrants().some((g) => g.id === grantA.id)).toBe(false);
    expect(second.listGrants().length).toBe(1);
  });

  it("refuses to boot on a mid-ledger unparseable line (a dropped revoke must never silently re-arm)", () => {
    const first = createSecretBroker({ source: stubSource({ CK: "v" }), ledgerPath });
    const grant = first.grant({ key: "CK", scope: { kind: "workspace", workspaceId: "ws-k" }, reason: "r" });
    expect(first.revoke(grant.id)).toBe(true);
    // Corrupt ONE mid-file line (e.g. disk damage): a tail repair cannot help, so boot must fail.
    const lines = readFileSync(ledgerPath, "utf8").split("\n");
    lines[1] = "%%%corrupted%%%";
    writeFileSync(ledgerPath, lines.join("\n"), "utf8");

    expectCorruptLedger(() => createSecretBroker({ source: stubSource({ CK: "v" }), ledgerPath }));
  });

  it("refuses to boot on a parseable-but-foreign ledger line (unknown op)", () => {
    const first = createSecretBroker({ source: stubSource({ FK: "v" }), ledgerPath });
    first.grant({ key: "FK", scope: { kind: "workspace", workspaceId: "ws-f" }, reason: "r" });
    appendFileSync(ledgerPath, `${JSON.stringify({ op: "purge", at: new Date(0).toISOString() })}\n`);

    expectCorruptLedger(() => createSecretBroker({ source: stubSource({ FK: "v" }), ledgerPath }));
  });

  it("refuses to boot on a known op with a malformed payload (revoke missing grantId)", () => {
    const first = createSecretBroker({ source: stubSource({ MK: "v" }), ledgerPath });
    const grant = first.grant({ key: "MK", scope: { kind: "workspace", workspaceId: "ws-m" }, reason: "r" });
    appendFileSync(ledgerPath, `${JSON.stringify({ op: "revoke", at: new Date(0).toISOString() })}\n`);

    expectCorruptLedger(() => createSecretBroker({ source: stubSource({ MK: "v" }), ledgerPath }));
    // And the original broker's in-memory state is untouched by the malformed on-disk line.
    expect(first.listGrants().some((g) => g.id === grant.id)).toBe(true);
  });
});

describe("secret broker - real injection into the local sandbox provider", () => {
  let baseDir: string;
  let provider: SandboxProvider;
  const workspaces: SandboxWorkspace[] = [];

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-secret-exec-base-"));
    provider = createLocalSandboxProvider({ baseDir });
  });

  afterEach(async () => {
    for (const ws of workspaces.splice(0)) {
      await provider.destroyWorkspace(ws).catch(() => undefined);
    }
    await rm(baseDir, { recursive: true, force: true });
  });

  it("feeds a granted secret into a REAL exec; the granted key is present, a denied key absent", async () => {
    const broker = createSecretBroker({ source: stubSource({ INJECTED_TOKEN: "sekret-42" }) });
    const workspace = await provider.createWorkspace({ label: "exec-ws" });
    workspaces.push(workspace);

    // Grant by label so it binds to the freshly-created workspace without knowing its id up front.
    broker.grant({ key: "INJECTED_TOKEN", scope: { kind: "label", label: "exec-ws" }, reason: "exec step needs the token" });

    const injection = await broker.resolveInjection(workspace, ["INJECTED_TOKEN", "DENIED_TOKEN"]);
    expect(injection.env).toEqual({ INJECTED_TOKEN: "sekret-42" });
    expect(injection.denied).toEqual([{ key: "DENIED_TOKEN", reason: "not_granted" }]);

    // The broker's env is the ONLY channel: the granted value appears, the denied one is empty.
    const result = await provider.exec(workspace, {
      command: "sh",
      args: ["-c", 'printf "[%s][%s]" "$INJECTED_TOKEN" "$DENIED_TOKEN"'],
      env: injection.env
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("[sekret-42][]");
  });
});
