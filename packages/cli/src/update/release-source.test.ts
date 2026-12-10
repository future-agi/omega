import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_RELEASE_BASE_URL,
  DEFAULT_RELEASE_CHANNEL,
  compareVersions,
  isNewerVersion,
  latestManifestUrl,
  normalizeBaseUrl,
  normalizeDownloadUrl,
  parseLatestManifest,
  parseVersion,
  pinnedManifestUrl,
  readReleaseConfig,
  resolveChannel,
  resolveLatestManifestUrl,
  resolveReleaseBaseUrl,
  validateLatestManifest
} from "./release-source.js";

function tempHome(config?: unknown): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-release-src-"));
  if (config !== undefined) {
    writeFileSync(path.join(home, "config.json"), JSON.stringify(config), "utf8");
  }
  return { OMEGA_HOME: home };
}

describe("normalizeBaseUrl", () => {
  it("strips trailing slashes and drops query/hash/creds to origin+path", () => {
    expect(normalizeBaseUrl("https://r.example.com/")).toBe("https://r.example.com");
    expect(normalizeBaseUrl("https://r.example.com/base///")).toBe("https://r.example.com/base");
    expect(normalizeBaseUrl("https://r.example.com/base?x=1#frag")).toBe("https://r.example.com/base");
  });
  it("rejects non-http(s), empty, and junk", () => {
    expect(normalizeBaseUrl(undefined)).toBeUndefined();
    expect(normalizeBaseUrl("")).toBeUndefined();
    expect(normalizeBaseUrl("   ")).toBeUndefined();
    expect(normalizeBaseUrl("ftp://r.example.com")).toBeUndefined();
    expect(normalizeBaseUrl("not a url")).toBeUndefined();
    expect(normalizeBaseUrl("file:///etc")).toBeUndefined();
  });
});

describe("resolveReleaseBaseUrl — env > config > default", () => {
  it("defaults to the placeholder when nothing is set", () => {
    expect(resolveReleaseBaseUrl({ env: {} })).toBe(DEFAULT_RELEASE_BASE_URL);
  });
  it("config beats default", () => {
    expect(resolveReleaseBaseUrl({ env: {}, config: { releaseBaseUrl: "https://mine.example/x/" } })).toBe(
      "https://mine.example/x"
    );
  });
  it("env beats config", () => {
    expect(
      resolveReleaseBaseUrl({
        env: { OMEGA_RELEASE_BASE_URL: "https://env.example" },
        config: { releaseBaseUrl: "https://cfg.example" }
      })
    ).toBe("https://env.example");
  });
  it("an invalid env value falls through instead of stranding the user", () => {
    expect(
      resolveReleaseBaseUrl({ env: { OMEGA_RELEASE_BASE_URL: "nonsense" }, config: { releaseBaseUrl: "https://cfg.example" } })
    ).toBe("https://cfg.example");
    expect(resolveReleaseBaseUrl({ env: { OMEGA_RELEASE_BASE_URL: "nonsense" } })).toBe(DEFAULT_RELEASE_BASE_URL);
  });
});

describe("resolveChannel — env > config > stable", () => {
  it("defaults to stable", () => {
    expect(resolveChannel({ env: {} })).toBe(DEFAULT_RELEASE_CHANNEL);
  });
  it("env and config override, invalid falls through", () => {
    expect(resolveChannel({ env: { OMEGA_RELEASE_CHANNEL: "beta" } })).toBe("beta");
    expect(resolveChannel({ env: {}, config: { releaseChannel: "nightly" } })).toBe("nightly");
    expect(resolveChannel({ env: { OMEGA_RELEASE_CHANNEL: "../evil" } })).toBe(DEFAULT_RELEASE_CHANNEL);
    expect(resolveChannel({ env: { OMEGA_RELEASE_CHANNEL: "has space" } })).toBe(DEFAULT_RELEASE_CHANNEL);
  });
});

describe("manifest URL builders", () => {
  it("latestManifestUrl joins with exactly one separator", () => {
    expect(latestManifestUrl("https://r.example", "stable")).toBe("https://r.example/stable/latest.json");
    expect(latestManifestUrl("https://r.example/", "stable")).toBe("https://r.example/stable/latest.json");
  });
  it("pinnedManifestUrl points at the versions/ tree", () => {
    expect(pinnedManifestUrl("https://r.example", "stable", "0.2.0")).toBe(
      "https://r.example/stable/versions/0.2.0.json"
    );
  });
  it("resolveLatestManifestUrl combines resolution + build", () => {
    expect(resolveLatestManifestUrl({ env: { OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_RELEASE_CHANNEL: "beta" } })).toBe(
      "https://r.example/beta/latest.json"
    );
  });
});

describe("validateLatestManifest / parseLatestManifest", () => {
  const good = { version: "0.2.0", url: "https://r.example/stable/omega-cli-0.2.0.tgz", sha256: "a".repeat(64) };

  it("accepts a well-formed manifest and normalizes sha to lowercase", () => {
    const res = validateLatestManifest({ ...good, sha256: "A".repeat(64), notes: "hi", minNode: 22 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.manifest).toEqual({
        version: "0.2.0",
        url: good.url,
        sha256: "a".repeat(64),
        notes: "hi",
        minNode: 22
      });
    }
  });
  it("round-trips through JSON", () => {
    const res = parseLatestManifest(JSON.stringify(good));
    expect(res.ok).toBe(true);
  });
  it("rejects each broken field with a named reason", () => {
    expect(validateLatestManifest(null)).toMatchObject({ ok: false });
    expect(validateLatestManifest([])).toMatchObject({ ok: false });
    expect(validateLatestManifest({ ...good, version: "" })).toMatchObject({ ok: false, reason: expect.stringContaining("version") });
    expect(validateLatestManifest({ ...good, version: "vNope" })).toMatchObject({ ok: false, reason: expect.stringContaining("version") });
    expect(validateLatestManifest({ ...good, url: "ftp://x/y.tgz" })).toMatchObject({ ok: false, reason: expect.stringContaining("url") });
    expect(validateLatestManifest({ ...good, sha256: "xyz" })).toMatchObject({ ok: false, reason: expect.stringContaining("sha256") });
    expect(validateLatestManifest({ ...good, notes: 5 })).toMatchObject({ ok: false, reason: expect.stringContaining("notes") });
    expect(validateLatestManifest({ ...good, minNode: 0 })).toMatchObject({ ok: false, reason: expect.stringContaining("minNode") });
    expect(validateLatestManifest({ ...good, minNode: 22.5 })).toMatchObject({ ok: false });
  });
  it("captures JSON parse errors instead of throwing", () => {
    expect(parseLatestManifest("{not json")).toMatchObject({ ok: false, reason: expect.stringContaining("JSON") });
  });
});

describe("normalizeDownloadUrl", () => {
  it("keeps full path + query for signed URLs but rejects non-http(s)", () => {
    expect(normalizeDownloadUrl("https://cdn.example/x/y.tgz?sig=abc")).toBe("https://cdn.example/x/y.tgz?sig=abc");
    expect(normalizeDownloadUrl("file:///x.tgz")).toBeUndefined();
    expect(normalizeDownloadUrl("junk")).toBeUndefined();
  });
});

describe("parseVersion / compareVersions / isNewerVersion", () => {
  it("parses cores + prerelease, rejects junk", () => {
    expect(parseVersion("1.2.3")).toEqual({ release: [1, 2, 3], prerelease: [] });
    expect(parseVersion("1.2.3-rc.1")).toEqual({ release: [1, 2, 3], prerelease: ["rc", "1"] });
    expect(parseVersion("nope")).toBeUndefined();
  });
  it("orders release cores numerically (not lexically)", () => {
    expect(compareVersions("0.2.0", "0.10.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.2", "1.2.0")).toBe(0); // missing segments are zero
  });
  it("a release outranks its own prerelease, and prereleases order per semver", () => {
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0-rc.2")).toBe(-1);
    expect(compareVersions("1.0.0-rc", "1.0.0-rc.1")).toBe(-1); // fewer identifiers is smaller
  });
  it("isNewerVersion is strict and fail-closed on junk", () => {
    expect(isNewerVersion("0.0.1", "0.2.0")).toBe(true);
    expect(isNewerVersion("0.2.0", "0.2.0")).toBe(false);
    expect(isNewerVersion("0.2.0", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.0.1", "garbage")).toBe(false);
    expect(isNewerVersion("garbage", "9.9.9")).toBe(false);
  });
  it("compareVersions returns undefined on unparseable input", () => {
    expect(compareVersions("x", "1.0.0")).toBeUndefined();
  });
});

describe("readReleaseConfig — fail-soft file read", () => {
  it("missing file → {}", () => {
    expect(readReleaseConfig(tempHome())).toEqual({});
  });
  it("reads the two known keys and ignores the rest", () => {
    const env = tempHome({ releaseBaseUrl: "https://cfg.example", releaseChannel: "beta", other: 1 });
    expect(readReleaseConfig(env)).toEqual({ releaseBaseUrl: "https://cfg.example", releaseChannel: "beta" });
  });
  it("bad JSON → {} (never throws)", () => {
    const env = tempHome();
    writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), "{not json", "utf8");
    expect(readReleaseConfig(env)).toEqual({});
  });
  it("wrong-typed fields are dropped", () => {
    const env = tempHome({ releaseBaseUrl: 42, releaseChannel: null });
    expect(readReleaseConfig(env)).toEqual({});
  });
});
