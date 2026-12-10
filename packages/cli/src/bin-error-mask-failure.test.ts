import { describe, expect, it, vi } from "vitest";

// fw107b r29 (site gate on N1-N5 at r27, lens a P2): the bin's and the usage error's masker (maskBinError) is a closed
// failure when it throws: [redacted] in place of the message, notice N5 once, exit code 1; never a silent placeholder.
// The helper it calls is made to throw here (this file's own module mock).
vi.mock("./environment-variable-name.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./environment-variable-name.js")>();
  return { ...actual, printedErrorSecrets: () => { throw new Error("synthetic masker failure"); } };
});

import * as cliMain from "./cli-main.js";

describe("r29: the bin error masker that throws is a closed failure", () => {
  it("an unknown command's message is [redacted], N5 is said once, and the exit code is 1", async () => {
    const notices = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES ?? {};
    const saved = [process.stdout.write, process.stderr.write] as const;
    let err = "";
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    let message = "";
    try {
      await cliMain.runMain(["no-such-command-r29"]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    try {
      expect(message).toBe("[redacted]");
      expect(err.split(notices["masking-error"] ?? "<missing N5>").length - 1).toBe(1);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }
  });
});
