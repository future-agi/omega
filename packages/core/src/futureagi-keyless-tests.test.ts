/**
 * TRACE-FI — the test suites stay keyless on a machine whose shell holds Future AGI keys.
 *
 * With `FI_API_KEY` and `FI_SECRET_KEY` set, every `OmegaRuntime` a test builds would trace to the
 * real platform, prompts included. `vitest.setup.ts` removes the Future AGI variables before any test
 * file loads; the tests that need them (`futureagi-tracing*.test.ts`) set test values and a local
 * stand-in themselves. Every other package whose tests can build a runtime (any package that depends
 * on `@omega/core`) runs the same setup file.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveFutureAgiTracingConfig } from "./futureagi-tracing.js";

const PACKAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SHARED_SETUP = /setupFiles:\s*\[[^\]]*["']\.\.\/core\/vitest\.setup\.ts["']/;

describe("the test environment", () => {
  it("never carries the developer's Future AGI keys", () => {
    expect(process.env.FI_API_KEY).toBeUndefined();
    expect(process.env.FI_SECRET_KEY).toBeUndefined();
    expect(process.env.FI_TRACES_URL).toBeUndefined();
    expect(resolveFutureAgiTracingConfig()).toBeUndefined();
  });

  it("is the same in every package whose tests can build a runtime: each runs core's keyless setup", () => {
    const missing: string[] = [];
    for (const name of readdirSync(PACKAGES)) {
      const config = path.join(PACKAGES, name, "vitest.config.ts");
      const manifestPath = path.join(PACKAGES, name, "package.json");
      if (name === "core" || !existsSync(config) || !existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, Record<string, string> | undefined>;
      const dependsOnCore = ["dependencies", "devDependencies", "peerDependencies"].some((field) => manifest[field]?.["@omega/core"] !== undefined);
      if (dependsOnCore && !SHARED_SETUP.test(readFileSync(config, "utf8"))) missing.push(name);
    }
    expect(missing).toEqual([]);
  });
});
