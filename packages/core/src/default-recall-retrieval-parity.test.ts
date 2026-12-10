import { describe, expect, it } from "vitest";

import * as memory from "@omega/memory";

import { ASSEMBLY_ONLY_KEYS, RUNTIME_DEFAULT_RECALL } from "./contexts.js";

describe("default recall store keys", () => {
  it("the memory constant is what the runtime default sends to a store", () => {
    const dropped = new Set(["limit", ...Object.entries(ASSEMBLY_ONLY_KEYS)
      .filter(([, flags]) => flags.stripFirst === true || (flags.maskFromQuery !== undefined && flags.maskFromQuery !== false))
      .map(([key]) => key)]);
    const keep = Object.entries(RUNTIME_DEFAULT_RECALL).filter(([key]) => !dropped.has(key));
    // answerFromRecalledEvidence is assembly-only but neither stripped nor masked: the store reads it.
    expect(keep.map(([key]) => key)).toContain("answerFromRecalledEvidence");
    const constant = Reflect.get(memory, "DEFAULT_RECALL_RETRIEVAL") as unknown;
    expect(constant, "DEFAULT_RECALL_RETRIEVAL is exported by @omega/memory").toBeDefined();
    expect(constant).toEqual(Object.fromEntries(keep));
  });
});
