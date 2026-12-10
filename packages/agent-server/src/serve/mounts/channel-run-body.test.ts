import { describe, expect, it } from "vitest";
import { STUDIO_TRUSTED_RUN_BODY_HEADER } from "@omega/studio";
import { CHANNEL_RUN_BODY_BYTES, markChannelRunBody } from "./channel-run-body.js";

describe("channel run body limit", () => {
  it("is 16 MiB: a photo of several MiB as base64 with its JSON fits, and nothing near unbounded", () => {
    const MiB = 1024 * 1024;
    expect(CHANNEL_RUN_BODY_BYTES).toBe(16 * MiB);
    expect(CHANNEL_RUN_BODY_BYTES).toBeGreaterThan(Math.ceil(10 * MiB * 4 / 3) + MiB);
  });

  it("marks only the run-create operations, and replaces anything already on the headers", () => {
    for (const operationId of ["createRun", "createThreadRun", "createRunStream", "createThreadRunStream"]) {
      const headers = new Headers({ [STUDIO_TRUSTED_RUN_BODY_HEADER]: "9" });
      markChannelRunBody(headers, operationId);
      expect(headers.get(STUDIO_TRUSTED_RUN_BODY_HEADER)).toBe("1");
    }
    for (const operationId of ["listThreads", "createThread", "getRun", "joinRun", "listInterrupts", "resolveInterrupt", "createRunBatch"]) {
      const headers = new Headers({ [STUDIO_TRUSTED_RUN_BODY_HEADER]: "1" });
      markChannelRunBody(headers, operationId);
      expect(headers.has(STUDIO_TRUSTED_RUN_BODY_HEADER)).toBe(false);
    }
  });
});
