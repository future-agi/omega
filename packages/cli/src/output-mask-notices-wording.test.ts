import { describe, expect, it } from "vitest";
import { OUTPUT_MASK_FAILURE_NOTICES } from "./cli-main.js";

// The notices must match what the masker does:
// the five fixed masking-failure notices say "withheld or replaced", because a failed-closed stream may withhold what
// follows (JSON mode, nested JSON fragments, too-much-work) instead of writing a placeholder. Exact bytes, pinned.
describe("fw107c: the masking-failure notices match what the masker does (withheld or replaced)", () => {
  it("too-many-matches", () => {
    expect(OUTPUT_MASK_FAILURE_NOTICES["too-many-matches"]).toBe("omega: affected output was withheld or replaced with [redacted] because it contained too many possible saved-key or credential-value matches to mask individually, so the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n");
  });
  it("too-large", () => {
    expect(OUTPUT_MASK_FAILURE_NOTICES["too-large"]).toBe("omega: the masking patterns for saved keys, credential values and command-line text exceeded their size limit, so affected output was withheld or replaced with [redacted] and the command exits with an error. Output already written is unchanged. The error is about the output only: the operation may already have completed, so check before running it again.\n");
  });
  it("unparseable-json", () => {
    expect(OUTPUT_MASK_FAILURE_NOTICES["unparseable-json"]).toBe("omega: this command's output was handled as JSON and contained what may be a saved key or credential value that could not be masked safely there, so affected JSON output was withheld or replaced with [redacted] and the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n");
  });
  it("too-much-work", () => {
    expect(OUTPUT_MASK_FAILURE_NOTICES["too-much-work"]).toBe("omega: checking part of this output for saved keys or credential values needed too much work, so affected output was withheld or replaced with [redacted] and the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n");
  });
  it("masking-error", () => {
    expect(OUTPUT_MASK_FAILURE_NOTICES["masking-error"]).toBe("omega: output masking failed, so affected output was withheld or replaced with [redacted] and the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n");
  });
  it("no notice still says only \"replaced\" or \"the rest of this output\"", () => {
    for (const text of Object.values(OUTPUT_MASK_FAILURE_NOTICES)) {
      expect(text).toContain("withheld or replaced with [redacted]");
      expect(text).not.toContain("the rest of this output");
      expect(text).not.toContain("part of this output was replaced");
    }
  });
});

describe("library masking warnings (no listener installed)", () => {
  it("pins the exact bytes of the two warnings", async () => {
    const mod = await import("./output-mask-stream.js") as Record<string, unknown>;
    expect(mod.LIBRARY_MASK_FAILURE_WARNING).toBe("omega: output masking failed closed, so affected text was withheld or replaced with [redacted].");
    expect((mod.libraryStoreUnreadableWarning as (reason: string) => string)("unreadable")).toBe("omega: connect.json could not be used (unreadable), so long strings of letters and digits in this output are shown as [redacted] in case they are saved keys.");
  });
});
