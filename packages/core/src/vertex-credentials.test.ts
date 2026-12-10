import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { requireVertexCredentialsPath, resolveVertexCredentialsPath } from "./vertex-credentials.js";

describe("Vertex credential path resolution", () => {
  it("uses the documented environment precedence and ignores blank values", () => {
    expect(resolveVertexCredentialsPath({
      OMEGA_VERTEX_CREDS: "  /tmp/preferred.json  ",
      OMEGA_VERTEX_SA: "/tmp/second.json",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/third.json"
    })).toBe("/tmp/preferred.json");
    expect(resolveVertexCredentialsPath({
      OMEGA_VERTEX_CREDS: "  ",
      OMEGA_VERTEX_SA: "/tmp/second.json",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/third.json"
    })).toBe("/tmp/second.json");
  });

  it("requires a configured readable file without loading its contents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-credentials-"));
    const credentialPath = path.join(dir, "service-account.json");
    writeFileSync(credentialPath, "fixture");
    try {
      expect(requireVertexCredentialsPath({ GOOGLE_APPLICATION_CREDENTIALS: credentialPath })).toBe(credentialPath);
      expect(() => requireVertexCredentialsPath({})).toThrow(/OMEGA_VERTEX_CREDS.*GOOGLE_APPLICATION_CREDENTIALS/);
      expect(() => requireVertexCredentialsPath({ OMEGA_VERTEX_SA: path.join(dir, "missing.json") })).toThrow(/not readable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
