// The test guards still hold for workspace code that Node's own loader runs. This package's tests load the dist of
// other workspace packages (here @omega/core) with Node's loader, not Vitest's (scripts/lib/vitest-workspace-deps.mjs),
// so this file checks that the sign-in guard and the home-write guard of the shared setup files still see that code's
// child_process and fs calls. It must stay on Node's loader itself: no module mocks and no spies on built-in modules
// (core's vitest-workspace-deps.test.ts checks it does).
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { McpStdioClient, writeFileAtomicSync } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  installHomeWriteGuard,
  takeHomeWriteViolations,
} from "../../../scripts/lib/home-write-guard.mjs";
import { takeSignInViolations } from "../../../scripts/lib/no-sign-in-guard.mjs";

describe("guards over workspace dist loaded by Node", () => {
  it("the sign-in guard refuses a browser that @omega/core's dist would open", async () => {
    const client = new McpStdioClient({
      command: "open",
      args: ["https://example.com/"],
      requestTimeoutMs: 2_000,
    });
    try {
      await expect(client.listTools()).rejects.toThrow();
    } finally {
      await client.close().catch(() => undefined);
    }
    expect(takeSignInViolations()).toEqual(["opens a browser (open https://example.com/)"]);
  });

  it("the home-write guard refuses a write that @omega/core's dist makes under the start HOME", () => {
    const target = join(
      installHomeWriteGuard().watched[0]!,
      `guard-check-${randomBytes(6).toString("hex")}`,
      "x.json",
    );
    expect(() => writeFileAtomicSync(target, "{}")).toThrow(/home-write guard/);
    expect(takeHomeWriteViolations().map((violation) => violation.fn)).toContain("mkdirSync");
  });
});
