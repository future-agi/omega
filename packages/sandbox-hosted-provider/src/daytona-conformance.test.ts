/**
 * The full sandbox conformance kit against the fake Daytona server: keyless, real command
 * execution, no network. The live twin is `daytona.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSandboxConformance } from "@omega/core";
import { createDaytonaSandboxProvider } from "./daytona.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";

let fake: FakeDaytona;
beforeAll(async () => {
  fake = await startFakeDaytona();
});
afterAll(async () => {
  await fake.close();
});

describe("daytona provider against the fake server", () => {
  it("passes every core conformance case and leaves no sandbox behind", async () => {
    const provider = createDaytonaSandboxProvider({ apiKey: fake.apiKey, apiUrl: fake.url });
    try {
      const report = await runSandboxConformance(provider, { label: "daytona-fake", timeoutKillMs: 2_000 });
      const failures = report.cases.filter((c) => !c.ok);
      expect(failures, JSON.stringify(failures)).toEqual([]);
      expect(report.passed).toBe(10);
      expect(fake.sandboxes.size).toBe(1); // one sandbox served all ten cases
    } finally {
      await provider.close();
    }
    expect(fake.sandboxes.size).toBe(0);
  });
});
