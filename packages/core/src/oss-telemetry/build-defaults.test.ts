import { describe, expect, it, vi } from "vitest";

// Stands in for a release build, where scripts/release/stamp-telemetry-key.mjs bakes these values in.
vi.mock("./build-defaults.js", () => ({
  BUILD_POSTHOG_KEY: "dummy-release-build-key",
  BUILD_POSTHOG_HOST: "https://ingest.example.test",
  BUILD_OMEGA_VERSION: "9.8.7",
}));

const { readOssTelemetryStatus, resolvePostHogApiKey, resolvePostHogHost } = await import(
  "./config.js"
);

describe("release-build PostHog defaults", () => {
  it("uses the baked-in key and host when the environment sets none", () => {
    expect(resolvePostHogApiKey({ env: {} })).toBe("dummy-release-build-key");
    expect(resolvePostHogApiKey({ env: { OMEGA_POSTHOG_KEY: "  " } })).toBe(
      "dummy-release-build-key",
    );
    expect(resolvePostHogHost({ env: {} })).toBe("https://ingest.example.test");
    expect(
      readOssTelemetryStatus({ env: {}, configDir: "/nonexistent-omega-home", allowInTest: true })
        .configured,
    ).toBe(true);
  });

  it("lets the runtime environment and an explicit option override the baked-in values", () => {
    expect(resolvePostHogApiKey({ env: { OMEGA_POSTHOG_KEY: "runtime-key" } })).toBe("runtime-key");
    expect(
      resolvePostHogHost({ env: { OMEGA_POSTHOG_HOST: "https://self-hosted.example.test/" } }),
    ).toBe("https://self-hosted.example.test");
    // An explicit empty apiKey still means no key (the zero-request tests rely on it).
    expect(resolvePostHogApiKey({ env: {}, apiKey: "" })).toBeUndefined();
  });
});
