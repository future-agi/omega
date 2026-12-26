import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backendCredentialPresent } from "./backend-credential-present.js";
import { runModelRegistryArgv } from "./tui/model-registry-slash.js";

let home = "";
beforeEach(() => (home = mkdtempSync(path.join(tmpdir(), "omega-saved-model-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("whether the saved model can answer, for what `omega` alone says", () => {
  it("counts a service with its own address once it is added, and no name that nobody added", async () => {
    const env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    expect(await backendCredentialPresent("local-18317", env)).toBe(false);
    await runModelRegistryArgv(
      [
        "providers",
        "add",
        "--openai-compatible",
        "http://127.0.0.1:18317/v1",
        "--id",
        "local-18317",
        "--key-stdin",
        "--default-model",
        "gpt-6.3-astra",
      ],
      { env, cwd: home, stdin: "made-up-key" },
    );
    expect(await backendCredentialPresent("local-18317", env)).toBe(true);
    expect(await backendCredentialPresent("another", env)).toBe(false);
  });
});
