import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryProxyCommand } from "./memory-living-command.js";

describe("memory proxy local-only admission", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses a remote upstream before opening the proxy", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    await expect(
      memoryProxyCommand(["--upstream", "https://vendor.example", "--check"]),
    ).rejects.toThrow(/OMEGA_LOCAL_ONLY/);
  });
});
