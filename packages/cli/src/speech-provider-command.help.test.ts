import { describe, expect, it } from "vitest";
import { speechProviderCommand } from "./speech-provider-command.js";

describe("omega speech-provider help", () => {
  it("offers only --speech-provider values that `check` accepts (none is rejected there)", async () => {
    let out = "";
    await expect(speechProviderCommand(["--help"], { stdout: { write: (chunk: string) => { out += chunk; return true; } } })).resolves.toBe(0);
    const providerLine = out.split("\n").find((line) => line.trimStart().startsWith("--speech-provider ")) ?? "";
    expect(providerLine).toContain("audio-compatible");
    expect(providerLine).not.toContain("none");
  });

  it("pins the behaviour the help must match: `check --speech-provider none` is refused", async () => {
    await expect(speechProviderCommand(["check", "--speech-provider", "none", "--check"], {
      stdout: { write: () => true },
      env: {}
    })).rejects.toThrow(/Speech provider config required/);
  });
});
