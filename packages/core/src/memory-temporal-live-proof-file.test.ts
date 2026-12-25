import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

it("the live proof names a file that is not valid JSON and the place, and repeats nothing of its text", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-proof-not-json-"));
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("OMEGA_TEMPORAL_PROOF_RETRIEVAL_ONLY", "");
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const file = path.join(root, "auth.json");
    writeFileSync(file, `{\n  "note": ${["zqv", "wkx", "jyp"].join("")}\n}`);
    // The script runs when it is imported, and it reads this file before it asks a model.
    const said = await import("./memory-temporal-live-proof.js").then(
      () => "nothing was thrown",
      (error: Error) => `${error.message} ${String(error.cause)}`,
    );
    expect(said).toBe(`${file} is not valid JSON at line 2 column 11 undefined`);
  } finally {
    stdout.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
