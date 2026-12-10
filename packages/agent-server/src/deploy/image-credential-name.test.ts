// A registry credential is named, never given by value: a refused name must not be echoed into the error.
import { describe, expect, it } from "vitest";
import { deploymentRequest } from "./control-plane.js";
import { DeployProtocolError } from "./protocol.js";

const BUNDLE = { sha256: "a".repeat(64), contentSha256: "b".repeat(64), archive: Buffer.from("x") };
const IMAGE = `registry.example/team/agent@sha256:${"c".repeat(64)}`;
const FIXED = "imageCredential must name a registry credential (letters, digits and underscores, not a reserved Omega name), never its value.";

describe("image registry credential names", () => {
  it("an invalid registry credential name is refused without echoing the input", () => {
    for (const imageCredential of ["sk-live pasted value 1234", "ghp/abcdef0123456789", "OMEGA_SERVE_TOKEN", ""]) {
      let caught: unknown;
      try { deploymentRequest({ name: "agent", bundle: BUNDLE, image: IMAGE, imageCredential } as Parameters<typeof deploymentRequest>[0]); }
      catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(DeployProtocolError);
      expect((caught as Error).message).toBe(FIXED);
      if (imageCredential !== "") expect((caught as Error).message).not.toContain(imageCredential);
    }
  });
});
