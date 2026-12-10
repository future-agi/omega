import { describe, expect, it } from "vitest";
import { backendCredentialPosture, backendHoldsCredential } from "./backend-credentials.js";
import { buildAuthReceipt, formatAuthReceipt } from "./auth-surface.js";

function authInput(providerId: string, backend?: string) {
  return {
    io: { stdout: { write: () => true } },
    json: false,
    workspaceRoot: "/tmp/ws",
    getProviderId: () => providerId,
    getModel: () => providerId,
    getBackend: () => backend
  };
}

describe("backend credential posture (OMEGA-QA-034)", () => {
  it("treats local offline backends as holding no account", () => {
    for (const name of ["echo", "local", "offline", "fixture", "mock", "stub", "none"]) {
      expect(backendCredentialPosture(name)).toBe("credential-free");
    }
  });

  it("defaults an unknown provider to credentialed, so the logout runbook is never hidden", () => {
    expect(backendHoldsCredential("anthropic")).toBe(true);
    expect(backendHoldsCredential("some-new-vendor")).toBe(true);
    expect(backendHoldsCredential("")).toBe(true);
  });

  it("matches on either the provider or the backend name", () => {
    expect(backendCredentialPosture("gpt-5.6", "echo")).toBe("credential-free");
    expect(backendCredentialPosture("ECHO")).toBe("credential-free");
  });

  it("/logout on echo says there is nothing to sign out of and prescribes no credential logout", () => {
    const text = formatAuthReceipt(buildAuthReceipt(authInput("echo", "echo"), "logout", []), false);
    expect(text).toContain("nothing to sign out of");
    expect(text).toContain("Running on: echo");
    expect(text).not.toContain("Signed in now");
    expect(text).not.toContain("omega auth logout");
  });

  it("/logout on a real provider still gives the credential logout runbook", () => {
    const text = formatAuthReceipt(buildAuthReceipt(authInput("anthropic"), "logout", []), false);
    expect(text).toContain("Signed in now: anthropic");
    expect(text).toContain("omega auth logout");
  });

  it("--json reports the posture and drops the revoke steps for a credential-free backend", () => {
    const receipt = buildAuthReceipt(authInput("echo", "echo"), "logout", []);
    expect(receipt.current.credentialPosture).toBe("credential-free");
    expect(receipt.next).not.toContain("omega auth logout");
    expect(receipt.next).toEqual(["omega auth status", "start a new chat process"]);
  });
});
