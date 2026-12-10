// The runtime image an exported Dockerfile (omega deploy dockerfile, --compose) builds FROM: exportRuntimeImage's
// order, the published image (a repository a release sets with its first digest), and the fallback to the local tag
// while none is published. The published package names no image repository until then.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_RUNTIME_IMAGE, PUBLISHED_RUNTIME_DIGESTS, PUBLISHED_RUNTIME_REPOSITORY, publishedRuntimeImage } from "./dockerfile.js";
import { LocalDeployError } from "./local-record.js";
import { exportRuntimeImage, RUNTIME_IMAGE_ENV } from "./local-runtime.js";
import type { RuntimeSource } from "./runtime-source.js";

const DIGEST = `sha256:${"c".repeat(64)}`;
const RELEASED: RuntimeSource = { kind: "package", root: "/opt/omega", name: "@future-agi/omega", version: "1.4.0", bin: "dist/index.js" };
const CHECKOUT: RuntimeSource = { kind: "checkout", root: "/src/omega" };
const released = () => RELEASED;
const checkout = () => CHECKOUT;
/** A synthetic registry repository: tests never name a real one. */
const TEST_REPOSITORY = "registry.example.com/team/omega-serve-runtime";
const PINNED = `${TEST_REPOSITORY}:1.4.0@${DIGEST}`;

describe("the published runtime image", () => {
  it("is unset while none is published: no repository, no digests, and every export uses the local tag", () => {
    expect(PUBLISHED_RUNTIME_REPOSITORY).toBeUndefined();
    expect(PUBLISHED_RUNTIME_DIGESTS).toEqual({});
    expect(Object.isFrozen(PUBLISHED_RUNTIME_DIGESTS)).toBe(true);
    expect(publishedRuntimeImage("1.4.0")).toBeUndefined();
    expect(publishedRuntimeImage("1.4.0", { "1.4.0": DIGEST })).toBeUndefined();
  });

  it("is the repository tagged with the omega version and pinned by digest once a release sets both", () => {
    expect(publishedRuntimeImage("1.4.0", { "1.4.0": DIGEST }, TEST_REPOSITORY)).toBe(PINNED);
    for (const repository of ["", "UPPER/case", "has space/x", "registry.example.com/team/x:tag", "registry.example.com/team/x@sha256:abc"]) {
      expect(publishedRuntimeImage("1.4.0", { "1.4.0": DIGEST }, repository)).toBeUndefined();
    }
  });

  it("names no image repository under the internal organization anywhere in the published agent-server source", () => {
    // The release's held-text lint refuses an internal-repository mention in a published package (stage-npm).
    const internal = /(?<!@)\bfuture-agi\/omega[\w.-]*/;
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && internal.test(readFileSync(full, "utf8"))) offenders.push(path.relative(src, full));
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });

  it("has no reference for a version without a well-formed digest", () => {
    expect(publishedRuntimeImage("1.4.0", { "1.3.0": DIGEST }, TEST_REPOSITORY)).toBeUndefined();
    expect(publishedRuntimeImage("1.4.0", { "1.4.0": "sha256:abc" }, TEST_REPOSITORY)).toBeUndefined();
    expect(publishedRuntimeImage("1.4.0", { "1.4.0": `sha512:${"c".repeat(128)}` })).toBeUndefined();
    expect(publishedRuntimeImage("1.4.0 bad", { "1.4.0 bad": DIGEST })).toBeUndefined();
    expect(publishedRuntimeImage("constructor", {})).toBeUndefined();
  });
});

describe("exportRuntimeImage", () => {
  it("resolves --runtime-image, then OMEGA_RUNTIME_IMAGE, then published for a package source, then omega-serve-runtime:local", () => {
    const digests = { "1.4.0": DIGEST };
    const repository = TEST_REPOSITORY;
    const env = { [RUNTIME_IMAGE_ENV]: "registry.example.com/team/runtime:2" };
    expect(RUNTIME_IMAGE_ENV).toBe("OMEGA_RUNTIME_IMAGE");
    expect(exportRuntimeImage({ flag: "registry.example.com/team/flag:1", env, source: released, digests, repository }))
      .toEqual({ image: "registry.example.com/team/flag:1", from: "flag", published: false });
    expect(exportRuntimeImage({ env, source: released, digests, repository }))
      .toEqual({ image: "registry.example.com/team/runtime:2", from: "env", published: false });
    expect(exportRuntimeImage({ env: {}, source: released, digests, repository })).toEqual({ image: PINNED, from: "release", published: true });
    expect(exportRuntimeImage({ env: {}, source: checkout, digests, repository })).toEqual({ image: DEFAULT_RUNTIME_IMAGE, from: "default", published: false });
  });

  it("takes OMEGA_RUNTIME_IMAGE=local as the local tag, even for a released package with a published digest", () => {
    expect(exportRuntimeImage({ env: { [RUNTIME_IMAGE_ENV]: "local" }, source: released, digests: { "1.4.0": DIGEST }, repository: TEST_REPOSITORY }))
      .toEqual({ image: DEFAULT_RUNTIME_IMAGE, from: "env", published: false });
  });

  it("an explicit --runtime-image of the local tag wins over OMEGA_RUNTIME_IMAGE and a published image", () => {
    expect(exportRuntimeImage({ flag: DEFAULT_RUNTIME_IMAGE, env: { [RUNTIME_IMAGE_ENV]: "x/y:1" }, source: released, digests: { "1.4.0": DIGEST }, repository: TEST_REPOSITORY }))
      .toEqual({ image: DEFAULT_RUNTIME_IMAGE, from: "flag", published: false });
  });

  it("falls back to omega-serve-runtime:local while no published digest is known for a released package", () => {
    expect(exportRuntimeImage({ env: {}, source: released })).toEqual({ image: DEFAULT_RUNTIME_IMAGE, from: "default", published: false });
    expect(exportRuntimeImage({ env: {}, source: released, digests: { "1.3.9": DIGEST }, repository: TEST_REPOSITORY }))
      .toEqual({ image: DEFAULT_RUNTIME_IMAGE, from: "default", published: false });
  });

  it("falls back to the local tag when the running omega has no readable source, and ignores an empty OMEGA_RUNTIME_IMAGE", () => {
    const unreadable = (): RuntimeSource => { throw new Error("no manifest"); };
    expect(exportRuntimeImage({ env: { [RUNTIME_IMAGE_ENV]: "  " }, source: unreadable, digests: { "1.4.0": DIGEST }, repository: TEST_REPOSITORY }))
      .toEqual({ image: DEFAULT_RUNTIME_IMAGE, from: "default", published: false });
  });

  it.each(["has space:1", "two\nlines", "FROM:x", "repo@sha256:abc", "UPPER/case:1"])("refuses OMEGA_RUNTIME_IMAGE=%j that is not an image reference", (value) => {
    expect(() => exportRuntimeImage({ env: { [RUNTIME_IMAGE_ENV]: value }, source: checkout })).toThrow(LocalDeployError);
    expect(() => exportRuntimeImage({ env: { [RUNTIME_IMAGE_ENV]: value }, source: checkout })).toThrow(/OMEGA_RUNTIME_IMAGE/);
  });

  it("accepts an OMEGA_RUNTIME_IMAGE pinned by digest", () => {
    const pinned = `registry.example.com:5000/team/runtime:2@${DIGEST}`;
    expect(exportRuntimeImage({ env: { [RUNTIME_IMAGE_ENV]: pinned }, source: checkout })).toEqual({ image: pinned, from: "env", published: false });
  });
});
