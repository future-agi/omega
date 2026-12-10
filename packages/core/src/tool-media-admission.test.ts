import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  ToolRegistry,
  createToolMediaAdmissionBudget,
  defineTool,
  type ToolExecutionContext
} from "./index.js";

const context = {} as ToolExecutionContext;

describe("tool media admission", () => {
  it("bounds encoded payload bytes and releases reservations idempotently", () => {
    const parts = [{
      type: "audio" as const,
      mimeType: "audio/pcm",
      data: `QUJDREVGRw==:${"A".repeat(128)}`,
      metadata: { label: "quoted \"value\" \\ newline\n snowman ☃ emoji 😀" }
    }];
    const exactEncodedBytes = Buffer.byteLength(JSON.stringify(parts), "utf8");
    const budget = createToolMediaAdmissionBudget({
      maxParts: 8,
      maxEncodedBytes: exactEncodedBytes * 2 - 1
    });

    const first = budget.reserve(parts);
    expect(first.accepted).toBe(true);
    if (!first.accepted) throw new Error(first.reason);
    expect(first.encodedBytes).toBe(exactEncodedBytes);

    const beforeRejection = budget.snapshot();
    const second = budget.reserve(parts);
    expect(second).toMatchObject({ accepted: false });
    if (second.accepted) throw new Error("second reservation should exceed the encoded-byte limit");
    expect(second.reason).toContain("encoded bytes");
    expect(budget.snapshot()).toEqual(beforeRejection);

    first.release();
    first.release();
    expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
    expect(budget.reserve(parts).accepted).toBe(true);
  });

  it("returns failed tools' reservations and never retains rejected generic media", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: 4_096 });
    const registry = new ToolRegistry().register(defineTool({
      name: "generic_media",
      description: "Emit a generic file content part.",
      inputSchema: { type: "object", properties: { fail: { type: "boolean" } } },
      annotations: { resultMedia: ["file"] },
      execute(input, executionContext) {
        executionContext.emitMedia?.([{ type: "file", mimeType: "application/octet-stream", data: "ZmlsZQ==" }]);
        if (input.fail === true) throw new Error("tool failed after emission");
        return { ok: true };
      }
    }));

    const failed = await registry.execute("generic_media", { callId: "failed", fail: true }, context, {
      mediaAdmission: budget
    });
    expect(failed).toMatchObject({ ok: false, error: "tool failed after emission" });
    expect(failed.media).toBeUndefined();
    expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });

    const accepted = await registry.execute("generic_media", { callId: "accepted" }, context, {
      mediaAdmission: budget
    });
    expect(accepted).toMatchObject({ ok: true });
    expect(accepted.media).toHaveLength(1);
    expect(accepted.media?.[0]?.type).toBe("file");

    const rejected = await registry.execute("generic_media", { callId: "rejected" }, context, {
      mediaAdmission: budget
    });
    expect(rejected).toMatchObject({
      ok: false,
      metadata: { mediaAdmissionRejected: true, emittedMediaParts: 1 }
    });
    expect(rejected.media).toBeUndefined();
    expect(rejected.error).toContain("Tool media budget exceeded for this run");
    expect(budget.snapshot().admittedParts).toBe(1);
  });

  it("remeasures emitted parts at completion so post-emission mutation cannot bypass the byte cap", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 2, maxEncodedBytes: 256 });
    const registry = new ToolRegistry().register(defineTool({
      name: "mutating_media",
      description: "Mutate an emitted descriptor after the sink returns.",
      inputSchema: { type: "object", properties: {} },
      annotations: { resultMedia: ["image"] },
      execute(_input, executionContext) {
        const part: { type: "image"; mimeType: string; data: string } = {
          type: "image",
          mimeType: "image/png",
          data: "QQ=="
        };
        executionContext.emitMedia?.([part]);
        part.data = "A".repeat(512);
        return { ok: true };
      }
    }));

    const result = await registry.execute("mutating_media", { callId: "mutated" }, context, {
      mediaAdmission: budget
    });

    expect(result).toMatchObject({ ok: false, metadata: { mediaAdmissionRejected: true } });
    expect(result.media).toBeUndefined();
    expect(result.error).toContain("encoded bytes");
    expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
  });

  it("ignores emitMedia callbacks that run after tool settlement", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 4, maxEncodedBytes: 4_096 });
    let lateEmission!: Promise<void>;
    const registry = new ToolRegistry().register(defineTool({
      name: "late_media",
      description: "Schedule a detached media callback after returning.",
      inputSchema: { type: "object", properties: {} },
      execute(_input, executionContext) {
        executionContext.emitMedia?.([{ type: "image", mimeType: "image/png", data: "aW5pdGlhbA==" }]);
        lateEmission = new Promise((resolve) => {
          setTimeout(() => {
            executionContext.emitMedia?.([{ type: "image", mimeType: "image/png", data: "bGF0ZQ==" }]);
            resolve();
          }, 0);
        });
        return { ok: true };
      }
    }));

    const result = await registry.execute("late_media", { callId: "late" }, context, {
      mediaAdmission: budget
    });
    const settledBudget = budget.snapshot();
    expect(result.media).toHaveLength(1);

    await lateEmission;

    expect(result.media).toHaveLength(1);
    expect(result.media?.[0]).toMatchObject({ type: "image", data: "aW5pdGlhbA==" });
    expect(budget.snapshot()).toEqual(settledBudget);
    expect(settledBudget.admittedParts).toBe(1);
  });

  it("retains a deeply detached frozen snapshot measured independently of tool-owned descriptors", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 4, maxEncodedBytes: 4_096 });
    const original = {
      type: "image" as const,
      mimeType: "image/png",
      data: "b3JpZ2luYWw=",
      metadata: { nested: { label: "original" }, tags: ["one"] }
    };
    const registry = new ToolRegistry().register(defineTool({
      name: "detached_media",
      description: "Return a descriptor the tool keeps a reference to.",
      inputSchema: { type: "object", properties: {} },
      execute(_input, executionContext) {
        executionContext.emitMedia?.([original]);
        return { ok: true };
      }
    }));

    const result = await registry.execute("detached_media", { callId: "detached" }, context, {
      mediaAdmission: budget
    });
    const retained = result.media?.[0] as {
      readonly data: string;
      readonly metadata: { readonly nested: { readonly label: string }; readonly tags: readonly string[] };
    };
    const measured = budget.snapshot();
    expect(measured.admittedEncodedBytes).toBe(Buffer.byteLength(JSON.stringify(result.media), "utf8"));
    expect(Object.isFrozen(result.media)).toBe(true);
    expect(Object.isFrozen(retained)).toBe(true);
    expect(Object.isFrozen(retained.metadata)).toBe(true);
    expect(Object.isFrozen(retained.metadata.nested)).toBe(true);
    expect(Object.isFrozen(retained.metadata.tags)).toBe(true);

    original.data = "A".repeat(8_192);
    original.metadata.nested.label = "mutated";
    original.metadata.tags.push("two");

    expect(retained.data).toBe("b3JpZ2luYWw=");
    expect(retained.metadata.nested.label).toBe("original");
    expect(retained.metadata.tags).toEqual(["one"]);
    expect(budget.snapshot()).toEqual(measured);
    expect(() => {
      (retained.metadata.nested as { label: string }).label = "cannot mutate retained history";
    }).toThrow(TypeError);
  });

  it("omits over-budget optional media while preserving every text-bearing tool result", async () => {
    const budget = createToolMediaAdmissionBudget();
    const registry = new ToolRegistry().register(defineTool({
      name: "optional_media",
      description: "Return useful text with an opportunistic image.",
      inputSchema: { type: "object", properties: { tag: { type: "number" } } },
      execute(input, executionContext) {
        const emission = executionContext.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: `b3B0aW9uYWwt${String(input.tag)}`
        }]);
        return { tag: input.tag ?? null, mediaAccepted: emission?.accepted === true, usefulText: "snapshot summary" };
      }
    }));

    const results = [];
    for (let index = 0; index < OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4; index += 1) {
      results.push(await registry.execute("optional_media", { callId: `optional-${index}`, tag: index }, context, {
        mediaAdmission: budget
      }));
    }

    const delivered = results.filter((result) => result.media !== undefined);
    const omitted = results.filter((result) => result.metadata?.mediaAdmissionOmitted === true);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(delivered).toHaveLength(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(omitted).toHaveLength(4);
    expect(omitted.every((result) => result.media === undefined)).toBe(true);
    expect(omitted.every((result) => result.metadata?.omittedMediaParts === 1)).toBe(true);
    expect(omitted.every((result) =>
      (result.content as { mediaAccepted: boolean; usefulText: string }).mediaAccepted === false &&
      (result.content as { usefulText: string }).usefulText === "snapshot summary"
    )).toBe(true);
  });

  it("rejects provider-unsupported media before budget while preserving optional text", async () => {
    const budget = createToolMediaAdmissionBudget();
    const registry = new ToolRegistry().register(defineTool({
      name: "provider_optional_media",
      description: "Return useful text with an optional image.",
      inputSchema: { type: "object", properties: {} },
      execute(_input, executionContext) {
        const emission = executionContext.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: "cHJvdmlkZXItdW5zdXBwb3J0ZWQ="
        }]);
        return {
          usefulText: "page remains readable",
          mediaAccepted: emission?.accepted === true,
          omissionReason: emission?.accepted === false ? emission.reason : null
        };
      }
    }));

    const result = await registry.execute(
      "provider_optional_media",
      { callId: "provider-optional" },
      context,
      {
        mediaAdmission: budget,
        supportsResultMedia: () => false
      }
    );

    expect(result).toMatchObject({
      ok: true,
      content: {
        usefulText: "page remains readable",
        mediaAccepted: false,
        omissionReason: "provider_unsupported"
      },
      metadata: {
        mediaAdmissionOmitted: true,
        omittedMediaParts: 1,
        mediaAdmissionOmissionReason: "provider_unsupported"
      }
    });
    expect(result.media).toBeUndefined();
    expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
  });

  it("controlled-fails required media when live provider support disappears", async () => {
    const budget = createToolMediaAdmissionBudget();
    const registry = new ToolRegistry().register(defineTool({
      name: "provider_required_media",
      description: "Return a required image.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, resultMedia: ["image"] },
      execute(_input, executionContext) {
        executionContext.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: "cmVxdWlyZWQtcHJvdmlkZXI="
        }]);
        return { attached: true };
      }
    }));

    const result = await registry.execute(
      "provider_required_media",
      { callId: "provider-required" },
      context,
      {
        mediaAdmission: budget,
        supportsResultMedia: () => false
      }
    );

    expect(result).toMatchObject({
      ok: false,
      metadata: {
        mediaAdmissionOmitted: true,
        mediaAdmissionRejected: true,
        mediaAdmissionOmissionReason: "provider_unsupported",
        mediaAdmissionRejectionReason: "provider_unsupported",
        providerToolResultMediaDenied: true
      }
    });
    expect(result.error).toContain("cannot receive emitted tool-result media: image");
    expect(result.media).toBeUndefined();
    expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
  });

  it("rejects malformed emitted part types without echoing attacker-controlled metadata", async () => {
    const budget = createToolMediaAdmissionBudget();
    const registry = new ToolRegistry().register(defineTool({
      name: "malformed_optional_media",
      description: "Exercise an untyped plugin emission.",
      inputSchema: { type: "object", properties: {} },
      execute(_input, executionContext) {
        const emission = executionContext.emitMedia?.([{
          type: "data:image/png;base64,EMITTED_TYPE_SECRET",
          mimeType: "image/png;data:image/png;base64,EMITTED_MIME_SECRET",
          data: "EMITTED_PAYLOAD_SECRET"
        } as never]);
        return {
          accepted: emission?.accepted === true,
          reason: emission?.accepted === false ? emission.reason : null,
          message: emission?.accepted === false ? emission.message : null
        };
      }
    }));

    const result = await registry.execute(
      "malformed_optional_media",
      { callId: "malformed-emission" },
      context,
      {
        mediaAdmission: budget,
        supportsResultMedia: () => true
      }
    );

    expect(result).toMatchObject({
      ok: true,
      content: {
        accepted: false,
        reason: "provider_unsupported",
        message: "Emitted tool-result media has an unsupported content-part type."
      },
      metadata: { mediaAdmissionOmissionReason: "provider_unsupported" }
    });
    expect(JSON.stringify(result)).not.toContain("EMITTED_TYPE_SECRET");
    expect(JSON.stringify(result)).not.toContain("EMITTED_MIME_SECRET");
    expect(JSON.stringify(result)).not.toContain("EMITTED_PAYLOAD_SECRET");
    expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
  });

  it("latches an in-flight detached rejection without throwing across the callback boundary", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 0, maxEncodedBytes: 0 });
    let callbackError: unknown;
    const registry = new ToolRegistry().register(defineTool({
      name: "detached_optional_media",
      description: "Emit optional media from a callback while execution remains pending.",
      inputSchema: { type: "object", properties: {} },
      execute(_input, executionContext) {
        return new Promise((resolve) => {
          setTimeout(() => {
            let accepted = false;
            try {
              accepted = executionContext.emitMedia?.([
                { type: "image", mimeType: "image/png", data: "ZGV0YWNoZWQ=" }
              ]).accepted === true;
            } catch (error) {
              callbackError = error;
            }
            resolve({ accepted, usefulText: "callback completed" });
          }, 0);
        });
      }
    }));

    const result = await registry.execute("detached_optional_media", { callId: "detached-optional" }, context, {
      mediaAdmission: budget
    });

    expect(callbackError).toBeUndefined();
    expect(result).toMatchObject({
      ok: true,
      content: { accepted: false, usefulText: "callback completed" },
      metadata: {
        mediaAdmissionOmitted: true,
        omittedMediaParts: 1,
        mediaAdmissionOmissionReason: "budget_exceeded"
      }
    });
    expect(result.media).toBeUndefined();
  });

  it("fails required detached media at settlement instead of throwing inside its callback", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 0, maxEncodedBytes: 0 });
    let callbackError: unknown;
    const registry = new ToolRegistry().register(defineTool({
      name: "detached_required_media",
      description: "Emit required media from a callback while execution remains pending.",
      inputSchema: { type: "object", properties: {} },
      annotations: { resultMedia: ["image"] },
      execute(_input, executionContext) {
        return new Promise((resolve) => {
          setTimeout(() => {
            try {
              executionContext.emitMedia?.([
                { type: "image", mimeType: "image/png", data: "cmVxdWlyZWQ=" }
              ]);
            } catch (error) {
              callbackError = error;
            }
            resolve({ usefulText: "settled" });
          }, 0);
        });
      }
    }));

    const result = await registry.execute("detached_required_media", { callId: "detached-required" }, context, {
      mediaAdmission: budget
    });

    expect(callbackError).toBeUndefined();
    expect(result).toMatchObject({
      ok: false,
      metadata: {
        mediaAdmissionOmitted: true,
        mediaAdmissionRejected: true,
        omittedMediaParts: 1
      }
    });
    expect(result.error).toContain("Tool media budget exceeded for this run");
  });
});
