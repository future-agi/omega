// Deterministic request/response doubles only; no registry or live control plane is contacted.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { DeploymentClient } from "./client.js";
import { ControlPlaneError, deploymentIdempotencyKey, deploymentRequest, deployToControlPlane } from "./control-plane.js";
import { DeployProtocolError } from "./protocol.js";

const IMAGE = `registry.example/team/agent@sha256:${"a".repeat(64)}`;
const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "b".repeat(64), contentSha256: "c".repeat(64)
};
const INPUT = { name: "image-fixture", bundle: BUNDLE, env: { SETTING: "one" }, secretRefs: ["MODEL_KEY"] };
const CONNECTION = { baseUrl: "https://deploy.example", token: "synthetic-control-token" };
const LIVE = { id: "image-1", name: INPUT.name, revision: 1, status: "live" };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// Variables deliberately carry the new input field so the RED revision fails on behavior, not missing exports/types.
describe("image-source registry credential", () => {
  it("an image-source create body carries the registry credential name only", async () => {
    const input = { ...INPUT, image: IMAGE, imageCredential: "REGISTRY_PULL" };
    const request = deploymentRequest(input);
    expect(request).toMatchObject({ kind: "image", image: IMAGE, imageCredential: "REGISTRY_PULL" });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => response(LIVE));
    await new DeploymentClient({ ...CONNECTION, fetch }).create(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual(request);
    expect(request.env).toEqual(INPUT.env);
    expect(request.secretRefs).toEqual(INPUT.secretRefs);
    expect(deploymentRequest(INPUT)).not.toHaveProperty("imageCredential");
    expect(deploymentRequest({ ...INPUT, image: IMAGE })).not.toHaveProperty("imageCredential");
    const inherited = Object.assign(Object.create({ imageCredential: "INHERITED_PULL" }) as typeof input, INPUT, { image: IMAGE });
    expect(deploymentRequest(inherited)).not.toHaveProperty("imageCredential");
  });

  it("a registry credential without an image source is refused before any request", async () => {
    const fetch = vi.fn(async () => response(LIVE));
    const input = { ...INPUT, imageCredential: "REGISTRY_PULL" };
    const failure = new DeploymentClient({ ...CONNECTION, fetch }).create(input);
    await expect(failure).rejects.toBeInstanceOf(DeployProtocolError);
    await expect(failure).rejects.toThrow("imageCredential requires an image-source deployment.");
    expect(fetch).not.toHaveBeenCalled();
    const inheritedImage = Object.assign(Object.create({ image: IMAGE }) as typeof input, input);
    expect(() => deploymentRequest(inheritedImage)).toThrow("imageCredential requires an image-source deployment.");
  });

  it("an invalid registry credential name is refused with the secret-name rule", async () => {
    const fetch = vi.fn(async () => response(LIVE));
    for (const imageCredential of ["", "bad name", "registry/pull", "OMEGA_SERVE_TOKEN", "OMEGA_RUN_EVENTS_SECRET"]) {
      const input = { ...INPUT, image: IMAGE, imageCredential };
      const failure = deployToControlPlane({ ...CONNECTION, ...input, fetch });
      await expect(failure).rejects.toBeInstanceOf(DeployProtocolError);
      await expect(failure).rejects.toThrow("imageCredential must name a registry credential (letters, digits and underscores, not a reserved Omega name), never its value.");
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(() => deploymentRequest({ ...INPUT, image: "registry.example/team/agent:latest" })).toThrow(
      "image must be pinned by @sha256:<64 lowercase hex digest>. Tags are refused because they can move."
    );
  });

  it("the idempotency key changes with the credential name and is unchanged without one", () => {
    const material = [INPUT.name, BUNDLE.contentSha256, [["SETTING", "one"]], INPUT.secretRefs, { studio: false }];
    const key = (parts: unknown[]) => `omega-deploy-${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 40)}`;
    const input = { ...INPUT, image: IMAGE, imageCredential: "REGISTRY_PULL" };
    const other = { ...input, imageCredential: "OTHER_PULL" };
    const withCredential = deploymentIdempotencyKey(deploymentRequest(input));
    expect(withCredential).not.toBe(deploymentIdempotencyKey(deploymentRequest(other)));
    expect(withCredential).toBe(key([...material, IMAGE, "REGISTRY_PULL"]));
    expect(deploymentIdempotencyKey(deploymentRequest({ ...input }))).toBe(withCredential);
    expect(deploymentIdempotencyKey(deploymentRequest(INPUT))).toBe(key(material));
    const withoutCredential = deploymentRequest({ ...INPUT, image: IMAGE });
    expect(deploymentIdempotencyKey(withoutCredential)).toBe(key([...material, IMAGE]));
    expect(withCredential).not.toBe(deploymentIdempotencyKey(withoutCredential));
    const inherited = Object.assign(Object.create({ imageCredential: "INHERITED_PULL" }) as typeof withoutCredential, withoutCredential);
    expect(deploymentIdempotencyKey(inherited)).toBe(key([...material, IMAGE]));
  });

  it("a control plane image_ref_not_pinned or unknown_registry_credential refusal keeps its code and message", async () => {
    for (const [code, message] of [
      ["image_ref_not_pinned", "image must be pinned by @sha256:<64 lowercase hex digest>. Tags are refused because they can move."],
      ["unknown_registry_credential", "No registry credential named REGISTRY_PULL is configured on this control plane."]
    ]) {
      const fetch = vi.fn(async () => response({ error: { code, message } }, 400));
      const input = { ...INPUT, image: IMAGE, imageCredential: "REGISTRY_PULL" };
      const error = await new DeploymentClient({ ...CONNECTION, fetch }).create(input).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ControlPlaneError);
      expect(error).toMatchObject({ status: 400 });
      expect((error as Error).message).toContain(code);
      expect((error as Error).message).toContain(message);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    // Unrecognized/malformed refusals and other HTTP statuses retain the existing fixed-category error.
    for (const body of [{ error: { code: "other_refusal", message: "synthetic-private-diagnostic" } },
      null]) {
      const error = await deployToControlPlane({ ...CONNECTION, ...INPUT, image: IMAGE,
        fetch: async () => response(body, 400) }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ControlPlaneError);
      expect((error as Error).message).toBe("The control plane refused the deploy (400).");
    }
    await expect(deployToControlPlane({ ...CONNECTION, ...INPUT, image: IMAGE,
      fetch: async () => response({ error: { code: "unknown_registry_credential", message: "synthetic-private-diagnostic" } }, 403)
    })).rejects.toThrow("The control plane refused the deploy (403). Check the token in --token-file.");
  });
});
